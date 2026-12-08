import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitService } from '@taskforge/workspace';
import { CoordinatorAgent, type CoordinatorAgentOptions } from '../src/v2/coordinator-agent.js';
import { PolicyGate } from '../src/v2/policy-gate.js';
import { createLocalWorkspaceTools } from '../src/v2/tools-local.js';
import type {
  CoordinatorEvent, CoordinatorMessage, CoordinatorModelClient, CoordinatorSessionUsage,
  ModelTurnRequest, ModelTurnResponse, ToolCall, ToolDefinition, ToolResult,
} from '../src/v2/types.js';

const temporaryDirs: string[] = [];
afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function workspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-turn-contract-'));
  temporaryDirs.push(dir);
  return dir;
}

function call(name: string, args: Record<string, unknown> = {}, id = name): ToolCall {
  return { id, name, args };
}

function response(toolCalls: ToolCall[] = [], text = ''): ModelTurnResponse {
  return { text, toolCalls, providerLabel: 'test-model' };
}

function tool(name: string, risk: 'read' | 'confirm', execute: ToolDefinition['execute']): ToolDefinition {
  return { name, risk, execute, description: name, approvalCategory: 'file_write', parameters: { type: 'object', properties: {} } };
}

function setup(
  tools: ToolDefinition[],
  generate: (request: ModelTurnRequest, turn: number) => ModelTurnResponse | Promise<ModelTurnResponse>,
  overrides: Partial<CoordinatorAgentOptions> = {},
) {
  let modelTurns = 0;
  const client: CoordinatorModelClient = {
    id: 'test-model',
    async describe() { return { provider: 'test', model: 'test-model', ready: true }; },
    async generateTurn(request) { return generate(request, modelTurns++); },
  };
  const policy = overrides.policyGate ?? new PolicyGate('/tmp', { autoApprove: true });
  const agent = new CoordinatorAgent({ modelClient: client, tools, policyGate: policy, buildSystemPrompt: () => 'test', ...overrides });
  return { agent, policy, modelTurns: () => modelTurns };
}

