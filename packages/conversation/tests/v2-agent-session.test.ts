import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentRegistry } from '@taskforge/agents';
import { TaskForgeDatabase } from '@taskforge/persistence';
import { GitService } from '@taskforge/workspace';
import {
  AgentSession, AgenticShell, PolicyGate, SessionStore, createLocalWorkspaceTools, validatePlan,
  type AgentSessionEventEnvelope, type CoordinatorModelClient, type ModelTurnRequest,
  type ModelTurnResponse,
} from '../src/v2/index.js';

// eslint-disable-next-line no-control-regex
const plain = (value: string) => value.replace(/\u001b\[[0-9;]*m/g, '');
const answer = (text: string): ModelTurnResponse => ({ text, toolCalls: [], providerLabel: 'scripted' });
const write = (id: string, content: string) => ({ id, name: 'write_file', args: { path: 'result.txt', content } });

class Model implements CoordinatorModelClient {
  readonly id = 'scripted';
  readonly requests: ModelTurnRequest[] = [];
  constructor(private readonly respond: (request: ModelTurnRequest, turn: number) => Promise<ModelTurnResponse> | ModelTurnResponse) {}
  async describe() { return { provider: 'scripted', model: 'test', ready: true }; }
  async generateTurn(request: ModelTurnRequest) {
    this.requests.push(request);
    return this.respond(request, this.requests.length - 1);
  }
}

describe('modern agent session lifecycle', () => {
  let dir: string;
  const shells: AgenticShell[] = [];
  const databases: TaskForgeDatabase[] = [];
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-agent-session-')); });
  afterEach(() => {
    for (const shell of shells.splice(0)) shell.close();
    for (const database of databases.splice(0)) database.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function session(model: CoordinatorModelClient, extra: Partial<ConstructorParameters<typeof AgentSession>[0]> = {}) {
    return new AgentSession({ repoRoot: dir, modelClient: model,
      tools: createLocalWorkspaceTools(new GitService(dir)), buildSystemPrompt: () => 'Test agent', ...extra });
  }

  function shell(model: CoordinatorModelClient, extra: Partial<ConstructorParameters<typeof AgenticShell>[0]> = {}) {
    const database = new TaskForgeDatabase(':memory:');
    databases.push(database);
    const instance = new AgenticShell({ repoRoot: dir, modelClient: model,
      agentRegistry: new AgentRegistry(false), database, output: new PassThrough(), ...extra });
    shells.push(instance);
    return instance;
  }

  it('plans without editing, switches to code, persists tool evidence and emits approval/stream events', async () => {
    const model = new Model((request, turn) => {
      if (turn === 0) return { ...answer('Inspecting'), toolCalls: [
        { id: 'plan-1', name: 'update_plan', args: { goal: 'Create a result', steps: [{ id: 'implement', title: 'Create result.txt', status: 'in_progress' }] } },
        write('forbidden', 'must not appear'),
      ] };
      if (turn === 1) return { ...answer('Plan ready'), usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 } };
      if (turn === 2) return { ...answer('Creating the file'), toolCalls: [write('allowed', 'created\n')] };
      request.onTextDelta?.('Verified result');
      return answer('Verified result');
    });
    const events: AgentSessionEventEnvelope[] = [];
    const agent = session(model, { mode: 'plan', autoApprove: true, onEvent: (event) => events.push(event) });
    expect((await agent.send('Plan the change')).kind).toBe('message');
    expect(fs.existsSync(path.join(dir, 'result.txt'))).toBe(false);
    expect(agent.getSnapshot().plan.steps[0].status).toBe('in_progress');
    const denied = agent.coordinator.getHistory().find((message) => message.role === 'tool');
    expect(denied?.role === 'tool' && denied.results.find((result) => result.toolCallId === 'forbidden')?.ok).toBe(false);

    agent.setMode('code');
    agent.policyGate.setAutoApprove(false);
    expect((await agent.send('Implement it')).kind).toBe('awaiting_approval');
    expect(fs.existsSync(path.join(dir, 'result.txt'))).toBe(false);
    expect((await agent.approve('allow_session')).kind).toBe('message');
    expect(fs.readFileSync(path.join(dir, 'result.txt'), 'utf8')).toBe('created\n');
    expect(events.some((event) => event.event.type === 'approval')).toBe(true);
    expect(events.some((event) => event.event.type === 'text_delta' && event.event.delta === 'Verified result')).toBe(true);
    const saved = new SessionStore(dir).load(agent.getSnapshot().id)!;
    expect(saved.messages.some((message) => message.role === 'tool' && message.results.some((result) => result.toolCallId === 'allowed' && result.ok))).toBe(true);
    expect(saved.usage?.totalTokens).toBe(30);

    const resumed = session(new Model(() => ({ ...answer(''), toolCalls: [write('again', 'later')] })), { sessionId: saved.id });
    expect(resumed.getSnapshot().plan).toEqual(saved.plan);
    expect(resumed.coordinator.getSessionUsage().totalTokens).toBe(30);
    expect((await resumed.send('Make another change')).kind).toBe('awaiting_approval');
    expect(fs.readFileSync(path.join(dir, 'result.txt'), 'utf8')).toBe('created\n');
  });

  it('forks conversation and plan into a distinct session without inheriting usage or approval grants', async () => {
    const model = new Model((_request, turn) => turn === 0 ? { ...answer(''), toolCalls: [
      { id: 'p', name: 'update_plan', args: { steps: [{ id: 'one', title: 'Inspect', status: 'completed' }] } },
    ] } : { ...answer('Done'), usage: { totalTokens: 7 } });
    const agent = session(model, { autoApprove: true });
    await agent.send('Inspect this project');
    const parent = agent.getSnapshot();
    const fork = agent.fork('Alternative design');
    expect(fork.id).not.toBe(parent.id);
    expect(fork.parentSessionId).toBe(parent.id);
    expect(fork.plan).toEqual(parent.plan);
    expect(agent.coordinator.getSessionUsage().totalTokens).toBe(0);
    expect(agent.policyGate.isAutoApproveEnabled()).toBe(false);
    await agent.send('Explore an alternative');
    expect(new SessionStore(dir).load(parent.id)?.messages).toEqual(parent.messages);
    expect(agent.listSessions()).toHaveLength(2);
  });

  it('rejects stale concurrent writers before a model or tool can run, then permits explicit reload', async () => {
    const first = session(new Model(() => answer('first result')));
    const model = new Model(() => answer('second result'));
    const second = session(model, { sessionId: first.getSnapshot().id });
    await first.send('first task');
    await expect(second.send('stale task')).rejects.toThrow('changed in another terminal');
    expect(model.requests).toHaveLength(0);
    second.resume(first.getSnapshot().id);
    expect((await second.send('after reload')).kind).toBe('message');
    expect(second.getSnapshot().messages.some((message) => message.role === 'assistant' && message.text === 'first result')).toBe(true);
  });

  it('serializes turns and lets the embedded client cancel the active model request', async () => {
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const agent = session(new Model((request) => new Promise((_resolve, reject) => {
      request.abortSignal?.addEventListener('abort', () => reject(new Error('cancelled request')), { once: true });
      entered();
    })));
    const active = agent.send('Long operation');
    await started;
    await expect(agent.send('concurrent input')).rejects.toThrow('session is busy');
    expect(() => agent.setMode('plan')).toThrow('session is busy');
    agent.cancel();
    expect((await active).kind).toBe('error');
    expect(agent.isRunning()).toBe(false);
    expect(new SessionStore(dir).load(agent.getSnapshot().id)?.status).toBe('interrupted');
  });

  it('restores a pending approval as interrupted context and never replays the edit', async () => {
    const agent = session(new Model(() => ({ ...answer('Edit requested'), toolCalls: [write('unapproved', 'never replay')] })));
    await agent.send('Edit the file');
    const model = new Model(() => answer('Inspected the interrupted session'));
    const resumed = session(model, { sessionId: agent.getSnapshot().id });
    expect(resumed.getSnapshot().status).toBe('interrupted');
    expect(resumed.coordinator.getPendingApproval()).toBeUndefined();
    await resumed.send('What happened?');
    expect(fs.existsSync(path.join(dir, 'result.txt'))).toBe(false);
    expect(model.requests[0].messages.some((message) => message.role === 'tool' && message.results.some((result) => result.toolCallId === 'unapproved' && !result.ok && result.output.includes('unknown outcome')))).toBe(true);
  });

  it('connects the CLI plan/code/session commands and keeps new and cleared sessions free of old handoffs', async () => {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
    fs.mkdirSync(path.join(dir, '.taskforge'));
    fs.writeFileSync(path.join(dir, '.taskforge', 'handoff.md'), 'OLD_SESSION_ONLY_MARKER');
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'PROJECT_INSTRUCTION_MARKER: run the focused checks.');
    const model = new Model(() => answer('Ready'));
    const cli = shell(model, { freshSession: true, autoApprove: true });
    expect(plain(await cli.handleInput('/plan Inspect the repository'))).toContain('Ready');
    expect(cli.getAgentSession().getSnapshot().mode).toBe('plan');
    expect(plain(await cli.handleInput('!touch forbidden'))).toContain('disabled in plan mode');
    expect(fs.existsSync(path.join(dir, 'forbidden'))).toBe(false);
    expect(JSON.stringify(model.requests[0].messages)).toContain('PROJECT_INSTRUCTION_MARKER');
    expect(JSON.stringify(model.requests[0].messages)).not.toContain('OLD_SESSION_ONLY_MARKER');
    const originalId = cli.getAgentSession().getSnapshot().id;
    expect(plain(await cli.handleInput('/code'))).toContain('Code mode');
    expect(plain(await cli.handleInput('/new Different task'))).toContain('Different task');
    await cli.handleInput('New objective');
    const newest = model.requests.at(-1)!;
    expect(JSON.stringify(newest.messages)).not.toContain('Inspect the repository');
    expect(JSON.stringify(newest.messages)).not.toContain('OLD_SESSION_ONLY_MARKER');
    expect(plain(await cli.handleInput(`/resume ${originalId}`))).toContain('Resumed');
    expect(cli.getAgentSession().getSnapshot().id).toBe(originalId);
    expect(plain(await cli.handleInput('/sessions'))).toContain('Different task');
    expect(plain(await cli.handleInput('/fork Investigation'))).toContain('shared');
    await cli.handleInput('/clear');
    await cli.handleInput('Clean objective');
    expect(JSON.stringify(model.requests.at(-1)?.messages)).not.toContain('Inspect the repository');
    expect(JSON.stringify(model.requests.at(-1)?.messages)).not.toContain('OLD_SESSION_ONLY_MARKER');
  });

  it('preserves the work plan when history is compacted and injects it again on the next turn', async () => {
    const model = new Model((_request, turn) => turn === 0 ? { ...answer(''), toolCalls: [
      { id: 'plan', name: 'update_plan', args: { goal: 'Keep this objective', steps: [{ id: 'verify', title: 'Run checks', status: 'blocked' }], explanation: 'Waiting for a fixture' } },
    ] } : answer(`Reply ${turn}`));
    const agent = session(model);
    for (let index = 0; index < 8; index++) await agent.send(`Message ${index}`);
    const plan = agent.getSnapshot().plan;
    await agent.compact(2);
    expect(agent.getSnapshot().plan).toEqual(plan);
    await agent.send('Continue');
    expect(JSON.stringify(model.requests.at(-1)?.messages)).toContain('Keep this objective');
    expect(JSON.stringify(model.requests.at(-1)?.messages)).toContain('Waiting for a fixture');
  });

  it('rejects conflicting or oversized plan steps before updating state', () => {
    expect(validatePlan({ steps: [{ id: 'a', title: 'A', status: 'in_progress' }, { id: 'b', title: 'B', status: 'in_progress' }] })).toContain('Only one');
    expect(validatePlan({ steps: [{ id: 'a', title: 'A', status: 'pending' }, { id: 'a', title: 'B', status: 'completed' }] })).toContain('Duplicate');
    expect(validatePlan({ steps: [{ id: 'a', title: 'x'.repeat(301), status: 'pending' }] })).toContain('300');
    expect(validatePlan({ steps: [] })).toContain('between 1 and 32');
    expect(validatePlan({ steps: [{ id: '_inspect', title: 'Inspect', status: 'pending' }] })).toContain('starting with');
  });

  it('preserves a supplied plan-mode policy and rejects malformed plans without poisoning later turns', async () => {
    const gate = new PolicyGate(dir, { mode: 'plan', autoApprove: true });
    const model = new Model((_request, turn) => turn === 0 ? { ...answer(''), toolCalls: [
      { id: 'bad-plan', name: 'update_plan', args: { steps: [{ id: '_inspect', title: 'Inspect', status: 'pending' }] } },
      write('must-stay-blocked', 'forbidden'),
    ] } : answer('Ready for another message'));
    const agent = session(model, { policyGate: gate });
    expect(agent.getSnapshot().mode).toBe('plan');
    expect((await agent.send('Inspect')).kind).toBe('message');
    expect(agent.getSnapshot().plan.steps).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'result.txt'))).toBe(false);
    expect((await agent.send('Continue')).kind).toBe('message');
  });

  it('derives a valid title from a pasted ANSI log without changing the conversation text', async () => {
    const agent = session(new Model(() => answer('Log inspected')));
    const log = '\u001b[31mbuild failed\u001b[0m';
    expect((await agent.send(log)).kind).toBe('message');
    expect(agent.getSnapshot().title).toBe('build failed');
    expect(agent.getSnapshot().messages.some((message) => message.role === 'user' && message.text.startsWith(log))).toBe(true);
    expect((await agent.send('Try again')).kind).toBe('message');
  });

  it('claims execution across instances before invoking a model or tool for the same session', async () => {
    let entered!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const held = new Promise<void>((resolve) => { finish = resolve; });
    const model = new Model((_request, turn) => turn === 0
      ? { ...answer(''), toolCalls: [{ id: 'held', name: 'held_write', args: {} }] }
      : answer('Finished'));
    const agent = session(model, { autoApprove: true, tools: [{
      name: 'held_write', description: 'Controlled in-flight operation', risk: 'confirm',
      parameters: { type: 'object', properties: {} },
      async execute() {
        entered();
        await held;
        fs.writeFileSync(path.join(dir, 'result.txt'), 'one execution');
        return { ok: true, output: 'Written' };
      },
    }] });
    const secondModel = new Model(() => answer('Should wait'));
    const second = session(secondModel, { sessionId: agent.getSnapshot().id });
    const active = agent.send('Perform one change');
    await started;
    try {
      await expect(second.send('Race the first terminal')).rejects.toThrow(/execut|owner|running/i);
      expect(secondModel.requests).toHaveLength(0);
      expect(() => session(secondModel, { sessionId: agent.getSnapshot().id })).toThrow(/execut|owner|running/i);
    } finally { finish(); }
    expect((await active).kind).toBe('message');
    expect(fs.readFileSync(path.join(dir, 'result.txt'), 'utf8')).toBe('one execution');
    second.resume(agent.getSnapshot().id);
    expect((await second.send('Continue after completion')).kind).toBe('message');
  });
});
