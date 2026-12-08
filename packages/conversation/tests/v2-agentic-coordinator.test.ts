import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { loadConfig, type AgentAssignment, type AgentCapabilities, type AgentContext, type AgentResult } from '@taskforge/shared';
import { AgentRegistry, type AgentAdapter, type StructuredQueryRequest, type StructuredQueryResult } from '@taskforge/agents';
import { TaskForgeDatabase } from '@taskforge/persistence';
import {
  AgenticShell,
  AutoCoordinatorClient,
  CliFallbackCoordinatorClient,
  GeminiCoordinatorClient,
  OllamaCoordinatorClient,
  OpenAICoordinatorClient,
  PolicyGate,
  SessionStore,
  V2_SLASH_MENU_ITEMS,
  belongsToWorkspace,
  buildV2FooterPanel,
  completeSlashCommand,
  createSmartTelemetryProvider,
  formatV2ProgressLine,
  getGlobalRecentAgentUsage,
  normalizeWorktreeScopeGlob,
  recordGlobalAgentUsage,
  redactSecrets,
  resolveSafeWorkspacePath,
  writeHandoffSnapshot,
  type CoordinatorModelClient,
  type ModelTurnRequest,
  type ModelTurnResponse,
} from '../src/v2/index.js';

// eslint-disable-next-line no-control-regex
const plain = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, '');

function makeStubAdapter(
  id: string,
  name: string,
  options: {
    ready?: boolean;
    onExecute?: (assignment: AgentAssignment, ctx: AgentContext) => Promise<AgentResult> | AgentResult;
    onStructured?: (req: StructuredQueryRequest) => Promise<StructuredQueryResult> | StructuredQueryResult;
  } = {},
): AgentAdapter {
  const ready = options.ready ?? true;
  const adapter: AgentAdapter = {
    id,
    name,
    async detect() {
      return ready;
    },
    async capabilities(): Promise<AgentCapabilities> {
      return { canRead: true, canWrite: true, canExecute: true, languages: ['ts'], tools: [] };
    },
    async execute(assignment, ctx): Promise<AgentResult> {
      if (options.onExecute) return options.onExecute(assignment, ctx);
      return {
        success: true,
        message: `${name} analyzed ${assignment.taskId}`,
        output: `Report from ${name} (${id}): inspected ${ctx.worktreePath}`,
        durationMs: 12,
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, source: 'provider_reported' },
      };
    },
  };
  if (options.onStructured) {
    adapter.structuredQuery = async (req) => options.onStructured!(req);
  }
  return adapter;
}

class ScriptedModelClient implements CoordinatorModelClient {
  readonly id = 'scripted';
  private turnIndex = 0;
  private modelName: string;
  private effort: 'none' | 'low' | 'medium' | 'high' = 'low';
  public readonly seenRequests: ModelTurnRequest[] = [];

  constructor(
    private readonly responder: (req: ModelTurnRequest, turn: number) => ModelTurnResponse,
    initialModel = 'gpt-5.4-mini',
  ) {
    this.modelName = initialModel;
  }

  setModel(model: string): void {
    this.modelName = model;
  }

  setReasoningEffort(effort: 'none' | 'low' | 'medium' | 'high'): void {
    this.effort = effort;
  }

  getReasoningEffort(): 'none' | 'low' | 'medium' | 'high' {
    return this.effort;
  }

  async describe() {
    return { provider: 'OpenAI', model: this.modelName, ready: true };
  }

  async generateTurn(request: ModelTurnRequest): Promise<ModelTurnResponse> {
    this.seenRequests.push(request);
    return this.responder(request, this.turnIndex++);
  }
}

describe('TaskForge v2 — PolicyGate & Workspace Safety Invariants', () => {
  let parentDir: string;

  beforeEach(() => {
    parentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-v2-policy-'));
    for (const name of ['alpha', 'beta']) {
      fs.mkdirSync(path.join(parentDir, name));
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: path.join(parentDir, name), stdio: 'ignore' });
    }
    fs.writeFileSync(path.join(parentDir, 'readme.txt'), 'hello\n');
  });

  afterEach(() => {
    fs.rmSync(parentDir, { recursive: true, force: true });
  });

  it('deterministically denies git init in a folder holding child git repositories', () => {
    const gate = new PolicyGate(parentDir);
    const runShellTool = {
      name: 'run_shell',
      description: 'run shell',
      risk: 'confirm' as const,
      approvalCategory: 'shell' as const,
      parameters: { type: 'object' as const, properties: {} },
      async execute() {
        return { ok: true, output: '' };
      },
    };
    const decision = gate.evaluate(runShellTool, {
      id: 'c1',
      name: 'run_shell',
      args: { command: 'git init' },
    });
    expect(decision.decision).toBe('deny');
    if (decision.decision === 'deny') {
      expect(decision.reason).toContain('alpha, beta');
    }

    // Even with autoApprove (`tf -y`), the parent-repo guard remains deterministically enforced.
    const autoGate = new PolicyGate(parentDir, { autoApprove: true });
    expect(
      autoGate.evaluate(runShellTool, {
        id: 'c2',
        name: 'run_shell',
        args: { command: 'git init' },
      }).decision,
    ).toBe('deny');
  });

  it('blocks path traversal, absolute escapes, and .git metadata access', () => {
    expect(() => resolveSafeWorkspacePath(parentDir, '../outside.txt')).toThrow(/escapes/i);
    expect(() => resolveSafeWorkspacePath(parentDir, '/etc/passwd')).toThrow(/escapes/i);
    expect(() => resolveSafeWorkspacePath(parentDir, '.git/config')).toThrow(/\.git/);
    expect(resolveSafeWorkspacePath(parentDir, 'readme.txt')).toBe(path.join(parentDir, 'readme.txt'));
  });
});