function results(history: readonly CoordinatorMessage[]): ToolResult[] {
  return history.flatMap((message) => message.role === 'tool' ? message.results : []);
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

describe('Coordinator ordered execution and durable boundaries', () => {
  it('executes write then read in model order and reports each execution once', async () => {
    let value = 'before';
    let observed = '';
    const { agent } = setup([
      tool('write', 'confirm', async () => { value = 'after'; return { ok: true, output: 'written' }; }),
      tool('read', 'read', async () => { observed = value; return { ok: true, output: value }; }),
    ], (_request, turn) => turn === 0 ? response([call('write'), call('read')]) : response([], 'done'));
    const outcome = await agent.runUserTurn('change and inspect', { repoRoot: '/tmp' });
    expect(observed).toBe('after');
    expect(outcome).toMatchObject({ kind: 'message', toolCallsExecuted: 2 });
    expect(results(agent.getHistory()).map((result) => result.name)).toEqual(['write', 'read']);
  });

  it('bounds adjacent reads and keeps mutation and non-parallel tools as barriers', async () => {
    let active = 0;
    let peak = 0;
    const order: string[] = [];
    const read = tool('read', 'read', async (args) => {
      active++;
      peak = Math.max(peak, active);
      order.push(`read-${args.number}`);
      await Promise.resolve();
      active--;
      return { ok: true, output: 'read' };
    });
    const isolated = tool('update_plan', 'read', async () => {
      expect(active).toBe(0);
      order.push('plan');
      return { ok: true, output: 'plan' };
    });
    isolated.parallelSafe = false;
    const write = tool('write', 'confirm', async () => {
      expect(active).toBe(0);
      order.push('write');
      return { ok: true, output: 'write' };
    });
    const calls = [0, 1, 2, 3, 4].map((number) => call('read', { number }, `r${number}`));
    calls.push(call('write'), call('update_plan'), call('read', { number: 5 }, 'r5'));
    const { agent } = setup([read, write, isolated], (_request, turn) => turn === 0 ? response(calls) : response([], 'done'), { maxParallelReads: 2 });
    await agent.runUserTurn('work', { repoRoot: '/tmp' });
    expect(peak).toBe(2);
    expect(order).toEqual(['read-0', 'read-1', 'read-2', 'read-3', 'read-4', 'write', 'plan', 'read-5']);
  });

  it('does not let later reads or already-authorized writes overtake an approval', async () => {
    const order: string[] = [];
    const policy = new PolicyGate('/tmp');
    policy.allowCategoryForSession('shell');
    const secondWrite = tool('second_write', 'confirm', async () => { order.push('second'); return { ok: true, output: 'second' }; });
    secondWrite.approvalCategory = 'shell';
    const { agent } = setup([
      tool('write', 'confirm', async () => { order.push('first'); return { ok: true, output: 'first' }; }),
      tool('read', 'read', async () => { order.push('read'); return { ok: true, output: 'read' }; }),
      secondWrite,
    ], (_request, turn) => turn === 0 ? response([call('write'), call('read'), call('second_write')]) : response([], 'done'), { policyGate: policy });
    expect((await agent.runUserTurn('work', { repoRoot: '/tmp' })).kind).toBe('awaiting_approval');
    expect(order).toEqual([]);
    expect((await agent.resolveApproval('allow', { repoRoot: '/tmp' })).kind).toBe('message');
    expect(order).toEqual(['first', 'read', 'second']);
  });

  it('retains the model-turn budget across multiple approvals', async () => {
    const execute = vi.fn(async () => ({ ok: true, output: 'done' }));
    const { agent, modelTurns } = setup([tool('write', 'confirm', execute)], (_request, turn) => response([call('write', {}, `w${turn}`)]), {
      policyGate: new PolicyGate('/tmp'), maxToolTurns: 2,
    });
    expect((await agent.runUserTurn('work', { repoRoot: '/tmp' })).kind).toBe('awaiting_approval');
    expect((await agent.resolveApproval('allow', { repoRoot: '/tmp' })).kind).toBe('awaiting_approval');
    expect(await agent.resolveApproval('allow', { repoRoot: '/tmp' })).toMatchObject({ kind: 'error', message: expect.stringContaining('2 model turns') });
    expect(modelTurns()).toBe(2);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('does not double-count reads completed before approval', async () => {
    const { agent } = setup([
      tool('read', 'read', async () => ({ ok: true, output: 'read' })),
      tool('write', 'confirm', async () => ({ ok: true, output: 'write' })),
    ], (_request, turn) => turn === 0 ? response([call('read'), call('write')]) : response([], 'done'), { policyGate: new PolicyGate('/tmp') });
    await agent.runUserTurn('work', { repoRoot: '/tmp' });
    expect(await agent.resolveApproval('allow', { repoRoot: '/tmp' })).toMatchObject({ kind: 'message', toolCallsExecuted: 2 });
    expect(results(agent.getHistory())).toHaveLength(2);
  });

  it('cancels remaining mutations after a read aborts, closing all tool results', async () => {
    const abort = new AbortController();
    const execute = vi.fn(async () => ({ ok: true, output: 'write' }));
    const { agent, modelTurns } = setup([
      tool('read', 'read', async () => { abort.abort(); return { ok: true, output: 'read' }; }),
      tool('write', 'confirm', execute),
    ], () => response([call('read'), call('write')]));
    expect(await agent.runUserTurn('work', { repoRoot: '/tmp', abortSignal: abort.signal })).toMatchObject({ kind: 'error', message: 'Aborted by user.' });
    expect(execute).not.toHaveBeenCalled();
    expect(modelTurns()).toBe(1);
    expect(results(agent.getHistory()).map((result) => result.ok)).toEqual([true, false]);
  });

  it('checks cancellation after asynchronous prompt construction and before model requests', async () => {
    const abort = new AbortController();
    const { agent, modelTurns } = setup([], () => response([], 'never'), {
      buildSystemPrompt: async () => { abort.abort(); return 'prompt'; },
    });
    expect((await agent.runUserTurn('work', { repoRoot: '/tmp', abortSignal: abort.signal })).kind).toBe('error');
    expect(modelTurns()).toBe(0);
  });

  it('rechecks plan mode and abort status when resolving approval', async () => {
    const execute = vi.fn(async () => ({ ok: true, output: 'write' }));
    const { agent, policy } = setup([tool('write', 'confirm', execute)], (_request, turn) => turn === 0 ? response([call('write')]) : response([], 'planned'), { policyGate: new PolicyGate('/tmp') });
    await agent.runUserTurn('work', { repoRoot: '/tmp' });
    policy.setMode('plan');
    await agent.resolveApproval('allow_session', { repoRoot: '/tmp' });
    expect(execute).not.toHaveBeenCalled();
    expect(policy.isCategoryAllowedForSession('file_write')).toBe(false);
    expect(results(agent.getHistory())[0].output).toContain('Plan mode');
  });

  it('prevents writes if cancellation occurs inside an awaited proposal checkpoint', async () => {
    const entered = deferred();
    const release = deferred();
    const abort = new AbortController();
    const execute = vi.fn(async () => ({ ok: true, output: 'write' }));
    const { agent } = setup([tool('write', 'confirm', execute)], () => response([call('write')]), {
      onCheckpoint: async (history) => {
        if (history.at(-1)?.role === 'assistant') { entered.resolve(); await release.promise; }
      },
    });
    const running = agent.runUserTurn('work', { repoRoot: '/tmp', abortSignal: abort.signal });
    await entered.promise;
    expect(execute).not.toHaveBeenCalled();
    abort.abort();
    release.resolve();
    expect((await running).kind).toBe('error');
    expect(execute).not.toHaveBeenCalled();
  });

  it('does not execute an approval after cancellation and closes every proposed call', async () => {
    const abort = new AbortController();
    const execute = vi.fn(async () => ({ ok: true, output: 'write' }));
    const { agent, modelTurns } = setup([tool('write', 'confirm', execute)], () => response([call('write', {}, 'w1'), call('write', {}, 'w2')]), { policyGate: new PolicyGate('/tmp') });
    const first = await agent.runUserTurn('work', { repoRoot: '/tmp' });
    expect(first.kind).toBe('awaiting_approval');
    if (first.kind === 'awaiting_approval') expect(first.request.items).toHaveLength(2);
    abort.abort();
    expect((await agent.resolveApproval('allow_session', { repoRoot: '/tmp', abortSignal: abort.signal })).kind).toBe('error');
    expect(execute).not.toHaveBeenCalled();
    expect(modelTurns()).toBe(1);
    expect(results(agent.getHistory()).map((result) => result.toolCallId)).toEqual(['w1', 'w2']);
  });

  it('closes the entire blocked batch when the user denies it', async () => {
    const execute = vi.fn(async () => ({ ok: true, output: 'write' }));
    const { agent } = setup([
      tool('write', 'confirm', execute), tool('read', 'read', execute),
    ], (_request, turn) => turn === 0 ? response([call('write'), call('read')]) : response([], 'declined'), { policyGate: new PolicyGate('/tmp') });
    await agent.runUserTurn('work', { repoRoot: '/tmp' });
    expect((await agent.resolveApproval('deny', { repoRoot: '/tmp' })).kind).toBe('message');
    expect(execute).not.toHaveBeenCalled();
    expect(results(agent.getHistory()).map((result) => result.ok)).toEqual([false, false]);
  });

  it.each(['user', 'proposal', 'result'] as const)('fails closed when the %s checkpoint fails', async (failure) => {
    const executed: string[] = [];
    const { agent, modelTurns } = setup([
      tool('write', 'confirm', async (args) => { executed.push(String(args.step)); return { ok: true, output: 'written' }; }),
    ], () => response([call('write', { step: 1 }, 'w1'), call('write', { step: 2 }, 'w2')]), {
      onCheckpoint: (history) => {
        const last = history.at(-1);
        if ((failure === 'user' && last?.role === 'user') ||
          (failure === 'proposal' && last?.role === 'assistant') ||
          (failure === 'result' && last?.role === 'tool')) throw new Error('disk unavailable');
      },
    });
    expect(await agent.runUserTurn('work', { repoRoot: '/tmp' })).toMatchObject({ kind: 'error', message: expect.stringContaining('checkpoint failed') });
    expect(modelTurns()).toBe(failure === 'user' ? 0 : 1);
    expect(executed).toEqual(failure === 'result' ? ['1'] : []);
    if (failure !== 'user') expect(results(agent.getHistory())).toHaveLength(2);
  });

  it('awaits each result checkpoint before the next mutation', async () => {
    const sequence: string[] = [];
    const { agent } = setup([
      tool('write', 'confirm', async (args) => { sequence.push(`write:${args.step}`); return { ok: true, output: 'written' }; }),
    ], (_request, turn) => turn === 0 ? response([call('write', { step: 1 }, 'w1'), call('write', { step: 2 }, 'w2')]) : response([], 'done'), {
      onCheckpoint: async (history) => { await Promise.resolve(); sequence.push(`saved:${results(history).length}`); },
    });
    await agent.runUserTurn('work', { repoRoot: '/tmp' });
    expect(sequence.indexOf('saved:1')).toBeGreaterThan(sequence.indexOf('write:1'));
    expect(sequence.indexOf('write:2')).toBeGreaterThan(sequence.indexOf('saved:1'));
  });

  it('isolates observer exceptions and payload mutation, and emits streaming/usage/tool events', async () => {
    const events: CoordinatorEvent['type'][] = [];
    let observed = '';
    const { agent } = setup([
      tool('write', 'confirm', async (args) => { observed = String(args.value); return { ok: true, output: 'written' }; }),
    ], (request, turn) => {
      request.onTextDelta?.('hello');
      return { ...response(turn === 0 ? [call('write', { value: 'original' })] : [], 'done'), usage: { totalTokens: 3 } };
    }, {
      onEvent: (event) => {
        events.push(event.type);
        if (event.type === 'tool_start') event.call.args.value = 'tampered';
        throw new Error('broken renderer');
      },
    });
    expect((await agent.runUserTurn('work', { repoRoot: '/tmp', onTextDelta: () => { throw new Error('broken stream'); } })).kind).toBe('message');
    expect(observed).toBe('original');
    expect(events).toEqual(['text_delta', 'usage', 'tool_start', 'tool_end', 'text_delta', 'usage']);
    expect(agent.getSessionUsage().totalTokens).toBe(6);
  });

  it('honors cancellation requested by a tool-start observer before executing', async () => {
    const abort = new AbortController();
    const execute = vi.fn(async () => ({ ok: true, output: 'write' }));
    const { agent } = setup([tool('write', 'confirm', execute)], () => response([call('write')]), {
      onEvent: (event) => { if (event.type === 'tool_start') abort.abort(); },
    });
    expect((await agent.runUserTurn('work', { repoRoot: '/tmp', abortSignal: abort.signal })).kind).toBe('error');
    expect(execute).not.toHaveBeenCalled();
  });

  it('stops on reported token budget before executing newly proposed tools', async () => {
    const execute = vi.fn(async () => ({ ok: true, output: 'write' }));
    const { agent, modelTurns } = setup([tool('write', 'confirm', execute)], () => ({ ...response([call('write')]), usage: { inputTokens: 7, outputTokens: 4 } }), { maxTurnTokens: 10 });
    expect(await agent.runUserTurn('work', { repoRoot: '/tmp' })).toMatchObject({ kind: 'error', message: expect.stringContaining('token budget') });
    expect(execute).not.toHaveBeenCalled();
    expect(modelTurns()).toBe(1);
    expect(agent.getSessionUsage().totalTokens).toBe(11);
    expect(results(agent.getHistory())).toHaveLength(1);
  });

  it('restores usage independently from conversation history', () => {
    const { agent } = setup([], () => response([], 'done'));
    const usage: CoordinatorSessionUsage = {
      modelTurns: 2, turnsSinceCompact: 1, inputTokens: 10, outputTokens: 5,
      totalTokens: 15, cachedInputTokens: 4, lastInputTokens: 6, peakInputTokens: 8, lastProviderLabel: 'saved-provider',
    };
    agent.restoreHistory([{ role: 'user', text: 'prior' }]);
    agent.restoreUsage(usage);
    expect(agent.getSessionUsage()).toEqual(usage);
    usage.totalTokens = 999;
    expect(agent.getSessionUsage().totalTokens).toBe(15);
  });

  it('rejects concurrent user turns without interleaving history', async () => {
    const entered = deferred();
    const release = deferred<ModelTurnResponse>();
    const { agent } = setup([], async () => { entered.resolve(); return release.promise; });
    const running = agent.runUserTurn('first', { repoRoot: '/tmp' });
    await entered.promise;
    expect(await agent.runUserTurn('second', { repoRoot: '/tmp' })).toMatchObject({ kind: 'error', message: expect.stringContaining('already running') });
    release.resolve(response([], 'done'));
    await running;
    expect(agent.getHistory().filter((message) => message.role === 'user')).toEqual([{ role: 'user', text: 'first' }]);
  });
});

describe('Write arguments are validated even when executed directly', () => {
  it('never asks approval or truncates a file when the model omits its content', async () => {
    const dir = workspace();
    const file = path.join(dir, 'keep.txt');
    fs.writeFileSync(file, 'user content');
    const policy = new PolicyGate(dir);
    const evaluate = vi.spyOn(policy, 'evaluate');
    const { agent } = setup(createLocalWorkspaceTools(new GitService(dir)), (_request, turn) => turn === 0
      ? response([call('write_file', { path: 'keep.txt' })])
      : response([], 'need explicit content'), { policyGate: policy });
    expect((await agent.runUserTurn('edit', { repoRoot: dir })).kind).toBe('message');
    expect(evaluate).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe('user content');
    expect(results(agent.getHistory())[0].output).toContain('explicit "content"');
  });

  it('does not mutate a real workspace in plan mode even with auto approval', async () => {
    const dir = workspace();
    const policy = new PolicyGate(dir, { mode: 'plan', autoApprove: true });
    const { agent } = setup(createLocalWorkspaceTools(new GitService(dir)), (_request, turn) => turn === 0
      ? response([call('write_file', { path: 'new.txt', content: 'mutation' })])
      : response([], 'plan only'), { policyGate: policy });
    expect((await agent.runUserTurn('plan', { repoRoot: dir })).kind).toBe('message');
    expect(fs.existsSync(path.join(dir, 'new.txt'))).toBe(false);
    expect(results(agent.getHistory())[0].output).toContain('Plan mode');
  });

  it.each([
    { path: 'keep.txt' },
    { path: 'keep.txt', content: 123 },
    { path: 'keep.txt', mode: 'unknown', content: 'erase' },
    { path: 'keep.txt', mode: 'replace', target: 'keep' },
    { path: 'keep.txt', mode: 'replace', target: '', replacement: '' },
  ])('rejects incomplete or invalid destructive arguments: %j', async (args) => {
    const dir = workspace();
    fs.writeFileSync(path.join(dir, 'keep.txt'), 'keep this data');
    const write = createLocalWorkspaceTools(new GitService(dir)).find((candidate) => candidate.name === 'write_file')!;
    expect((await write.execute(args, { repoRoot: dir })).ok).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'keep.txt'), 'utf8')).toBe('keep this data');
  });

  it('requires a unique target and treats replacement strings literally', async () => {
    const dir = workspace();
    const file = path.join(dir, 'keep.txt');
    const write = createLocalWorkspaceTools(new GitService(dir)).find((candidate) => candidate.name === 'write_file')!;
    fs.writeFileSync(file, 'same same');
    expect((await write.execute({ path: 'keep.txt', mode: 'replace', target: 'same', replacement: 'new' }, { repoRoot: dir })).ok).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe('same same');
    fs.writeFileSync(file, 'target');
    expect((await write.execute({ path: 'keep.txt', mode: 'replace', target: 'target', replacement: '$&' }, { repoRoot: dir })).ok).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe('$&');
  });

  it('does not create or alter files when called with an already-aborted signal', async () => {
    const dir = workspace();
    const write = createLocalWorkspaceTools(new GitService(dir)).find((candidate) => candidate.name === 'write_file')!;
    const abort = new AbortController();
    abort.abort();
    expect((await write.execute({ path: 'new/file.txt', content: 'write' }, { repoRoot: dir, abortSignal: abort.signal })).ok).toBe(false);
    expect(fs.existsSync(path.join(dir, 'new'))).toBe(false);
  });
});
