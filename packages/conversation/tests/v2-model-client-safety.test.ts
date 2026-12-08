import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AgentQuotaTracker,
  AgentRegistry,
  ClaudeCodeAdapter,
  type AgentAdapter,
  type AuthStatus,
} from '@taskforge/agents';
import { getDefaultConfig } from '@taskforge/shared';
import {
  AutoCoordinatorClient,
  CliFallbackCoordinatorClient,
  GeminiCoordinatorClient,
  OllamaCoordinatorClient,
  OpenAICoordinatorClient,
} from '../src/v2/model-client.js';
import { CoordinatorAgent } from '../src/v2/coordinator-agent.js';
import { PolicyGate } from '../src/v2/policy-gate.js';
import type { ModelTurnRequest } from '../src/v2/types.js';

const request: ModelTurnRequest = {
  systemPrompt: 'Test coordinator',
  messages: [{ role: 'user', text: 'Inspect this project' }],
  tools: [],
};
const reply = { value: { message: 'Complete', toolCalls: [] }, tokens: 7 };

function cli(id: string, overrides: Partial<AgentAdapter> = {}): AgentAdapter {
  return {
    id,
    name: id,
    detect: async () => true,
    authStatus: async () => ({ state: 'signed_in' }),
    capabilities: async () => ({
      canRead: true,
      canWrite: true,
      canExecute: true,
      languages: [],
      tools: [],
    }),
    execute: async () => ({ success: true, message: 'unused', durationMs: 0 }),
    structuredQuery: async () => reply,
    ...overrides,
  };
}

function registry(...agents: AgentAdapter[]): AgentRegistry {
  const result = new AgentRegistry(false);
  for (const agent of agents) result.register(agent);
  return result;
}

