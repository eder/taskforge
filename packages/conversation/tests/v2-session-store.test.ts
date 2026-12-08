import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SESSION_MAX_BYTES,
  SessionConflictError,
  SessionStore,
  SessionValidationError,
} from '../src/v2/session-store.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, renameSync: vi.fn(actual.renameSync) };
});

let root: string;
let store: SessionStore;
const file = (id: string) => path.join(root, '.taskforge', 'sessions', `${id}.json`);

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tf-v2-sessions-')));
  store = new SessionStore(root);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('named coordinator sessions', () => {
  it('persists independent named sessions with full tool evidence, usage and a plan', () => {
    const a = store.create({ title: 'Authentication', mode: 'plan' });
    const b = store.create({ title: 'Documentation' });
    a.messages = [
      { role: 'user', text: 'Inspect authentication' },
      { role: 'assistant', text: 'Inspecting', toolCalls: [{ id: 'inspect-1', name: 'git_inspect', args: { action: 'status' }, providerMeta: { thoughtSignature: 'opaque' } }] },
      { role: 'tool', results: [{ toolCallId: 'inspect-1', name: 'git_inspect', ok: true, output: 'clean', data: { runId: 'run-123' } }] },
      { role: 'assistant', text: 'Ready to plan.' },
    ];
    a.plan = { goal: 'Improve authentication', explanation: 'Inspect before editing', steps: [{ id: 'inspect', title: 'Inspect authentication', status: 'completed' }] };
    a.linkedRunIds = ['run-123'];
    a.usage = { modelTurns: 2, turnsSinceCompact: 2, inputTokens: 100, cachedInputTokens: 40, outputTokens: 20, totalTokens: 120, lastInputTokens: 60, peakInputTokens: 60, lastProviderLabel: 'Test' };
    const saved = store.save(a);
    const loaded = new SessionStore(root).load(a.id)!;
    expect(loaded).toEqual(saved);
    expect(loaded.revision).toBe(2);
    expect(loaded.messages).toEqual(a.messages);
    expect(store.load(b.id)?.messages).toEqual([]);
    expect(store.list()).toHaveLength(2);
    expect(fs.statSync(file(a.id)).mode & 0o777).toBe(0o600);
    loaded.plan.steps[0].title = 'Only local mutation';
    expect(store.load(a.id)?.plan.steps[0].title).toBe('Inspect authentication');
  });

  it('rejects a stale revision from another terminal without overwriting its successful save', () => {
    const a = store.create();
    const other = new SessionStore(root);
    const stale = other.load(a.id)!;
    const winner = store.save({ ...a, title: 'First writer' });
    expect(() => other.save({ ...stale, title: 'Stale writer' })).toThrow(SessionConflictError);
    expect(other.load(a.id)).toEqual(winner);
  });

  it('honors a writer lock held by another process and permits saving after it releases', async () => {
    const a = store.create();
    const lock = path.join(root, '.taskforge', 'sessions', '.write.lock');
    const child = spawn(process.execPath, ['-e', `
      const fs = require('node:fs');
      const lock = process.argv[1];
      const owner = lock + '.child';
      fs.writeFileSync(owner, JSON.stringify({token:'child',pid:process.pid}), {flag:'wx'});
      fs.linkSync(owner, lock);
      fs.unlinkSync(owner);
      process.stdout.write('ready');
      process.stdin.once('data', () => { fs.unlinkSync(lock); process.exit(0); });
    `, lock], { stdio: ['pipe', 'pipe', 'pipe'] });
    try {
      await once(child.stdout!, 'data');
      expect(() => store.save(a)).toThrow(/locked by another writer/);
      expect(store.load(a.id)?.revision).toBe(1);
      const exited = once(child, 'exit');
      child.stdin!.write('release');
      await exited;
      expect(store.save(a).revision).toBe(2);
    } finally { if (child.exitCode === null) child.kill(); }
  });

  it('owns an entire execution across checkpoints and never grants ownership by copying a snapshot', () => {
    const a = store.create();
    const other = new SessionStore(root);
    const leased = store.claimExecution(a, 'runtime-a');
    expect(leased.status).toBe('running');
    expect(leased.execution).toMatchObject({ ownerId: 'runtime-a', pid: process.pid });
    expect(other.list()[0].status).toBe('running');
    expect(() => other.load(a.id)).toThrow(/running in another runtime/);
    expect(() => other.claimExecution(leased, 'runtime-b')).toThrow(SessionConflictError);
    expect(() => other.save({ ...leased, title: 'Copied owner metadata' })).toThrow(SessionConflictError);
    expect(() => other.save(leased, 'runtime-b')).toThrow(SessionConflictError);
    const checkpoint = store.save({ ...leased, messages: [{ role: 'user', text: 'Work in progress' }] }, 'runtime-a');
    expect(() => other.releaseExecution(checkpoint, 'runtime-b')).toThrow(SessionConflictError);
    const released = store.releaseExecution(checkpoint, 'runtime-a');
    expect(released.status).toBe('idle');
    expect(released.execution).toBeUndefined();
    expect(other.load(a.id)?.messages).toEqual(checkpoint.messages);
    expect(other.claimExecution(released, 'runtime-b').execution?.ownerId).toBe('runtime-b');
  });

  it('recovers an exited owner as an unknown outcome and permits a new claim without replay', () => {
    const a = store.create();
    const dead = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
    expect(dead.status).toBe(0);
    const abandoned = {
      ...a, status: 'running', execution: { ownerId: 'crashed-runtime', pid: dead.pid, host: os.hostname() },
      messages: [{ role: 'assistant', text: '', toolCalls: [{ id: 'maybe-written', name: 'write_file', args: { path: 'a.txt', content: 'uncertain' } }] }],
    };
    fs.writeFileSync(file(a.id), JSON.stringify(abandoned));
    const recovered = store.load(a.id)!;
    expect(recovered.status).toBe('interrupted');
    expect(recovered.execution).toBeUndefined();
    expect(recovered.messages[1]).toMatchObject({ role: 'tool', results: [{ toolCallId: 'maybe-written', ok: false, output: expect.stringContaining('unknown outcome') }] });
    const claimed = store.claimExecution(recovered, 'replacement-runtime');
    expect(claimed.execution).toMatchObject({ ownerId: 'replacement-runtime', pid: process.pid });
    expect(claimed.messages).toEqual(recovered.messages);
    expect(fs.existsSync(path.join(root, 'a.txt'))).toBe(false);
    expect(store.releaseExecution({ ...claimed, status: 'interrupted' }, 'replacement-runtime').status).toBe('interrupted');
  });

  it('does not take over a remote host owner or let save introduce an execution lease', () => {
    const a = store.create();
    expect(() => store.save({ ...a, execution: { ownerId: 'injected', pid: process.pid, host: os.hostname() } })).toThrow(/only be changed/);
    fs.writeFileSync(file(a.id), JSON.stringify({ ...a, execution: { ownerId: 'remote', pid: 123, host: 'another-host.invalid' } }));
    expect(() => store.load(a.id)).toThrow(SessionConflictError);
    expect(() => store.claimExecution(a, 'local')).toThrow(SessionConflictError);
    expect(store.list()[0].status).toBe('running');
  });

  it('keeps the previous complete snapshot when atomic replacement fails', () => {
    const a = store.create({ title: 'Before' });
    const prior = fs.readFileSync(file(a.id), 'utf8');
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to) === file(a.id)) throw new Error('simulated disk failure');
      return rename(from, to);
    });
    expect(() => store.save({ ...a, title: 'After' })).toThrow('simulated disk failure');
    expect(fs.readFileSync(file(a.id), 'utf8')).toBe(prior);
    expect(fs.readdirSync(path.dirname(file(a.id))).some((name) => name.startsWith('.tmp-') || name === '.write.lock')).toBe(false);
  });

  it('reconciles only missing results on load and never changes the raw pending checkpoint on save', () => {
    const a = store.create();
    a.status = 'running';
    a.messages = [
      { role: 'user', text: 'Inspect and edit' },
      { role: 'assistant', text: '', toolCalls: [
        { id: 'done', name: 'read_file', args: { path: 'a.txt' } },
        { id: 'unknown', name: 'write_file', args: { path: 'a.txt', content: 'change' } },
      ] },
      { role: 'tool', results: [{ toolCallId: 'done', name: 'read_file', ok: true, output: 'original' }] },
    ];
    const saved = store.save(a);
    expect(saved.messages).toEqual(a.messages);
    expect(JSON.parse(fs.readFileSync(file(a.id), 'utf8')).messages).toHaveLength(3);
    const loaded = store.load(a.id)!;
    expect(loaded.status).toBe('interrupted');
    expect(loaded.messages.slice(0, 3)).toEqual(a.messages);
    expect(loaded.messages[3]).toMatchObject({ role: 'tool', results: [{ toolCallId: 'unknown', ok: false, output: expect.stringContaining('unknown outcome') }] });
    const repaired = store.save(loaded);
    expect(store.load(a.id)?.messages).toEqual(repaired.messages);
    expect(store.load(a.id)?.messages).toHaveLength(4);
    expect(fs.existsSync(path.join(root, 'a.txt'))).toBe(false);
  });

  it('preserves malformed provider argument evidence and repairs interruption before a new user message', () => {
    const a = store.create();
    a.messages = [
      { role: 'assistant', text: '', toolCalls: [{ id: 'bad', name: 'write_file', args: {}, argumentError: 'Invalid JSON' }] },
      { role: 'user', text: 'Inspect what happened first' },
    ];
    store.save(a);
    expect(store.load(a.id)?.messages).toMatchObject([
      { role: 'assistant', toolCalls: [{ argumentError: 'Invalid JSON' }] },
      { role: 'tool', results: [{ toolCallId: 'bad', ok: false }] },
      { role: 'user', text: 'Inspect what happened first' },
    ]);
  });

  it('forks context and plan without copying execution state or modifying the original', () => {
    const a = store.create({ title: 'Original', mode: 'plan' });
    a.messages = [{ role: 'user', text: 'Design the feature' }];
    a.plan.steps = [{ id: 'design', title: 'Design', status: 'in_progress' }];
    a.linkedRunIds = ['run-1'];
    a.status = 'running';
    const source = store.save(a);
    const fork = store.fork(a.id, { title: 'Alternative' });
    expect(fork).toMatchObject({ parentSessionId: a.id, title: 'Alternative', mode: 'plan', revision: 1, status: 'idle', linkedRunIds: ['run-1'] });
    expect(fork.id).not.toBe(a.id);
    fork.plan.steps[0].status = 'completed';
    fork.messages.push({ role: 'assistant', text: 'New alternative' });
    store.save(fork);
    expect(JSON.parse(fs.readFileSync(file(a.id), 'utf8'))).toEqual(source);
  });

  it('imports legacy history once without deleting the original file', () => {
    const legacy = path.join(root, '.taskforge', 'v2-session.json');
    fs.mkdirSync(path.dirname(legacy));
    const original = JSON.stringify({ updatedAt: new Date().toISOString(), messages: [{ role: 'user', text: 'Continue the previous work' }] });
    fs.writeFileSync(legacy, original);
    const imported = store.latest()!;
    expect(imported.title).toBe('Imported session');
    expect(imported.messages).toEqual([{ role: 'user', text: 'Continue the previous work' }]);
    expect(new SessionStore(root).latest()?.id).toBe(imported.id);
    expect(store.importLegacy()).toBeUndefined();
    expect(store.list()).toHaveLength(1);
    expect(fs.readFileSync(legacy, 'utf8')).toBe(original);
  });

  it('skips unrelated corrupt records with warnings but makes explicit load failures visible', () => {
    const good = store.create({ title: 'Valid' });
    const broken = store.create({ title: 'Broken' });
    fs.writeFileSync(file(broken.id), '{broken');
    expect(() => store.load(broken.id)).toThrow(SessionValidationError);
    expect(store.latest()?.id).toBe(good.id);
    expect(store.getLoadWarnings().join('\n')).toContain(broken.id);
    expect(store.list().map((s) => s.id)).toEqual([good.id]);
  });

  it('rejects traversal, workspace mismatch, unsupported fields, oversized and malformed records', () => {
    const a = store.create();
    expect(() => store.load('../../outside')).toThrow(SessionValidationError);
    expect(() => store.save({ ...a, repoRoot: path.dirname(root) })).toThrow(/different workspace/);
    expect(() => store.save({ ...a, approvals: ['file_write'] } as typeof a)).toThrow(/unsupported fields/);
    fs.writeFileSync(file(a.id), ' '.repeat(SESSION_MAX_BYTES + 1));
    expect(() => store.load(a.id)).toThrow(/oversized/);
    const bad = { ...a, messages: [{ role: 'system', text: 'Unexpected authority' }] };
    fs.writeFileSync(file(a.id), JSON.stringify(bad));
    expect(() => store.load(a.id)).toThrow(/message role/);
    fs.writeFileSync(file(a.id), JSON.stringify({ ...a, usage: { inputTokens: -1 } }));
    expect(() => store.load(a.id)).toThrow(/usage/);
  });

  it('rejects deep metadata, duplicate step IDs and unmatched tool results', () => {
    const a = store.create();
    let deep: unknown = 'leaf';
    for (let i = 0; i < 30; i++) deep = { nested: deep };
    expect(() => store.save({ ...a, messages: [{ role: 'assistant', text: '', toolCalls: [{ id: 'call', name: 'read', args: { deep } }] }] })).toThrow(/complex/);
    expect(() => store.save({ ...a, plan: { steps: [{ id: 'same', title: 'One', status: 'pending' }, { id: 'same', title: 'Two', status: 'pending' }] } })).toThrow(/unique/);
    expect(() => store.save({ ...a, messages: [{ role: 'tool', results: [{ toolCallId: 'missing', name: 'write_file', ok: true, output: '' }] }] })).toThrow(/matching assistant/);
  });

  it('does not read session symlinks or write through an outward sessions directory', () => {
    const a = store.create();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-session-outside-'));
    try {
      fs.writeFileSync(path.join(outside, 'target.json'), JSON.stringify(a));
      fs.unlinkSync(file(a.id));
      fs.symlinkSync(path.join(outside, 'target.json'), file(a.id));
      expect(() => store.load(a.id)).toThrow();
      fs.rmSync(path.join(root, '.taskforge', 'sessions'), { recursive: true });
      fs.symlinkSync(outside, path.join(root, '.taskforge', 'sessions'), 'dir');
      expect(() => store.create()).toThrow(/boundary/);
      expect(fs.readdirSync(outside)).toEqual(['target.json']);
    } finally { fs.rmSync(outside, { recursive: true, force: true }); }
  });
});