describe('TaskForge v2 — CoordinatorModelClient (Gemini, OpenAI, Ollama, CLI Fallback, Auto)', () => {
  it('GeminiCoordinatorClient sends x-goog-api-key header, uppercase schema, and parses functionCall + thoughtSignature', async () => {
    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};

    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { text: 'internal reasoning', thought: true },
                  { text: 'Let me inspect the directory.' },
                  {
                    functionCall: { name: 'list_dir', args: { path: 'specs' } },
                    thoughtSignature: 'sig-123',
                  },
                ],
              },
            },
          ],
          usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 20, totalTokenCount: 70 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const client = new GeminiCoordinatorClient({
      apiKey: 'gem-secret-key',
      model: 'gemini-2.5-flash',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      fetchFn: fakeFetch,
    });

    const res = await client.generateTurn({
      systemPrompt: 'You are TaskForge.',
      messages: [{ role: 'user', text: 'list specs' }],
      tools: [
        {
          name: 'list_dir',
          description: 'List directory',
          risk: 'read',
          parameters: {
            type: 'object',
            properties: { path: { type: 'string', description: 'dir' } },
          },
          async execute() {
            return { ok: true, output: '' };
          },
        },
      ],
    });

    expect(capturedUrl).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent');
    expect(capturedUrl).not.toContain('gem-secret-key');
    expect(capturedHeaders['x-goog-api-key']).toBe('gem-secret-key');
    const decls = (capturedBody.tools as Array<{ functionDeclarations: Array<{ parameters: { type: string } }> }>)[0]
      .functionDeclarations;
    expect(decls[0].parameters.type).toBe('OBJECT');
    expect(res.text).toBe('Let me inspect the directory.');
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0].name).toBe('list_dir');
    expect(res.toolCalls[0].args).toEqual({ path: 'specs' });
    expect(res.toolCalls[0].providerMeta?.thoughtSignature).toBe('sig-123');
    expect(res.usage?.totalTokens).toBe(70);
  });

  it('OpenAICoordinatorClient and OllamaCoordinatorClient parse native tool calls cleanly', async () => {
    let sentBody: Record<string, unknown> = {};
    const openAiFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: '',
                tool_calls: [
                  { id: 'tc-1', function: { name: 'git_inspect', arguments: '{"action":"status"}' } },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const openai = new OpenAICoordinatorClient({
      apiKey: 'sk-test',
      model: 'gpt-5.4',
      baseUrl: 'https://api.openai.com/v1',
      fetchFn: openAiFetch,
    });
    const oRes = await openai.generateTurn({
      systemPrompt: 'sys',
      messages: [{ role: 'user', text: 'status' }],
      tools: [],
    });
    expect(sentBody.temperature).toBeUndefined();
    expect(oRes.toolCalls[0]).toMatchObject({ id: 'tc-1', name: 'git_inspect', args: { action: 'status' } });

    const ollamaFetch = (async (url: string | URL | Request) => {
      if (String(url).endsWith('/api/tags')) {
        return new Response(JSON.stringify({ models: [] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          message: {
            content: 'checking files',
            tool_calls: [{ function: { name: 'list_dir', arguments: { path: '.' } } }],
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const ollama = new OllamaCoordinatorClient({
      model: 'qwen2.5-coder:latest',
      baseUrl: 'http://127.0.0.1:11434',
      fetchFn: ollamaFetch,
    });
    expect(await ollama.isAvailable()).toBe(true);
    const lRes = await ollama.generateTurn({
      systemPrompt: 'sys',
      messages: [{ role: 'user', text: 'hi' }],
      tools: [],
    });
    expect(lRes.toolCalls[0].name).toBe('list_dir');
    expect(lRes.toolCalls[0].args).toEqual({ path: '.' });
  });

  it('CliFallbackCoordinatorClient and AutoCoordinatorClient fall back seamlessly to authenticated CLI when no API key exists', async () => {
    const registry = new AgentRegistry(false);
    registry.register(
      makeStubAdapter('claude', 'Claude Code', {
        onStructured: () => ({
          value: {
            message: 'Checking the directory via CLI fallback.',
            toolCalls: [{ name: 'list_dir', argsJson: '{"path":"."}' }],
          },
          tokens: 42,
        }),
      }),
    );

    const cliClient = new CliFallbackCoordinatorClient({
      agentRegistry: registry,
      repoRoot: process.cwd(),
    });
    const desc = await cliClient.describe();
    expect(desc.ready).toBe(true);
    const res = await cliClient.generateTurn({
      systemPrompt: 'sys',
      messages: [{ role: 'user', text: 'list files' }],
      tools: [],
    });
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0].name).toBe('list_dir');

    // AutoCoordinatorClient with no keys and unreachable Ollama falls back to CLI automatically.
    const config = loadConfig(undefined, process.cwd());
    config.coordinator.provider = 'cli';
    const auto = new AutoCoordinatorClient({
      config,
      agentRegistry: registry,
      repoRoot: process.cwd(),
      fetchFn: (async () => {
        throw new Error('offline');
      }) as typeof fetch,
    });
    const autoRes = await auto.generateTurn({
      systemPrompt: 'sys',
      messages: [{ role: 'user', text: 'list files' }],
      tools: [],
    });
    expect(autoRes.providerLabel).toContain('CLI fallback');
    expect(autoRes.toolCalls[0].name).toBe('list_dir');
  });
});

describe('TaskForge v2 — End-to-End AgenticShell (Non-Git Read-Only Multi-Agent, Approval, Worktree & Delivery)', () => {
  let dir: string;
  let shell: AgenticShell | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-v2-e2e-'));
    const packDir = path.join(dir, 'InterviewLab_AI_Spec_Pack');
    fs.mkdirSync(packDir, { recursive: true });
    for (let i = 1; i <= 4; i++) {
      fs.writeFileSync(path.join(packDir, `spec-0${i}.md`), `# Spec ${i}\nModule ${i} requirements.\n`);
    }
  });

  afterEach(() => {
    shell?.close();
    shell = undefined;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('runs 4 parallel read-only agents (agy + codex) WITHOUT Git, then confirms git init and activates repo live', async () => {
    const executedBy: string[] = [];
    const registry = new AgentRegistry(false);
    registry.register(
      makeStubAdapter('agy', 'Google Antigravity', {
        onExecute: (a) => {
          executedBy.push(`agy:${a.taskId}`);
          return {
            success: true,
            message: 'ok',
            output: `Antigravity read spec cleanly (${a.objective.slice(0, 60)})`,
            durationMs: 10,
            usage: { inputTokens: 80, outputTokens: 40, totalTokens: 120, source: 'provider_reported' },
          };
        },
      }),
    );
    registry.register(
      makeStubAdapter('codex', 'Codex CLI', {
        onExecute: (a) => {
          executedBy.push(`codex:${a.taskId}`);
          return {
            success: true,
            message: 'ok',
            output: `Codex read spec cleanly (${a.objective.slice(0, 60)})`,
            durationMs: 10,
            usage: { inputTokens: 90, outputTokens: 45, totalTokens: 135, source: 'provider_reported' },
          };
        },
      }),
    );

    const model = new ScriptedModelClient((req, turn) => {
      if (turn === 0) {
        return {
          text: '',
          providerLabel: 'Gemini (gemini-2.5-flash)',
          toolCalls: [{ id: 'c1', name: 'list_dir', args: { path: 'InterviewLab_AI_Spec_Pack' } }],
        };
      }
      if (turn === 1) {
        return {
          text: '',
          providerLabel: 'Gemini (gemini-2.5-flash)',
          toolCalls: [
            {
              id: 'c2',
              name: 'dispatch_readonly_agents',
              args: {
                agents: ['agy', 'codex'],
                maxParallel: 4,
                tasks: [
                  { title: 'Spec 1', prompt: 'Read spec-01.md', files: ['InterviewLab_AI_Spec_Pack/spec-01.md'] },
                  { title: 'Spec 2', prompt: 'Read spec-02.md', files: ['InterviewLab_AI_Spec_Pack/spec-02.md'] },
                  { title: 'Spec 3', prompt: 'Read spec-03.md', files: ['InterviewLab_AI_Spec_Pack/spec-03.md'] },
                  { title: 'Spec 4', prompt: 'Read spec-04.md', files: ['InterviewLab_AI_Spec_Pack/spec-04.md'] },
                ],
              },
            },
          ],
        };
      }
      if (turn === 2) {
        const lastToolMsg = req.messages[req.messages.length - 1];
        const ok = lastToolMsg.role === 'tool' && lastToolMsg.results[0].ok;
        return {
          text: ok
            ? 'Todos os 4 arquivos de spec foram analisados em paralelo por Antigravity e Codex.'
            : 'Falha ao ler specs.',
          providerLabel: 'Gemini (gemini-2.5-flash)',
          toolCalls: [],
        };
      }
      if (turn === 3) {
        return {
          text: 'Posso inicializar o repositório Git agora.',
          providerLabel: 'Gemini (gemini-2.5-flash)',
          toolCalls: [{ id: 'c3', name: 'run_shell', args: { command: 'git init' } }],
        };
      }
      return {
        text: 'Repositório Git inicializado com sucesso!',
        providerLabel: 'Gemini (gemini-2.5-flash)',
        toolCalls: [],
      };
    });

    shell = new AgenticShell({
      repoRoot: dir,
      agentRegistry: registry,
      modelClient: model,
      output: new PassThrough(),
    });

    // Banner notes non-git repo and creates no .taskforge dir.
    const bannerBefore = plain(await shell.renderBanner());
    expect(bannerBefore).toContain('not a git repository');
    expect(fs.existsSync(path.join(dir, '.taskforge'))).toBe(false);

    // Turn 1: 4 read-only agents succeed WITHOUT Git!
    const analysisReply = plain(
      await shell.handleInput(
        'Leia os arquivos do InterviewLab_AI_Spec_Pack e entenda o projeto e usa 4 agentes entre Google Antigravity e Codex CLI',
      ),
    );
    expect(analysisReply).toContain('4 arquivos de spec foram analisados');
    expect(executedBy).toHaveLength(4);
    expect(executedBy.filter((e) => e.startsWith('agy:')).length).toBe(2);
    expect(executedBy.filter((e) => e.startsWith('codex:')).length).toBe(2);
    expect(fs.existsSync(path.join(dir, '.git'))).toBe(false);
    expect(shell.getState().kind).toBe('idle');

    // Turn 2: Ask to run git init -> pauses cleanly in single awaiting_approval state.
    const askInit = plain(await shell.handleInput('você pode rodar o "git init" nesse projeto'));
    expect(askInit).toContain('Approval Required');
    expect(askInit).toContain('git init');
    expect(shell.getState().kind).toBe('awaiting_approval');
    expect(fs.existsSync(path.join(dir, '.git'))).toBe(false);

    // Confirm with "sim" -> runs git init and refreshes repo state live.
    const initDone = plain(await shell.handleInput('sim'));
    expect(initDone).toContain('Repositório Git inicializado');
    expect(shell.getState().kind).toBe('idle');
    expect(fs.existsSync(path.join(dir, '.git'))).toBe(true);

    const bannerAfter = plain(await shell.renderBanner());
    expect(bannerAfter).not.toContain('not a git repository');
  });

  it('never traps the user in a stuck approval state: unrelated input supersedes approval, and session-allow works', async () => {
    const model = new ScriptedModelClient((_req, turn) => {
      if (turn === 0) {
        return {
          text: '',
          providerLabel: 'Gemini (gemini-2.5-flash)',
          toolCalls: [
            {
              id: 'w1',
              name: 'write_file',
              args: { path: 'notes.txt', mode: 'overwrite', content: 'first\n' },
            },
          ],
        };
      }
      if (turn === 1) {
        return {
          text: 'Entendi, mudei de assunto sem criar notes.txt.',
          providerLabel: 'Gemini (gemini-2.5-flash)',
          toolCalls: [],
        };
      }
      if (turn === 2) {
        return {
          text: '',
          providerLabel: 'Gemini (gemini-2.5-flash)',
          toolCalls: [
            {
              id: 'w2',
              name: 'write_file',
              args: { path: 'a.txt', mode: 'overwrite', content: 'A\n' },
            },
          ],
        };
      }
      if (turn === 3) {
        return {
          text: 'Arquivo a.txt salvo.',
          providerLabel: 'Gemini (gemini-2.5-flash)',
          toolCalls: [],
        };
      }
      if (turn === 4) {
        return {
          text: '',
          providerLabel: 'Gemini (gemini-2.5-flash)',
          toolCalls: [
            {
              id: 'w3',
              name: 'write_file',
              args: { path: 'b.txt', mode: 'overwrite', content: 'B\n' },
            },
          ],
        };
      }
      return {
        text: 'Arquivo b.txt salvo automaticamente pela permissão de sessão.',
        providerLabel: 'Gemini (gemini-2.5-flash)',
        toolCalls: [],
      };
    });

    shell = new AgenticShell({
      repoRoot: dir,
      modelClient: model,
      output: new PassThrough(),
    });

    // 1. Triggers approval for write_file
    const first = plain(await shell.handleInput('cria notes.txt'));
    expect(first).toContain('Approval Required');
    expect(shell.getState().kind).toBe('awaiting_approval');

    // 2. Typing a brand-new prompt cancels approval cleanly — no loop, no file written!
    const redirected = plain(await shell.handleInput('esquece isso, só me diz oi'));
    expect(redirected).toContain('mudei de assunto');
    expect(fs.existsSync(path.join(dir, 'notes.txt'))).toBe(false);
    expect(shell.getState().kind).toBe('idle');

    // 3. Approve with "always" (session permission for file_write)
    const askA = plain(await shell.handleInput('cria a.txt'));
    expect(askA).toContain('Approval Required');
    const savedA = plain(await shell.handleInput('always'));
    expect(savedA).toContain('a.txt salvo');
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('A\n');

    // 4. Second write_file in same session executes immediately without re-prompting!
    const savedB = plain(await shell.handleInput('cria b.txt'));
    expect(savedB).not.toContain('Approval Required');
    expect(savedB).toContain('b.txt salvo automaticamente');
    expect(fs.readFileSync(path.join(dir, 'b.txt'), 'utf8')).toBe('B\n');
  });

  it('guards worktree execution cleanly on unborn HEAD and supports shortcuts (!cmd, /help, /agents, /runs, /clear)', async () => {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
    const db = new TaskForgeDatabase(':memory:');
    const model = new ScriptedModelClient((req, turn) => {
      if (turn === 0) {
        return {
          text: '',
          providerLabel: 'Gemini (gemini-2.5-flash)',
          toolCalls: [
            {
              id: 'wt-1',
              name: 'dispatch_worktree_tasks',
              args: { goal: 'Build backend', fakeFallback: true },
            },
          ],
        };
      }
      const last = req.messages[req.messages.length - 1];
      const msg = last.role === 'tool' ? last.results[0].output : '';
      return {
        text: `Worktree pre-check returned: ${msg}`,
        providerLabel: 'Gemini (gemini-2.5-flash)',
        toolCalls: [],
      };
    });

    shell = new AgenticShell({
      repoRoot: dir,
      database: db,
      modelClient: model,
      output: new PassThrough(),
    });

    // Shortcuts work deterministically without calling the LLM.
    expect(plain(await shell.handleInput('/help'))).toContain('TaskForge v2 Commands');
    expect(plain(await shell.handleInput('/'))).toContain('TaskForge v2 Commands');
    expect(plain(await shell.handleInput('/ex'))).toContain('/exit');
    expect(completeSlashCommand('/ex')).toEqual([['/exit'], '/ex']);
    expect(completeSlashCommand('/a')[0]).toEqual(['/agents', '/auto']);
    expect(completeSlashCommand('/')[0]).toContain('/exit');
    expect(completeSlashCommand('hello')).toEqual([[], 'hello']);
    expect(plain(await shell.handleInput('/agents'))).toContain('Coordinator & Workers');
    expect(plain(await shell.handleInput('/runs'))).toContain('No runs recorded');
    expect(plain(await shell.handleInput('!echo ok-shell'))).toContain('ok-shell');

    // Attempting worktree execution on a repo with untracked files and no commits yet
    // asks for approval, then returns a clean tool failure so Coordinator can guide first commit.
    const askWt = plain(await shell.handleInput('implementa o backend'));
    expect(askWt).toContain('Approval Required');
    const afterYes = plain(await shell.handleInput('yes'));
    expect(afterYes).toContain('no commits yet');
    expect(shell.getState().kind).toBe('idle');

    // /clear resets cleanly
    expect(plain(await shell.handleInput('/clear'))).toContain('Cleared conversation history');
    db.close();
  });

  it('executes a real isolated worktree run via dispatch_worktree_tasks and delivers + reverts via deliver_work', async () => {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@taskforge.dev'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'TaskForge Test'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-q', '-m', 'chore: initial commit'], { cwd: dir, stdio: 'ignore' });

    const db = new TaskForgeDatabase(':memory:');
    const config = loadConfig(undefined, dir);
    config.verification.tests = false;
    config.verification.lint = false;
    config.verification.typecheck = false;
    config.verification.review = false;
    config.verification.preflight = false;

    const model = new ScriptedModelClient((req, turn) => {
      if (turn === 0) {
        return {
          text: '',
          providerLabel: 'Gemini (gemini-2.5-flash)',
          toolCalls: [
            {
              id: 'wt-run-1',
              name: 'dispatch_worktree_tasks',
              args: {
                goal: 'Add hello module in isolated worktree',
                fakeFallback: true,
                tasks: [
                  {
                    title: 'Create hello helper',
                    description: 'Implement hello helper module',
                    type: 'implementation',
                    scope: ['**'],
                  },
                ],
              },
            },
          ],
        };
      }
      if (turn === 1) {
        return {
          text: '',
          providerLabel: 'Gemini (gemini-2.5-flash)',
          toolCalls: [
            { id: 'lr-1', name: 'list_runs', args: {} },
            { id: 'ir-1', name: 'inspect_run', args: { runId: 'last' } },
            { id: 'dw-diff', name: 'deliver_work', args: { action: 'diff' } },
          ],
        };
      }
      if (turn === 2) {
        const toolMsg = req.messages[req.messages.length - 1];
        const summary = toolMsg.role === 'tool' ? toolMsg.results.map((r) => `${r.name}:${r.ok}`).join(',') : '';
        return {
          text: `Worktree run complete (${summary}).`,
          providerLabel: 'Gemini (gemini-2.5-flash)',
          toolCalls: [],
        };
      }
      if (turn === 3) {
        return {
          text: '',
          providerLabel: 'Gemini (gemini-2.5-flash)',
          toolCalls: [{ id: 'dw-apply', name: 'deliver_work', args: { action: 'apply' } }],
        };
      }
      const last = req.messages[req.messages.length - 1];
      const out = last.role === 'tool' ? last.results[0].output : '';
      return {
        text: `Applied: ${out}`,
        providerLabel: 'Gemini (gemini-2.5-flash)',
        toolCalls: [],
      };
    });

    shell = new AgenticShell({
      repoRoot: dir,
      config,
      database: db,
      modelClient: model,
      output: new PassThrough(),
    });

    const askRun = plain(await shell.handleInput('implementa o módulo hello em worktree'));
    expect(askRun).toContain('Approval Required');
    expect(askRun).toContain('Create hello helper');

    const runResult = plain(await shell.handleInput('yes'));
    expect(runResult).toContain('list_runs:true');
    expect(runResult).toContain('inspect_run:true');
    expect(runResult).toContain('deliver_work:true');

    // Apply via deliver_work (asks for confirmation), then /undo via slash shortcut.
    const askApply = plain(await shell.handleInput('aplica na main'));
    expect(askApply).toContain('Approval Required');
    const applied = plain(await shell.handleInput('sim'));
    expect(applied).toContain('Applied run');

    const undone = plain(await shell.handleInput('/undo'));
    expect(undone).toContain('Reverted run-');
    db.close();
  });

  it('runs cleanly as a non-interactive pipe via start() and exits on /exit', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let captured = '';
    output.on('data', (chunk) => {
      captured += String(chunk);
    });

    const model = new ScriptedModelClient(() => ({
      text: 'Olá! Estou pronto.',
      providerLabel: 'Gemini (gemini-2.5-flash)',
      toolCalls: [],
    }));

    shell = new AgenticShell({
      repoRoot: dir,
      modelClient: model,
      input,
      output,
    });

    const running = shell.start();
    input.write('oi\n/exit\n');
    input.end();
    await running;

    const cleanOut = plain(captured);
    expect(cleanOut).toContain('TaskForge Control Plane');
    expect(cleanOut).toContain('v2');
    expect(cleanOut).toContain('Olá! Estou pronto.');
    expect(cleanOut).toContain('Session closed.');
  });

  it('autoApprove (tf -y) and /auto skip interactive confirmation prompts cleanly', async () => {
    const model = new ScriptedModelClient((_req, turn) => {
      if (turn === 0) {
        return {
          text: '',
          providerLabel: 'OpenAI (gpt-4.1-mini)',
          toolCalls: [
            {
              id: 'auto-w1',
              name: 'write_file',
              args: { path: 'auto.txt', mode: 'overwrite', content: 'fast\n' },
            },
          ],
        };
      }
      return {
        text: 'Arquivo auto.txt criado sem pausa de permissão.',
        providerLabel: 'OpenAI (gpt-4.1-mini)',
        toolCalls: [],
      };
    });

    shell = new AgenticShell({
      repoRoot: dir,
      modelClient: model,
      autoApprove: true,
      output: new PassThrough(),
    });

    expect(plain(await shell.renderBanner())).toContain('auto-approve (--yes)');
    const reply = plain(await shell.handleInput('cria auto.txt'));
    expect(reply).not.toContain('Approval Required');
    expect(reply).toContain('auto.txt criado');
    expect(fs.readFileSync(path.join(dir, 'auto.txt'), 'utf8')).toBe('fast\n');

    expect(plain(await shell.handleInput('/auto off'))).toContain('Auto-approve disabled');
    expect(plain(await shell.handleInput('/auto on'))).toContain('Auto-approve enabled');
  });

  it('persists session history across restarts, accepts "allow ." and "/always", and reloads config live', async () => {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@taskforge.dev'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'TaskForge Test'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-q', '-m', 'chore: init'], { cwd: dir, stdio: 'ignore' });

    const model1 = new ScriptedModelClient((_req, turn) => {
      if (turn === 0) {
        return {
          text: '',
          providerLabel: 'OpenAI (gpt-4.1-mini)',
          toolCalls: [
            {
              id: 'cfg-1',
              name: 'write_file',
              args: {
                path: '.taskforge/config.yaml',
                mode: 'overwrite',
                content: 'verification:\n  commands:\n    - echo ok\n',
              },
            },
          ],
        };
      }
      return {
        text: 'Configuração de verificação salva.',
        providerLabel: 'OpenAI (gpt-4.1-mini)',
        toolCalls: [],
      };
    });

    shell = new AgenticShell({ repoRoot: dir, modelClient: model1, output: new PassThrough() });
    const ask = plain(await shell.handleInput('cria config de verificação'));
    expect(ask).toContain('Approval Required');
    // "allow ." with trailing punctuation must approve cleanly!
    const done = plain(await shell.handleInput('allow .'));
    expect(done).toContain('Configuração de verificação salva');
    const saved = new SessionStore(dir).load(shell.getAgentSession().getSnapshot().id);
    expect(saved?.messages.some((message) => message.role === 'tool' && message.results.some((result) => result.name === 'write_file' && result.ok))).toBe(true);
    shell.close();

    // New shell instance hydrates previous conversation automatically!
    let seenHistoryCount = 0;
    const model2 = new ScriptedModelClient((req) => {
      seenHistoryCount = req.messages.length;
      return {
        text: 'Continuando de onde paramos!',
        providerLabel: 'OpenAI (gpt-4.1-mini)',
        toolCalls: [],
      };
    });
    shell = new AgenticShell({ repoRoot: dir, modelClient: model2, output: new PassThrough() });
    const resumed = plain(await shell.handleInput('continue a task que estavamos fazendo'));
    expect(resumed).toContain('Continuando de onde paramos');
    // Prior user + assistant turns + current user turn >= 3 messages!
    expect(seenHistoryCount).toBeGreaterThanOrEqual(3);
  });

  it('recovers project-scoped context across TaskForge handoff, Claude Code, Codex CLI, and Antigravity with secret redaction', async () => {
    expect(belongsToWorkspace(dir, dir)).toBe(true);
    expect(belongsToWorkspace(path.join(dir, 'src'), dir)).toBe(true);
    expect(belongsToWorkspace(`${dir}-other`, dir)).toBe(false);
    expect(redactSecrets('token sk-1234567890abcdefghij and API_KEY=supersecretvalue')).not.toContain(
      'supersecretvalue',
    );
    expect(redactSecrets('token sk-1234567890abcdefghij')).not.toContain('sk-1234567890');

    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@taskforge.dev'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'TaskForge Test'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-q', '-m', 'chore: init'], { cwd: dir, stdio: 'ignore' });

    // Create an isolated fake home directory containing Claude, Codex, and Antigravity sessions.
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-v2-home-'));
    try {
      // 1. TaskForge native handoff.md
      writeHandoffSnapshot({
        repoRoot: dir,
        branch: 'main',
        messages: [
          { role: 'user', text: 'Scaffold Fastify API with key sk-abcdef1234567890abcdef' },
          { role: 'assistant', text: 'Prepared Wave 1 structure.' },
        ],
      });

      // 2. Claude Code session for this project + another project that must be ignored
      const slug = path.resolve(dir).replace(/[^a-zA-Z0-9]/g, '-');
      const claudeProj = path.join(fakeHome, '.claude', 'projects', slug);
      fs.mkdirSync(claudeProj, { recursive: true });
      fs.writeFileSync(
        path.join(claudeProj, 'claude-sess-1.jsonl'),
        [
          JSON.stringify({ type: 'user', message: { role: 'user', content: 'Implement OIDC auth middleware' } }),
          JSON.stringify({
            type: 'assistant',
            message: { role: 'assistant', content: [{ type: 'text', text: 'Added JWT verifier in apps/api.' }] },
          }),
        ].join('\n'),
      );

      // 3. Codex CLI rollouts: one for `dir`, one for an unrelated workspace
      const codexDay = path.join(fakeHome, '.codex', 'sessions', '2026', '12', '01');
      fs.mkdirSync(codexDay, { recursive: true });
      fs.writeFileSync(
        path.join(codexDay, 'rollout-target.jsonl'),
        [
          JSON.stringify({ type: 'session_meta', payload: { id: 'codex-1', cwd: dir } }),
          JSON.stringify({
            type: 'response_item',
            payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Create Postgres schema migrations' }] },
          }),
          JSON.stringify({
            type: 'response_item',
            payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Created 001_init.sql migration.' }] },
          }),
        ].join('\n'),
      );
      fs.writeFileSync(
        path.join(codexDay, 'rollout-other.jsonl'),
        [
          JSON.stringify({ type: 'session_meta', payload: { id: 'codex-other', cwd: `${dir}-other` } }),
          JSON.stringify({
            type: 'response_item',
            payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'UNRELATED_PROJECT_SECRET_TASK' }] },
          }),
        ].join('\n'),
      );

      // 4. Antigravity brain transcript referencing `dir`
      const agyLogs = path.join(fakeHome, '.gemini', 'antigravity-cli', 'brain', 'conv-agy-1', '.system_generated', 'logs');
      fs.mkdirSync(agyLogs, { recursive: true });
      fs.writeFileSync(
        path.join(agyLogs, 'transcript.jsonl'),
        [
          JSON.stringify({
            step_index: 1,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            content: `Review InterviewLab specs in ${dir}`,
          }),
          JSON.stringify({
            step_index: 2,
            source: 'MODEL',
            type: 'GENERIC',
            content: 'Summarized all 8 spec files and recommended Fastify + Redis architecture.',
          }),
        ].join('\n'),
      );

      const model = new ScriptedModelClient((req, turn) => {
        if (turn === 0) {
          return {
            text: '',
            providerLabel: 'OpenAI (gpt-4.1-mini)',
            toolCalls: [{ id: 'rec-1', name: 'recover_session_context', args: {} }],
          };
        }
        const toolMsg = req.messages[req.messages.length - 1];
        const recovered = toolMsg.role === 'tool' ? toolMsg.results[0].output : '';
        return {
          text: `Recovered:\n${recovered}`,
          providerLabel: 'OpenAI (gpt-4.1-mini)',
          toolCalls: [],
        };
      });

      shell = new AgenticShell({
        repoRoot: dir,
        modelClient: model,
        homeDir: fakeHome,
        output: new PassThrough(),
      });

      // /recover slash shortcut works directly
      const slashOut = plain(await shell.handleInput('/recover'));
      expect(slashOut).toContain('TaskForge Native State');
      expect(slashOut).toContain('Claude Code');
      expect(slashOut).toContain('Implement OIDC auth middleware');
      expect(slashOut).toContain('Codex CLI');
      expect(slashOut).toContain('Create Postgres schema migrations');
      expect(slashOut).toContain('Google Antigravity');
      expect(slashOut).toContain('Fastify + Redis');
      // Must NEVER leak unrelated project or raw secret tokens!
      expect(slashOut).not.toContain('UNRELATED_PROJECT_SECRET_TASK');
      expect(slashOut).not.toContain('sk-abcdef1234567890abcdef');

      // Coordinator tool call recover_session_context also works end-to-end
      const turnOut = plain(await shell.handleInput('onde paramos?'));
      expect(turnOut).toContain('Implement OIDC auth middleware');
      expect(turnOut).toContain('Create Postgres schema migrations');
      expect(turnOut).toContain('Fastify + Redis');
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('auto-nudges hesitant permission questions into autonomous execution when tf -y is active', async () => {
    const model = new ScriptedModelClient((_req, turn) => {
      if (turn === 0) {
        return {
          text: 'Identifiquei o ajuste necessário. Deseja que eu faça essa correção agora?',
          providerLabel: 'OpenAI (gpt-4.1)',
          toolCalls: [],
        };
      }
      if (turn === 1) {
        return {
          text: '',
          providerLabel: 'OpenAI (gpt-4.1)',
          toolCalls: [
            {
              id: 'nudge-w1',
              name: 'write_file',
              args: { path: 'autonomous.txt', mode: 'overwrite', content: 'done-without-asking\n' },
            },
          ],
        };
      }
      return {
        text: 'Correção aplicada e verificada em autonomous.txt.',
        providerLabel: 'OpenAI (gpt-4.1)',
        toolCalls: [],
      };
    });

    shell = new AgenticShell({
      repoRoot: dir,
      modelClient: model,
      autoApprove: true,
      output: new PassThrough(),
    });

    const out = plain(await shell.handleInput('corrija o problema automaticamente'));
    expect(out).toContain('Correção aplicada e verificada');
    expect(out).not.toContain('Deseja que eu faça');
    expect(fs.readFileSync(path.join(dir, 'autonomous.txt'), 'utf8')).toBe('done-without-asking\n');
  });

  it('maximizes OpenAI prompt caching (static systemPrompt + prompt_cache_key), compresses large old tool outputs, and exposes /cost & /model', async () => {
    // 1. Verify OpenAICoordinatorClient forwards prompt_cache_key, parses cached_tokens, and supports live setModel()
    const capturedBodies: Array<Record<string, unknown>> = [];
    const openAiClient = new OpenAICoordinatorClient({
      apiKey: 'test-key',
      model: 'gpt-5.4-mini',
      baseUrl: 'https://api.openai.com/v1',
      fetchFn: (async (_url, init) => {
        capturedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: 'ok' } }],
            usage: {
              prompt_tokens: 4000,
              completion_tokens: 200,
              total_tokens: 4200,
              prompt_tokens_details: { cached_tokens: 3000 },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch,
    });

    const r1 = await openAiClient.generateTurn({
      systemPrompt: 'STATIC_PROMPT',
      messages: [{ role: 'user', text: 'hi' }],
      tools: [],
      cacheKey: 'taskforge-v2:abc123',
    });
    expect(capturedBodies[0].model).toBe('gpt-5.4-mini');
    expect(capturedBodies[0].temperature).toBeUndefined();
    expect(capturedBodies[0].prompt_cache_key).toBe('taskforge-v2:abc123');
    expect(r1.usage?.cachedInputTokens).toBe(3000);

    openAiClient.setModel('gpt-5.4');
    await openAiClient.generateTurn({
      systemPrompt: 'STATIC_PROMPT',
      messages: [{ role: 'user', text: 'complex' }],
      tools: [],
      cacheKey: 'taskforge-v2:abc123',
    });
    expect(capturedBodies[1].model).toBe('gpt-5.4');
    expect(capturedBodies[1].temperature).toBeUndefined();

    // 2. Verify AgenticShell static prompt stability, tool compression, /cost, /model, and clean session file
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@taskforge.dev'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'TaskForge Test'], { cwd: dir, stdio: 'ignore' });
    fs.writeFileSync(path.join(dir, 'big1.txt'), `${'LINE_ONE_CONTENT\n'.repeat(120)}`);
    fs.writeFileSync(path.join(dir, 'big2.txt'), `${'LINE_TWO_CONTENT\n'.repeat(120)}`);
    fs.writeFileSync(path.join(dir, 'big3.txt'), `${'LINE_THREE_CONTENT\n'.repeat(120)}`);
    execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-q', '-m', 'chore: init'], { cwd: dir, stdio: 'ignore' });

    const model = new ScriptedModelClient((_req, turn) => {
      if (turn === 0) {
        return {
          text: '',
          providerLabel: 'OpenAI (gpt-5.4-mini)',
          toolCalls: [{ id: 'r1', name: 'read_file', args: { path: 'big1.txt' } }],
          usage: { inputTokens: 2000, cachedInputTokens: 0, outputTokens: 50, totalTokens: 2050 },
        };
      }
      if (turn === 1) {
        return {
          text: '',
          providerLabel: 'OpenAI (gpt-5.4-mini)',
          toolCalls: [{ id: 'r2', name: 'read_file', args: { path: 'big2.txt' } }],
          usage: { inputTokens: 3500, cachedInputTokens: 2000, outputTokens: 50, totalTokens: 3550 },
        };
      }
      if (turn === 2) {
        return {
          text: '',
          providerLabel: 'OpenAI (gpt-5.4-mini)',
          toolCalls: [{ id: 'r3', name: 'read_file', args: { path: 'big3.txt' } }],
          usage: { inputTokens: 5000, cachedInputTokens: 3200, outputTokens: 50, totalTokens: 5050 },
        };
      }
      return {
        text: 'Li os três arquivos com economia de tokens.',
        providerLabel: 'OpenAI (gpt-5.4-mini)',
        toolCalls: [],
        usage: { inputTokens: 4500, cachedInputTokens: 3800, outputTokens: 100, totalTokens: 4600 },
      };
    });

    shell = new AgenticShell({
      repoRoot: dir,
      modelClient: model,
      autoApprove: true,
      output: new PassThrough(),
    });

    const reply1 = plain(await shell.handleInput('leia big1, big2 e big3'));
    expect(reply1).toContain('economia de tokens');

    // Mutate git working tree and send a second turn — static systemPrompt MUST remain byte-identical!
    fs.writeFileSync(path.join(dir, 'dirty.txt'), 'uncommitted\n');
    await shell.handleInput('resuma o estado');

    expect(model.seenRequests.length).toBeGreaterThanOrEqual(5);
    const firstSys = model.seenRequests[0].systemPrompt;
    for (const req of model.seenRequests) {
      expect(req.systemPrompt).toBe(firstSys);
      expect(req.cacheKey).toMatch(/^taskforge-v2:[a-f0-9]{12}$/);
    }

    // By turn 3 (after 3 tool blocks), the oldest large tool output (big1.txt) MUST be compressed
    // while the latest 2 tool blocks (big2.txt and big3.txt) remain full!
    const turn3ToolMsgs = model.seenRequests[3].messages.filter((m) => m.role === 'tool');
    expect(turn3ToolMsgs).toHaveLength(3);
    expect(turn3ToolMsgs[0].results[0].output).toContain('[compressed older read_file output');
    expect(turn3ToolMsgs[1].results[0].output).not.toContain('[compressed older');
    expect(turn3ToolMsgs[2].results[0].output).not.toContain('[compressed older');

    // Named sessions preserve the bounded model context, including tool-call/result evidence.
    // Workspace context is refreshed on a resumed user turn, while the plan lives separately.
    const saved = new SessionStore(dir).load(shell.getAgentSession().getSnapshot().id)!;
    const savedUserTexts = saved.messages.filter((m) => m.role === 'user').map((m) => m.text);
    expect(savedUserTexts.some((text) => text.startsWith('leia big1, big2 e big3'))).toBe(true);
    expect(saved.messages.filter((message) => message.role === 'tool')).toHaveLength(3);
    expect(saved.usage?.totalTokens).toBeGreaterThan(0);

    // /cost reports real cached hit % and estimated USD
    const costOut = plain(await shell.handleInput('/cost'));
    expect(costOut).toContain('Session Token & Cache Usage');
    expect(costOut).toContain('gpt-5.4-mini');
    expect(costOut).toContain('cache hit');
    expect(costOut).toContain('USD');

    // /model switches live without restarting session
    expect(plain(await shell.handleInput('/model'))).toContain('gpt-5.4-mini');
    expect(plain(await shell.handleInput('/model gpt-5.4'))).toContain('Switched coordinator model to gpt-5.4');
    expect(plain(await shell.handleInput('/model'))).toContain('gpt-5.4');
  });

  it('proactively warns when session grows too long on BOTH the API side and the Agents/Workers side, and reports both in /cost', async () => {
    const registry = new AgentRegistry(false);
    registry.register(
      makeStubAdapter('codex', 'Codex CLI', {
        onExecute: () => ({
          success: true,
          message: 'Codex done',
          output: 'Analyzed backend modules.',
          durationMs: 1200,
          usage: {
            inputTokens: 160_000,
            cachedInputTokens: 90_000,
            outputTokens: 10_000,
            totalTokens: 170_000,
            source: 'provider_reported',
          },
        }),
      }),
    );
    registry.register(
      makeStubAdapter('agy', 'Google Antigravity', {
        onExecute: () => ({
          success: true,
          message: 'Antigravity done',
          output: 'Analyzed frontend specs.',
          durationMs: 1100,
          usage: {
            inputTokens: 150_000,
            cachedInputTokens: 80_000,
            outputTokens: 10_000,
            totalTokens: 160_000,
            source: 'provider_reported',
          },
        }),
      }),
    );

    const progressLines: string[] = [];
    const output = new PassThrough();
    output.on('data', (chunk) => progressLines.push(plain(String(chunk))));

    const model = new ScriptedModelClient((_req, turn) => {
      if (turn === 0) {
        // Turn 1: heavy API context (warn level: 42k) + dispatches 2 heavy workers (330k total -> warn level)
        return {
          text: '',
          providerLabel: 'OpenAI (gpt-5.4-mini)',
          toolCalls: [
            {
              id: 'heavy-ro',
              name: 'dispatch_readonly_agents',
              args: {
                agents: ['codex', 'agy'],
                tasks: [
                  { title: 'Auditar backend', prompt: 'Analise backend' },
                  { title: 'Auditar frontend', prompt: 'Analise frontend' },
                ],
              },
            },
          ],
          usage: { inputTokens: 18_000, cachedInputTokens: 12_000, outputTokens: 100, totalTokens: 18_100 },
        };
      }
      if (turn === 1) {
        return {
          text: 'Auditoria concluída pelos 2 agentes.',
          providerLabel: 'OpenAI (gpt-5.4-mini)',
          toolCalls: [],
          usage: { inputTokens: 42_000, cachedInputTokens: 30_000, outputTokens: 150, totalTokens: 42_150 },
        };
      }
      if (turn === 2) {
        // Turn 2: stays at same warn level — MUST NOT spam duplicate warning!
        return {
          text: 'Segundo turno no mesmo patamar.',
          providerLabel: 'OpenAI (gpt-5.4-mini)',
          toolCalls: [],
          usage: { inputTokens: 44_000, cachedInputTokens: 36_000, outputTokens: 80, totalTokens: 44_080 },
        };
      }
      // Turn 3: crosses HIGH API threshold (78k) -> MUST escalate warning!
      return {
        text: 'Terceiro turno muito longo.',
        providerLabel: 'OpenAI (gpt-5.4-mini)',
        toolCalls: [],
        usage: { inputTokens: 78_000, cachedInputTokens: 60_000, outputTokens: 120, totalTokens: 78_120 },
      };
    });

    shell = new AgenticShell({
      repoRoot: dir,
      agentRegistry: registry,
      modelClient: model,
      autoApprove: true,
      output,
    });

    // Turn 1 triggers BOTH [API] warn and [Agentes] warn, plus inline heavy-task warnings in progress!
    const r1 = plain(await shell.handleInput('audite tudo com codex e agy'));
    expect(r1).toContain('Auditoria concluída');
    expect(r1).toContain('⚠ [API] Sessão ficando longa');
    expect(r1).toContain('/compact');
    expect(r1).toContain('⚠ [Agentes] Sessão dos workers já está longa');
    expect(r1).toContain('codex');
    expect(r1).toContain('agy');
    expect(progressLines.join('\n')).toContain('⚠ [Agente:codex] Execução longa/pesada');

    // Turn 2 at same severity must NOT repeat the same warning (no spam)
    const r2 = plain(await shell.handleInput('próxima pergunta'));
    expect(r2).not.toContain('⚠ [API]');
    expect(r2).not.toContain('⚠ [Agentes]');

    // Turn 3 crosses HIGH API threshold -> emits escalated API warning
    const r3 = plain(await shell.handleInput('mais uma análise pesada'));
    expect(r3).toContain('⚠ [API] Sessão muito longa');

    // /cost displays BOTH Coordinator (API) and Workers (Agentes) health + per-agent breakdown
    const costOut = plain(await shell.handleInput('/cost'));
    expect(costOut).toContain('Coordinator (API)');
    expect(costOut).toContain('muito longa');
    expect(costOut).toContain('Workers (Agentes)');
    expect(costOut).toContain('ficando longa');
    expect(costOut).toContain('codex: 170,000 tok (1x)');
    expect(costOut).toContain('agy: 160,000 tok (1x)');

    // /clear resets both API and Worker counters to healthy
    await shell.handleInput('/clear');
    const costAfterClear = plain(await shell.handleInput('/cost'));
    expect(costAfterClear).toContain('Dispatches: 0');
    expect(costAfterClear).toContain('saudável');
  });

  it('applies reasoning_effort (/effort), delta Workspace Context, semantic /compact, low-effort read-only workers, and parallel read tools', async () => {
    // 1. OpenAICoordinatorClient sends reasoning_effort="low" by default on gpt-5.4-mini, supports live switch, omits on gpt-4.1-mini
    const bodies: Array<Record<string, unknown>> = [];
    const openAi = new OpenAICoordinatorClient({
      apiKey: 'test-key',
      model: 'gpt-5.4-mini',
      baseUrl: 'https://api.openai.com/v1',
      fetchFn: (async (_u, init) => {
        bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'ok' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch,
    });
    await openAi.generateTurn({ systemPrompt: 'S', messages: [{ role: 'user', text: 'a' }], tools: [] });
    expect(bodies[0].reasoning_effort).toBe('low');

    openAi.setReasoningEffort('high');
    await openAi.generateTurn({ systemPrompt: 'S', messages: [{ role: 'user', text: 'b' }], tools: [] });
    expect(bodies[1].reasoning_effort).toBe('high');

    // On /chat/completions with function tools, gpt-5.4-mini must downgrade to reasoning_effort="none"
    await openAi.generateTurn({
      systemPrompt: 'S',
      messages: [{ role: 'user', text: 'with tools' }],
      tools: [
        {
          name: 'ping',
          description: 'ping',
          risk: 'read',
          parameters: { type: 'object', properties: {} },
          execute: async () => ({ ok: true, output: 'pong' }),
        },
      ],
    });
    expect(bodies[2].reasoning_effort).toBe('none');

    openAi.setModel('gpt-4.1-mini');
    await openAi.generateTurn({ systemPrompt: 'S', messages: [{ role: 'user', text: 'c' }], tools: [] });
    expect(bodies[3].reasoning_effort).toBeUndefined();
    expect(bodies[3].temperature).toBe(0.2);

    // 2. Shell end-to-end: delta context + parallel read_file + low-effort workers + semantic /compact + /effort
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@taskforge.dev'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'TaskForge Test'], { cwd: dir, stdio: 'ignore' });
    fs.writeFileSync(path.join(dir, 'a.txt'), 'ALPHA\n');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'BETA\n');
    fs.writeFileSync(path.join(dir, 'c.txt'), 'GAMMA\n');
    execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-q', '-m', 'chore: init'], { cwd: dir, stdio: 'ignore' });

    const observedWorkerEfforts: Array<string | undefined> = [];
    const registry = new AgentRegistry(false);
    registry.register(
      makeStubAdapter('codex', 'Codex CLI', {
        onExecute: (_a, ctx) => {
          observedWorkerEfforts.push(ctx.effort);
          return { success: true, message: 'ok', output: 'Codex summary', durationMs: 20 };
        },
      }),
    );

    let summarizeCalls = 0;
    const model = new ScriptedModelClient((_req, turn) => {
      if (turn === 0) {
        // Emit 3 read_file calls + 1 dispatch_readonly_agents in the same turn -> all run in parallel!
        return {
          text: '',
          providerLabel: 'OpenAI (gpt-5.4-mini)',
          toolCalls: [
            { id: 'rf-1', name: 'read_file', args: { path: 'a.txt' } },
            { id: 'rf-2', name: 'read_file', args: { path: 'b.txt' } },
            { id: 'rf-3', name: 'read_file', args: { path: 'c.txt' } },
            {
              id: 'ro-1',
              name: 'dispatch_readonly_agents',
              args: { agents: ['codex'], tasks: [{ title: 'Check a.txt', prompt: 'Inspect a.txt' }] },
            },
          ],
        };
      }
      return {
        text: `Turn ${turn} ok`,
        providerLabel: 'OpenAI (gpt-5.4-mini)',
        toolCalls: [],
      };
    });

    shell = new AgenticShell({
      repoRoot: dir,
      agentRegistry: registry,
      modelClient: model,
      autoApprove: true,
      output: new PassThrough(),
      summarizeHistory: async () => {
        summarizeCalls++;
        return '- Goal: inspect a/b/c files\n- Result: verified ALPHA/BETA/GAMMA';
      },
    });

    // /effort command works live
    expect(plain(await shell.handleInput('/effort'))).toContain('Active: low');
    expect(plain(await shell.handleInput('/effort medium'))).toContain('set to medium');
    expect(plain(await shell.handleInput('/effort bogus'))).toContain('Invalid effort');

    // Turn 1: full [Workspace Context] + parallel reads + worker receives effort="low"
    await shell.handleInput('leia a, b, c e consulte codex');
    const firstUserMsg = model.seenRequests[0].messages[0];
    expect(firstUserMsg.role).toBe('user');
    if (firstUserMsg.role === 'user') {
      expect(firstUserMsg.text).toContain('[Workspace Context]');
    }
    const toolResultsMsg = model.seenRequests[1].messages.find((m) => m.role === 'tool');
    expect(toolResultsMsg?.role).toBe('tool');
    if (toolResultsMsg?.role === 'tool') {
      expect(toolResultsMsg.results.map((r) => r.toolCallId)).toEqual(['rf-1', 'rf-2', 'rf-3', 'ro-1']);
      expect(toolResultsMsg.results[0].output).toContain('ALPHA');
      expect(toolResultsMsg.results[1].output).toContain('BETA');
      expect(toolResultsMsg.results[2].output).toContain('GAMMA');
    }
    expect(observedWorkerEfforts).toEqual(['low']);

    // Turn 2 (no repo changes): delta context is EMPTY (0 extra context tokens!)
    await shell.handleInput('turno sem mudança');
    const turn2Users = model.seenRequests[2].messages.filter((m) => m.role === 'user');
    const lastUserTurn2 = turn2Users[turn2Users.length - 1];
    expect(lastUserTurn2.text).toBe('turno sem mudança');

    // Turn 3 (repo git state changes): emits compact [Workspace Context Delta] with ONLY Git line
    fs.writeFileSync(path.join(dir, 'delta.txt'), 'changed\n');
    await shell.handleInput('turno com arquivo novo');
    const turn3Users = model.seenRequests[3].messages.filter((m) => m.role === 'user');
    const lastUserTurn3 = turn3Users[turn3Users.length - 1];
    expect(lastUserTurn3.text).toContain('[Workspace Context Delta]');
    expect(lastUserTurn3.text).toContain('Git:');
    expect(lastUserTurn3.text).not.toContain('Workers:');

    // Add a few more turns so /compact summarizes earlier turns semantically
    await shell.handleInput('turno 4');
    await shell.handleInput('turno 5');
    await shell.handleInput('turno 6');
    const compactOut = plain(await shell.handleInput('/compact'));
    expect(compactOut).toContain('semantic summary');
    expect(summarizeCalls).toBe(1);
    const compactedHistory = shell.getCoordinator().getHistory();
    expect(compactedHistory[0].role).toBe('user');
    if (compactedHistory[0].role === 'user') {
      expect(compactedHistory[0].text).toContain('[Session Summary');
      expect(compactedHistory[0].text).toContain('verified ALPHA/BETA/GAMMA');
    }
  });

  it('renders modern agent-CLI UI elements (footer status bar, animated spinner, progress formatting, boxed cards, and markdown)', async () => {
    // 1. Progress formatting turns raw tool/status events into clean colored bullets
    expect(plain(formatV2ProgressLine('⚙ read_file path="src/app.ts"'))).toContain('● read_file path="src/app.ts"');
    expect(plain(formatV2ProgressLine('⚡ Starting multi-agent worktree run'))).toContain('⚡ Starting multi-agent');
    expect(plain(formatV2ProgressLine('⚠ Warning text'))).toContain('⚠ Warning text');

    // 2. Footer status panel renders idle workspace/model/cache bar AND active spinner bar
    const idlePanel = buildV2FooterPanel({
      cols: 100,
      snapshot: {
        branch: 'main',
        model: 'gpt-5.4-mini',
        effort: 'low',
        autoApprove: true,
        awaitingApproval: false,
        totalTokens: 12_400,
        cacheHitPct: 82,
        apiSeverity: 'warn',
        workerSeverity: 'ok',
        workerDispatches: 2,
      },
    });
    expect(idlePanel).toHaveLength(2);
    const idleText = plain(idlePanel[1]);
    expect(idleText).toContain('main');
    expect(idleText).toContain('gpt-5.4-mini');
    expect(idleText).toContain('⚡ auto');
    expect(idleText).toContain('82% cache');
    expect(idleText).toContain('sessão longa');

    const busyPanel = buildV2FooterPanel({
      cols: 100,
      snapshot: {
        branch: 'main',
        model: 'gpt-5.4-mini',
        autoApprove: false,
        awaitingApproval: false,
        totalTokens: 0,
        cacheHitPct: 0,
        apiSeverity: 'ok',
        workerSeverity: 'ok',
        workerDispatches: 0,
      },
      busy: {
        startedAt: Date.now() - 5000,
        frameIndex: 3,
        activity: '⚙ read_file package.json',
      },
    });
    expect(plain(busyPanel[1])).toContain('Working (5s)');
    expect(plain(busyPanel[1])).toContain('read_file package.json');
    expect(plain(busyPanel[1])).toContain('Ctrl+C cancel');

    // 3. Slash menu catalog includes all v2 commands
    const cmds = V2_SLASH_MENU_ITEMS.map((c) => c.cmd);
    expect(cmds).toContain('/model');
    expect(cmds).toContain('/effort');
    expect(cmds).toContain('/cost');
    expect(cmds).toContain('/recover');
    expect(cmds).toContain('/compact');

    // 4. AgenticShell renders boxed /help, /cost, /agents cards and rich markdown replies
    const model = new ScriptedModelClient(() => ({
      text: '## Resumo\n- Item **principal** em `src/index.ts`\n```ts\nexport const ok = true;\n```',
      providerLabel: 'OpenAI (gpt-5.4-mini)',
      toolCalls: [],
    }));
    shell = new AgenticShell({ repoRoot: dir, modelClient: model, output: new PassThrough() });
    const helpCard = plain(await shell.handleInput('/help'));
    expect(helpCard).toContain('╭─ ✦ TaskForge v2 Commands');
    expect(helpCard).toContain('╰─');

    const mdReply = plain(await shell.handleInput('me dê um resumo'));
    expect(mdReply).toContain('✦ Resumo');
    expect(mdReply).toContain('╭─ ts ');
    expect(mdReply).toContain('export const ok = true;');
  });

  it('compacts a single long tool-heavy turn (24 msgs, 1 user msg) and fully resets counters + alerts on /compact and /clear', async () => {
    fs.writeFileSync(path.join(dir, 'sample.txt'), 'hello\n');
    let toolCallsSent = 0;
    const model = new ScriptedModelClient(() => {
      if (toolCallsSent < 11) {
        toolCallsSent++;
        return {
          text: '',
          providerLabel: 'OpenAI (gpt-5.4-nano)',
          toolCalls: [{ id: `tc-${toolCallsSent}`, name: 'read_file', args: { path: 'sample.txt' } }],
          usage: { inputTokens: 10_000, cachedInputTokens: 6_000, outputTokens: 100, totalTokens: 10_100 },
        };
      }
      return {
        text: 'Concluí todas as 11 verificações com sucesso.',
        providerLabel: 'OpenAI (gpt-5.4-nano)',
        toolCalls: [],
        usage: { inputTokens: 75_000, cachedInputTokens: 50_000, outputTokens: 200, totalTokens: 75_200 },
      };
    }, 'gpt-5.4-nano');

    shell = new AgenticShell({
      repoRoot: dir,
      modelClient: model,
      autoApprove: true,
      output: new PassThrough(),
      summarizeHistory: async () => '- Ran 11 inspections on sample.txt and verified workspace health.',
    });

    const reply = plain(await shell.handleInput('sim faça isso'));
    expect(reply).toContain('Concluí todas as 11 verificações');
    // 1 user + 11 (assistant + tool) + 1 final assistant = 24 messages
    expect(shell.getCoordinator().getHistory().length).toBe(24);
    expect(plain(await shell.handleInput('/cost'))).toContain('muito longa');

    // /compact MUST actually condense the 24-message single turn down to 2 messages and restore healthy status!
    const compactOut = plain(await shell.handleInput('/compact'));
    expect(compactOut).toContain('condensed 23 message(s), kept 2');
    expect(shell.getCoordinator().getHistory().length).toBe(2);
    expect(shell.getCoordinator().getSessionUsage().turnsSinceCompact).toBe(0);
    const costAfterCompact = plain(await shell.handleInput('/cost'));
    expect(costAfterCompact).toContain('Coordinator (API) — ✔ saudável');

    // /clear MUST zero all cumulative token counters so footer & /cost start completely fresh!
    await shell.handleInput('/clear');
    const usageAfterClear = shell.getCoordinator().getSessionUsage();
    expect(usageAfterClear.totalTokens).toBe(0);
    expect(usageAfterClear.modelTurns).toBe(0);
    expect(usageAfterClear.inputTokens).toBe(0);
    expect(plain(await shell.handleInput('/cost'))).toContain('Total     : 0 tokens');
  });

  it('uses SmartAgentRouter end-to-end in dispatch_readonly_agents and displays 4h quota load in /agents', async () => {
    const usedAgents: string[] = [];
    const registry = new AgentRegistry(false);
    registry.register(
      makeStubAdapter('codex', 'Codex CLI', {
        onExecute: () => {
          usedAgents.push('codex');
          return {
            success: true,
            message: 'codex ok',
            output: 'Codex output',
            durationMs: 50,
            usage: {
              inputTokens: 2_800_000,
              cachedInputTokens: 0,
              outputTokens: 20_000,
              totalTokens: 2_820_000,
              source: 'provider_reported',
            },
          };
        },
      }),
    );
    registry.register(
      makeStubAdapter('claude', 'Claude Code', {
        onExecute: () => {
          usedAgents.push('claude');
          return {
            success: true,
            message: 'claude ok',
            output: 'Claude output',
            durationMs: 50,
            usage: { inputTokens: 10_000, outputTokens: 1_000, totalTokens: 11_000, source: 'provider_reported' },
          };
        },
      }),
    );
    registry.register(
      makeStubAdapter('agy', 'Google Antigravity', {
        onExecute: () => {
          usedAgents.push('agy');
          return {
            success: true,
            message: 'agy ok',
            output: 'Agy output',
            durationMs: 50,
            usage: { inputTokens: 10_000, outputTokens: 1_000, totalTokens: 11_000, source: 'provider_reported' },
          };
        },
      }),
    );

    const progress: string[] = [];
    const output = new PassThrough();
    output.on('data', (chunk) => progress.push(plain(String(chunk))));

    const model = new ScriptedModelClient((_req, turn) => {
      if (turn === 0) {
        return {
          text: '',
          providerLabel: 'OpenAI (gpt-5.4-nano)',
          toolCalls: [
            {
              id: 'ro-heavy',
              name: 'dispatch_readonly_agents',
              args: {
                tasks: [{ title: 'Heavy Codex check', prompt: 'Inspect repo', agent: 'codex' }],
              },
            },
          ],
        };
      }
      if (turn === 1) {
        // Second batch without explicit agent: SmartAgentRouter MUST spare overloaded codex!
        return {
          text: '',
          providerLabel: 'OpenAI (gpt-5.4-nano)',
          toolCalls: [
            {
              id: 'ro-smart',
              name: 'dispatch_readonly_agents',
              args: {
                tasks: [
                  {
                    title: 'Analyze distributed architecture',
                    prompt: 'Inspect architecture invariants and security boundaries across the repo',
                  },
                ],
              },
            },
          ],
        };
      }
      return {
        text: 'Roteamento inteligente concluído.',
        providerLabel: 'OpenAI (gpt-5.4-nano)',
        toolCalls: [],
      };
    }, 'gpt-5.4-nano');

    shell = new AgenticShell({
      repoRoot: dir,
      agentRegistry: registry,
      modelClient: model,
      autoApprove: true,
      output,
    });

    await shell.handleInput('faça duas análises inteligentes');
    expect(usedAgents[0]).toBe('codex');
    // Second dispatch MUST NOT pick overloaded codex (2.8M tokens) — picks claude or agy instead!
    expect(usedAgents[1]).not.toBe('codex');
    expect(progress.join('\n')).toContain('🧭 [R1]');

    const agentsCard = plain(await shell.handleInput('/agents'));
    expect(agentsCard).toContain('Smart Agent Router');
    expect(agentsCard).toContain('high load');
  });

  it('normalizes directory globs (/* -> /**), mirrors 4h usage across repos in global DB, renders live parallel worker ticker, and parses OpenAI SSE streams', async () => {
    // 1. Directory glob normalization prevents false scope-gate rejections on nested files
    fs.mkdirSync(path.join(dir, 'packages', 'interview-engine'), { recursive: true });
    expect(normalizeWorktreeScopeGlob('packages/interview-engine/*', dir)).toBe('packages/interview-engine/**');
    expect(normalizeWorktreeScopeGlob('packages/interview-engine/', dir)).toBe('packages/interview-engine/**');
    expect(normalizeWorktreeScopeGlob('packages/interview-engine', dir)).toBe('packages/interview-engine/**');
    expect(normalizeWorktreeScopeGlob('src/*.ts', dir)).toBe('src/*.ts');
    expect(normalizeWorktreeScopeGlob('src/index.ts', dir)).toBe('src/index.ts');
    expect(normalizeWorktreeScopeGlob('**', dir)).toBe('**');

    // 2. Global cross-project 4h usage mirroring (repo A writes -> repo B reads via SmartTelemetryProvider)
    const globalDb = new TaskForgeDatabase(':memory:');
    const repoBDb = new TaskForgeDatabase(':memory:');
    try {
      recordGlobalAgentUsage(globalDb, {
        agentId: 'codex',
        repoRoot: '/tmp/repo-a',
        source: 'worktree',
        inputTokens: 1_800_000,
        cachedInputTokens: 200_000,
        outputTokens: 20_000,
        totalTokens: 1_820_000,
        durationMs: 90_000,
      });
      const globalLoads = getGlobalRecentAgentUsage(globalDb);
      expect(globalLoads.get('codex')?.totalTokens).toBe(1_820_000);
      expect(globalLoads.get('codex')?.effectiveTokens).toBe(1_640_000);

      const repoBTelemetry = createSmartTelemetryProvider(
        () => repoBDb,
        undefined,
        4 * 3_600_000,
        () => globalDb,
      );
      expect(repoBTelemetry.getRecentLoads().get('codex')?.effectiveTokens).toBe(1_640_000);
    } finally {
      globalDb.close();
      repoBDb.close();
    }

    // 3. Live parallel worker ticker renders multi-worker rows right above prompt
    const tickerPanel = buildV2FooterPanel({
      cols: 100,
      snapshot: {
        branch: 'main',
        model: 'gpt-5.4-nano',
        autoApprove: true,
        awaitingApproval: false,
        totalTokens: 0,
        cacheHitPct: 0,
        apiSeverity: 'ok',
        workerSeverity: 'ok',
        workerDispatches: 0,
      },
      busy: {
        startedAt: Date.now() - 12_000,
        frameIndex: 2,
        activity: 'working',
        maxParallel: 4,
        activeWorkers: [
          { id: 'T1', agentName: 'Codex CLI', label: 'Implement engine', startedAt: Date.now() - 10_000 },
          { id: 'T2', agentName: 'Google Antigravity', label: 'Verify docs', startedAt: Date.now() - 8_000 },
        ],
      },
    });
    expect(tickerPanel.length).toBe(4); // divider + header + 2 worker rows
    expect(plain(tickerPanel[1])).toContain('2/4 active');
    expect(plain(tickerPanel[2])).toContain('T1 [Codex CLI]: Implement engine');
    expect(plain(tickerPanel[3])).toContain('T2 [Google Antigravity]: Verify docs');

    // 4. OpenAI SSE streaming parses deltas, streamed tool_calls, and cached_tokens usage
    const streamedChunks: string[] = [];
    let sentBody: Record<string, unknown> | undefined;
    const sseText = [
      'data: {"choices":[{"delta":{"content":"Olá "}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"mundo!"}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_sse_1","function":{"name":"read_file","arguments":"{\\"path\\":"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"a.txt\\"}"}}]}}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":3000,"completion_tokens":40,"total_tokens":3040,"prompt_tokens_details":{"cached_tokens":2400}}}\n\n',
      'data: [DONE]\n\n',
    ].join('');

    const sseClient = new OpenAICoordinatorClient({
      apiKey: 'test-key',
      model: 'gpt-5.4-nano',
      baseUrl: 'https://api.openai.com/v1',
      fetchFn: (async (_u, init) => {
        sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(sseText));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }) as typeof fetch,
    });

    const sseRes = await sseClient.generateTurn({
      systemPrompt: 'STATIC',
      messages: [{ role: 'user', text: 'oi' }],
      tools: [],
      onTextDelta: (d) => streamedChunks.push(d),
    });
    expect(sentBody?.stream).toBe(true);
    expect(sentBody?.stream_options).toEqual({ include_usage: true });
    expect(streamedChunks).toEqual(['Olá ', 'mundo!']);
    expect(sseRes.text).toBe('Olá mundo!');
    expect(sseRes.toolCalls).toEqual([{ id: 'call_sse_1', name: 'read_file', args: { path: 'a.txt' } }]);
    expect(sseRes.usage?.cachedInputTokens).toBe(2400);
  });
});