describe('coordinator CLI selection and cancellation', () => {
  let temp: string;
  beforeEach(() => {
    AgentQuotaTracker.resetInstance();
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-coordinator-cli-'));
  });
  afterEach(() => {
    AgentQuotaTracker.resetInstance();
    vi.unstubAllEnvs();
    fs.rmSync(temp, { recursive: true, force: true });
  });

  it('skips a signed-out CLI and tries eligible clients in deterministic order', async () => {
    const calls: string[] = [];
    const signedOut = cli('claude', {
      authStatus: async () => ({ state: 'signed_out' }),
      structuredQuery: async () => {
        calls.push('claude');
        return reply;
      },
    });
    const codex = cli('codex', {
      structuredQuery: async () => {
        calls.push('codex');
        return reply;
      },
    });
    const client = new CliFallbackCoordinatorClient({
      agentRegistry: registry(codex, signedOut),
      repoRoot: temp,
    });
    expect((await client.describe()).model).toContain('codex');
    expect((await client.generateTurn(request)).text).toBe('Complete');
    expect(calls).toEqual(['codex']);
  });

  it.each(['absent', 'throws', 'unknown'] as const)(
    'keeps an installed CLI with %s auth status eligible without claiming verified authentication',
    async (mode) => {
      const authStatus =
        mode === 'absent'
          ? undefined
          : mode === 'throws'
            ? (): Promise<AuthStatus> => {
                throw new Error('status command unsupported');
              }
            : async (): Promise<AuthStatus> => ({ state: 'unknown' });
      const client = new CliFallbackCoordinatorClient({
        agentRegistry: registry(cli('claude', { authStatus })),
        repoRoot: temp,
      });
      expect((await client.describe()).detail).toContain('authentication status unknown');
      expect((await client.generateTurn(request)).text).toBe('Complete');
    },
  );

  it('falls back from Claude to Codex after a failed query, regardless of registration order', async () => {
    const calls: string[] = [];
    const notices: string[] = [];
    const client = new CliFallbackCoordinatorClient({
      agentRegistry: registry(
        cli('codex', {
          structuredQuery: async () => {
            calls.push('codex');
            return reply;
          },
        }),
        cli('claude', {
          structuredQuery: async () => {
            calls.push('claude');
            throw new Error('provider unavailable');
          },
        }),
      ),
      repoRoot: temp,
      onFailover: (line) => notices.push(line),
    });
    expect((await client.generateTurn(request)).providerLabel).toContain('codex');
    expect(calls).toEqual(['claude', 'codex']);
    expect(notices).toHaveLength(1);
  });

  it('does not advertise Antigravity workers or a local HTTP adapter as CLI coordinators', async () => {
    const queries = vi.fn(async () => reply);
    const client = new CliFallbackCoordinatorClient({
      agentRegistry: registry(
        cli('agy', { structuredQuery: undefined }),
        cli('ollama', { structuredQuery: queries }),
      ),
      repoRoot: temp,
    });
    expect((await client.describe()).ready).toBe(false);
    await expect(client.generateTurn(request)).rejects.toThrow('no API key is required');
    expect(queries).not.toHaveBeenCalled();
  });

  it.each(['throw', 'reject'] as const)(
    'isolates observers that %s during CLI and HTTP failover',
    async (failure) => {
      const observe = () => {
        if (failure === 'throw') throw new Error('renderer failed');
        return Promise.reject(new Error('renderer rejected'));
      };
      const agents = registry(
        cli('claude', {
          structuredQuery: async () => {
            throw new Error('unavailable');
          },
        }),
        cli('codex'),
      );
      const cliClient = new CliFallbackCoordinatorClient({
        agentRegistry: agents,
        repoRoot: temp,
        onFailover: observe,
      });
      expect((await cliClient.generateTurn(request)).text).toBe('Complete');
      const config = getDefaultConfig();
      config.router.apiKey = 'test-key';
      const auto = new AutoCoordinatorClient({
        config,
        repoRoot: temp,
        agentRegistry: agents,
        onFailover: observe,
        fetchFn: async () => new Response('unavailable', { status: 503 }),
      });
      expect((await auto.generateTurn(request)).text).toBe('Complete');
    },
  );

  it('tells the CLI to respect the host session mode and approval policy', async () => {
    let prompt = '';
    const client = new CliFallbackCoordinatorClient({
      repoRoot: temp,
      agentRegistry: registry(
        cli('claude', {
          structuredQuery: async (query) => {
            prompt = query.prompt;
            return reply;
          },
        }),
      ),
    });
    await client.generateTurn({
      ...request,
      messages: [{ role: 'user', text: '[Agent Session]\nMode: plan.' }],
    });
    expect(prompt).toContain('a proposal does not authorize or guarantee execution');
    expect(prompt).toContain('In plan mode, inspect the project and use update_plan only');
    expect(prompt).toContain('Changes require code mode');
    expect(prompt).not.toContain('WILL execute any');
  });

  it('stops an actual CLI subprocess on abort and never starts the next provider', async () => {
    const started = path.join(temp, 'started');
    const binary = path.join(temp, 'claude');
    fs.writeFileSync(
      binary,
      `#!/usr/bin/env node\nconst fs=require('node:fs');\nif(process.argv[2]==='auth'){console.log(JSON.stringify({loggedIn:true}));process.exit(0);}\nfs.writeFileSync(${JSON.stringify(started)},String(process.pid));\nsetInterval(()=>{},1000);\n`,
      { mode: 0o755 },
    );
    const next = vi.fn(async () => reply);
    const client = new CliFallbackCoordinatorClient({
      agentRegistry: registry(
        new ClaudeCodeAdapter({ binaryPath: binary }),
        cli('codex', { structuredQuery: next }),
      ),
      repoRoot: temp,
    });
    const controller = new AbortController();
    const pending = client.generateTurn({ ...request, abortSignal: controller.signal });
    const settled = pending.catch((error: Error) => error);
    await vi.waitFor(() => expect(fs.existsSync(started)).toBe(true), { timeout: 3_000 });
    const pid = Number(fs.readFileSync(started, 'utf8'));
    controller.abort();
    expect(await settled).toBeInstanceOf(Error);
    expect(((await settled) as Error).message).toBe('Request aborted.');
    expect(next).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 3_000 });
  });

  it('does not perform detection or model work for an already aborted request', async () => {
    const detect = vi.fn(async () => true);
    const client = new CliFallbackCoordinatorClient({
      agentRegistry: registry(cli('claude', { detect })),
      repoRoot: temp,
    });
    const controller = new AbortController();
    controller.abort();
    await expect(
      client.generateTurn({ ...request, abortSignal: controller.signal }),
    ).rejects.toThrow('aborted');
    expect(detect).not.toHaveBeenCalled();
  });

  it('keeps explicit CLI mode offline even with API keys configured and every CLI failing', async () => {
    const config = getDefaultConfig();
    config.coordinator.provider = 'cli';
    config.router.apiKey = 'test-openai-key';
    vi.stubEnv('GEMINI_API_KEY', 'test-gemini-key');
    const fetchFn = vi.fn<typeof fetch>();
    const client = new AutoCoordinatorClient({
      config,
      repoRoot: temp,
      fetchFn,
      agentRegistry: registry(
        cli('claude', {
          structuredQuery: async () => {
            throw new Error('CLI unavailable');
          },
        }),
      ),
    });
    expect((await client.describe()).provider).toBe('CLI fallback');
    await expect(client.generateTurn(request)).rejects.toThrow('All CLI coordinators failed');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('preserves auto mode fallback from an unavailable HTTP provider to the CLI', async () => {
    const config = getDefaultConfig();
    config.coordinator.provider = 'auto';
    config.router.apiKey = 'test-openai-key';
    const fetchFn = vi.fn<typeof fetch>(async () => new Response('unavailable', { status: 503 }));
    const client = new AutoCoordinatorClient({
      config,
      repoRoot: temp,
      fetchFn,
      agentRegistry: registry(cli('codex')),
    });
    expect((await client.generateTurn(request)).providerLabel).toContain('codex');
    expect(fetchFn.mock.calls.some(([url]) => String(url).endsWith('/chat/completions'))).toBe(
      true,
    );
  });
});

