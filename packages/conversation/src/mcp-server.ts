import * as readline from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { TASKFORGE_VERSION } from '@taskforge/shared';
import { RunRepository } from '@taskforge/persistence';
import type { TaskForgeClient } from './sdk.js';
import { loadProjectMemory } from './project-memory.js';
import { createCodeGraphTools } from './v2/tools-code-graph.js';
import { getReadOnlyGitStatus } from './v2/read-only-git.js';
import { validateToolArguments } from './v2/tool-validation.js';
import type { CoordinatorTurnOutcome } from './v2/types.js';

export interface McpJsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}
export interface McpJsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}
export interface TaskForgeMcpHandlers {
  /** A single V2 AgentSession-backed client owns tool policy and sessions. */
  client: TaskForgeClient;
}

const MCP_TOOLS = [
  { name: 'taskforge_status', description: 'Read the V2 workspace, coordinator mode, plan and recent run status.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  {
    name: 'taskforge_sessions', description: 'List or switch durable V2 AgentSession conversations; can create/fork explicitly.',
    inputSchema: { type: 'object', properties: {
      action: { type: 'string', enum: ['list', 'resume', 'fork', 'new'] },
      id: { type: 'string' }, title: { type: 'string' },
    }, additionalProperties: false },
  },
  {
    name: 'taskforge_plan', description: 'Read the durable V2 update_plan, or ask the agent to plan a goal (read-only mode).',
    inputSchema: { type: 'object', properties: { goal: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'taskforge_code_graph', description: 'Run the native read-only code_graph_query tool.',
    inputSchema: { type: 'object', properties: {
      action: { type: 'string', enum: ['search', 'affected', 'file', 'path'] },
      query: { type: 'string' }, path: { type: 'string' }, targetPath: { type: 'string' },
      maxDepth: { type: 'integer' }, limit: { type: 'integer' }, includeTests: { type: 'boolean' },
    }, required: ['action'], additionalProperties: false },
  },
  {
    name: 'taskforge_memory', description: 'Read verified V2 project memory entries. MCP cannot bypass file-write approval to record memory.',
    inputSchema: { type: 'object', properties: {
      action: { type: 'string', enum: ['list', 'search'] },
      category: { type: 'string' }, query: { type: 'string' },
    }, additionalProperties: false },
  },
  { name: 'taskforge_runs', description: 'List recent orchestrated worktree runs.', inputSchema: { type: 'object', properties: { limit: { type: 'integer' } }, additionalProperties: false } },
  {
    name: 'taskforge_ask', description: 'Send a structured V2 coordinator turn. Defaults to plan mode (read-only). Code mode requires explicit selection; approval is never auto-granted.',
    inputSchema: { type: 'object', properties: { prompt: { type: 'string' }, mode: { type: 'string', enum: ['plan', 'code'] } }, required: ['prompt'], additionalProperties: false },
  },
] as const;

const MCP_RESOURCES = [
  { uri: 'taskforge://sessions', name: 'TaskForge V2 Sessions', mimeType: 'application/json', description: 'Durable AgentSession summaries and active session state.' },
  { uri: 'taskforge://memory', name: 'TaskForge Project Memory', mimeType: 'application/json', description: 'Bounded, untrusted project lessons and decisions.' },
] as const;

function sessionMetadata(session: ReturnType<TaskForgeClient['getSession']>) {
  return {
    id: session.id, title: session.title, mode: session.mode, status: session.status,
    updatedAt: session.updatedAt, plan: session.plan, usage: session.usage,
    linkedRunIds: session.linkedRunIds ?? [],
  };
}
function asObject(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Tool arguments must be an object.');
  return value as Record<string, unknown>;
}
function outcomeData(outcome: CoordinatorTurnOutcome): string {
  if (outcome.kind === 'message') return JSON.stringify(outcome);
  if (outcome.kind === 'awaiting_approval') return JSON.stringify({
    kind: outcome.kind, providerLabel: outcome.providerLabel,
    approvalRequired: true,
    items: outcome.request.items.map((x) => ({ name: x.toolCall.name, category: x.category, summary: x.summary })),
    message: 'Pending approval must be completed in the trusted CLI; MCP never autoapproves.',
  });
  return JSON.stringify(outcome);
}

/** Zero-dependency MCP JSON-RPC server exposing V2 state and approved runtime tools. */
export class TaskForgeMcpServer {
  constructor(private readonly handlers: TaskForgeMcpHandlers) {}

  public async handleRequest(req: McpJsonRpcRequest): Promise<McpJsonRpcResponse | undefined> {
    const id = req.id ?? null;
    if (req.method === 'notifications/initialized' || req.method === 'initialized') return undefined;
    if (req.method === 'initialize') return {
      jsonrpc: '2.0', id, result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'taskforge-mcp', version: TASKFORGE_VERSION },
      },
    };
    if (req.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
    if (req.method === 'resources/list') return { jsonrpc: '2.0', id, result: { resources: MCP_RESOURCES } };
    const client = this.handlers.client;
    if (req.method === 'resources/read') {
      const uri = req.params?.uri;
      let data: unknown;
      if (uri === 'taskforge://sessions') data = {
        active: sessionMetadata(client.getSession()), sessions: client.listSessions(),
      };
      else if (uri === 'taskforge://memory') data = loadProjectMemory(client.repoRoot);
      else return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Unknown resource URI.' } };
      return { jsonrpc: '2.0', id, result: { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data) }] } };
    }
    if (req.method === 'tools/call') {
      try {
        const name = req.params?.name;
        if (typeof name !== 'string' || !MCP_TOOLS.some((tool) => tool.name === name)) throw new Error('Unknown V2 MCP tool.');
        const args = asObject(req.params?.arguments);
        const text = await this.invokeTool(name, args);
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } };
      } catch (error) {
        return { jsonrpc: '2.0', id, result: { isError: true, content: [{
          type: 'text', text: error instanceof Error ? error.message : String(error),
        }] } };
      }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found.' } };
  }

  private async invokeTool(name: string, args: Record<string, unknown>): Promise<string> {
    const client = this.handlers.client;
    switch (name) {
      case 'taskforge_status': {
        const status = await getReadOnlyGitStatus(client.repoRoot).catch(() => undefined);
        const session = client.getSession();
        return JSON.stringify({
          repository: client.repoRoot, git: status ?? null,
          session: { id: session.id, mode: session.mode, status: session.status, plan: session.plan, usage: session.usage },
          runs: new RunRepository(client.shell.getDatabase()).listAll().slice(0, 5)
            .map((run) => ({ id: run.id, status: run.status })),
        });
      }
      case 'taskforge_sessions': {
        const action = args.action ?? 'list';
        if (action === 'list') return JSON.stringify({ active: sessionMetadata(client.getSession()), sessions: client.listSessions() });
        if (action === 'resume' && typeof args.id === 'string') return JSON.stringify(sessionMetadata(client.resume(args.id)));
        if (action === 'fork') return JSON.stringify(sessionMetadata(client.fork(typeof args.title === 'string' ? args.title : undefined)));
        if (action === 'new') return JSON.stringify(sessionMetadata(client.newSession(typeof args.title === 'string' ? args.title : undefined)));
        throw new Error('Invalid session action or missing session id.');
      }
      case 'taskforge_plan': {
        if (args.goal === undefined) return JSON.stringify(client.getSession().plan);
        if (typeof args.goal !== 'string' || !args.goal.trim() || args.goal.length > 2_000) throw new Error('Invalid planning goal.');
        client.setMode('plan');
        return outcomeData(await client.send(args.goal));
      }
      case 'taskforge_code_graph': {
        const tool = createCodeGraphTools()[0];
        const validation = validateToolArguments(tool, args);
        if (validation) throw new Error(validation);
        const result = await tool.execute(args, { repoRoot: client.repoRoot });
        if (!result.ok) throw new Error(result.output);
        return result.output;
      }
      case 'taskforge_memory': {
        if (args.action !== undefined && args.action !== 'list' && args.action !== 'search') throw new Error('MCP memory is read-only. Use an approved V2 write flow.');
        if (args.category !== undefined && typeof args.category !== 'string') throw new Error('Invalid category.');
        if (args.query !== undefined && (typeof args.query !== 'string' || args.query.length > 500)) throw new Error('Invalid search query.');
        const rows = loadProjectMemory(client.repoRoot).filter((entry) =>
          (args.category === undefined || entry.category === args.category) &&
          (typeof args.query !== 'string' || entry.text.toLowerCase().includes(args.query.toLowerCase())),
        );
        return JSON.stringify(rows);
      }
      case 'taskforge_runs': {
        const limit = args.limit === undefined ? 15 : args.limit;
        if (!Number.isInteger(limit) || Number(limit) < 1 || Number(limit) > 50) throw new Error('limit must be 1-50.');
        return JSON.stringify(new RunRepository(client.shell.getDatabase()).listAll().slice(0, Number(limit)));
      }
      case 'taskforge_ask': {
        if (typeof args.prompt !== 'string' || !args.prompt.trim() || args.prompt.length > 16_000) throw new Error('Invalid prompt.');
        if (args.mode !== undefined && args.mode !== 'plan' && args.mode !== 'code') throw new Error('Invalid mode.');
        client.setMode(args.mode === 'code' ? 'code' : 'plan');
        return outcomeData(await client.send(args.prompt));
      }
      default: throw new Error('Unknown V2 MCP tool.');
    }
  }

  /** Serialized stdio writes; requests retain their own JSON-RPC ids. */
  public serveStdio(input: Readable = process.stdin, output: Writable = process.stdout): Promise<void> {
    return new Promise((resolve) => {
      const rl = readline.createInterface({ input, crlfDelay: Infinity });
      let pending = Promise.resolve();
      rl.on('line', (line) => {
        if (!line.trim()) return;
        pending = pending.then(async () => {
          try {
            const req = JSON.parse(line) as McpJsonRpcRequest;
            const response = await this.handleRequest(req);
            if (response) output.write(JSON.stringify(response) + '\n');
          } catch {
            output.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
          }
        });
      });
      rl.on('close', () => { void pending.finally(resolve); });
    });
  }
}