describe('provider tool argument parsing', () => {
  it.each(['{', '[]', 'null', '42'])(
    'preserves invalid OpenAI arguments %s as a recoverable tool error',
    async (argumentsJson) => {
      const client = new OpenAICoordinatorClient({
        apiKey: 'test',
        model: 'test',
        baseUrl: 'https://example.test',
        fetchFn: async () =>
          Response.json({
            choices: [
              {
                message: {
                  tool_calls: [
                    { id: 'call-1', function: { name: 'write_file', arguments: argumentsJson } },
                  ],
                },
              },
            ],
          }),
      });
      const response = await client.generateTurn(request);
      expect(response.toolCalls[0]).toMatchObject({ id: 'call-1', name: 'write_file', args: {} });
      expect(response.toolCalls[0].argumentError).toContain('JSON');
    },
  );

  it('applies the same object requirement to Gemini, Ollama and CLI calls', async () => {
    const clients = [
      new GeminiCoordinatorClient({
        apiKey: 'test',
        model: 'test',
        baseUrl: 'https://example.test',
        fetchFn: async () =>
          Response.json({
            candidates: [
              { content: { parts: [{ functionCall: { name: 'write_file', args: [] } }] } },
            ],
          }),
      }),
      new OllamaCoordinatorClient({
        model: 'test',
        fetchFn: async () =>
          Response.json({
            message: { tool_calls: [{ function: { name: 'write_file', arguments: 'null' } }] },
          }),
      }),
      new CliFallbackCoordinatorClient({
        repoRoot: process.cwd(),
        agentRegistry: registry(
          cli('claude', {
            structuredQuery: async () => ({
              value: { message: '', toolCalls: [{ name: 'write_file', argsJson: '{' }] },
            }),
          }),
        ),
      }),
    ];
    for (const client of clients)
      expect((await client.generateTurn(request)).toolCalls[0].argumentError).toBeTruthy();
  });

  it('preserves a truncated streamed tool call as an error instead of treating it as empty arguments', async () => {
    const client = new OpenAICoordinatorClient({
      apiKey: 'test',
      model: 'test',
      baseUrl: 'https://example.test',
      fetchFn: async () =>
        new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'partial', function: { name: 'write_file', arguments: '{"path":' } }] } }] })}\n\n`,
          { headers: { 'Content-Type': 'text/event-stream' } },
        ),
    });
    const response = await client.generateTurn({ ...request, onTextDelta: () => {} });
    expect(response.toolCalls[0]).toMatchObject({
      id: 'partial',
      name: 'write_file',
      argumentError: expect.stringContaining('invalid JSON'),
    });
  });

  it('returns a validation result to the model without executing an invalid call, even under auto approval', async () => {
    let turns = 0;
    const execute = vi.fn(async () => ({ ok: true, output: 'should not execute' }));
    const client = new OpenAICoordinatorClient({
      apiKey: 'test',
      model: 'test',
      baseUrl: 'https://example.test',
      fetchFn: async () =>
        Response.json({
          choices: [
            {
              message:
                turns++ === 0
                  ? {
                      tool_calls: [
                        { id: 'bad-call', function: { name: 'write_file', arguments: '{' } },
                      ],
                    }
                  : { content: 'Arguments need correction' },
            },
          ],
        }),
    });
    const coordinator = new CoordinatorAgent({
      modelClient: client,
      policyGate: new PolicyGate(process.cwd(), { autoApprove: true }),
      buildSystemPrompt: () => 'Test',
      tools: [
        {
          name: 'write_file',
          description: 'test',
          parameters: { type: 'object', properties: {} },
          risk: 'confirm',
          execute,
        },
      ],
    });
    expect((await coordinator.runUserTurn('Try writing', { repoRoot: process.cwd() })).kind).toBe(
      'message',
    );
    expect(execute).not.toHaveBeenCalled();
    expect(coordinator.getHistory().find((message) => message.role === 'tool')).toMatchObject({
      results: [{ toolCallId: 'bad-call', ok: false }],
    });
  });
});
