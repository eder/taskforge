import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { resolveSafeWorkspacePath } from '@taskforge/shared';
import type { CoordinatorMessage, CoordinatorSessionUsage, ToolResult } from './types.js';

export interface AgentPlanStep {
  id: string;
  title: string;
  status: 'pending' | 'in_progress' | 'completed' | 'blocked';
}

export interface AgentSessionSnapshot {
  version: 1;
  id: string;
  title: string;
  repoRoot: string;
  parentSessionId?: string;
  createdAt: string;
  updatedAt: string;
  revision: number;
  mode: 'plan' | 'code';
  status: 'idle' | 'running' | 'interrupted';
  messages: CoordinatorMessage[];
  usage?: CoordinatorSessionUsage;
  plan: { goal?: string; steps: AgentPlanStep[]; explanation?: string };
  linkedRunIds?: string[];
  execution?: { ownerId: string; pid: number; host: string };
}

export type AgentSessionSummary = Pick<AgentSessionSnapshot,
  'id' | 'title' | 'parentSessionId' | 'createdAt' | 'updatedAt' | 'revision' | 'mode' | 'status'
> & { messageCount: number };

export class SessionValidationError extends Error {
  override name = 'SessionValidationError';
}

export class SessionConflictError extends Error {
  override name = 'SessionConflictError';
}

export const SESSION_MAX_BYTES = 4 * 1024 * 1024;
const MAX_MESSAGES = 1_000;
const SESSION_ID = /^ses-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INTERRUPTED_TOOL = 'Interrupted session: this tool has an unknown outcome. Inspect the workspace and saved run state before deciding whether to retry; no action was replayed.';

function fail(message: string): never {
  throw new SessionValidationError(message);
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label} must be an object.`);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) fail(`${label} must contain JSON data.`);
  return value as Record<string, unknown>;
}

function keys(value: Record<string, unknown>, allowed: string[], label: string): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) fail(`${label} contains unsupported fields.`);
}

function text(value: unknown, label: string, max = 1_000_000, nonempty = false): asserts value is string {
  if (typeof value !== 'string' || value.length > max || (nonempty && !value.trim())) fail(`${label} must be ${nonempty ? 'nonempty ' : ''}text of at most ${max} characters.`);
}

function array(value: unknown, label: string, max: number): asserts value is unknown[] {
  if (!Array.isArray(value) || value.length > max) fail(`${label} must be an array of at most ${max} items.`);
}

function id(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !SESSION_ID.test(value)) fail('Invalid session ID. Use an ID returned by /sessions.');
}

function timestamp(value: unknown, label: string): void {
  text(value, label, 40, true);
  if (!Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) fail(`${label} must be an ISO timestamp.`);
}

function executionOwnerId(value: unknown): asserts value is string {
  text(value, 'execution owner', 128, true);
  if (!/^[a-zA-Z0-9._:-]+$/.test(value)) fail('Invalid execution owner ID.');
}

function executionIsLive(execution: NonNullable<AgentSessionSnapshot['execution']>): boolean {
  if (execution.host !== os.hostname()) return true;
  try { process.kill(execution.pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

/** Bound both parsed input and objects supplied by a caller before serializing. */
function checkJson(value: unknown, depth = 0, budget = { nodes: 0, bytes: 0 }): void {
  if (++budget.nodes > 50_000 || depth > 24) fail('Session JSON is too complex.');
  if (typeof value === 'string') {
    budget.bytes += Buffer.byteLength(value, 'utf8');
    if (budget.bytes > SESSION_MAX_BYTES) fail('Session exceeds the 4 MiB storage limit.');
    return;
  }
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (Array.isArray(value)) {
    for (const item of value) checkJson(item, depth + 1, budget);
    return;
  }
  const object = record(value, 'Session JSON');
  for (const [key, item] of Object.entries(object)) {
    checkJson(key, depth + 1, budget);
    if (key === '__proto__' || key === 'prototype' || key === 'constructor') fail('Session JSON contains an unsafe object key.');
    if (item !== undefined) checkJson(item, depth + 1, budget);
  }
}

function validateMessages(value: unknown): asserts value is CoordinatorMessage[] {
  array(value, 'messages', MAX_MESSAGES);
  for (const message of value) {
    const msg = record(message, 'message');
    if (msg.role === 'user') {
      keys(msg, ['role', 'text'], 'user message');
      text(msg.text, 'message.text');
    } else if (msg.role === 'assistant') {
      keys(msg, ['role', 'text', 'toolCalls'], 'assistant message');
      text(msg.text, 'message.text');
      if (msg.toolCalls !== undefined) {
        array(msg.toolCalls, 'toolCalls', 64);
        for (const raw of msg.toolCalls) {
          const call = record(raw, 'tool call');
          keys(call, ['id', 'name', 'args', 'providerMeta', 'argumentError'], 'tool call');
          text(call.id, 'tool call ID', 200, true);
          text(call.name, 'tool name', 128, true);
          record(call.args, 'tool arguments');
          if (call.providerMeta !== undefined) record(call.providerMeta, 'provider metadata');
          if (call.argumentError !== undefined) text(call.argumentError, 'tool argument error', 8_000);
        }
      }
    } else if (msg.role === 'tool') {
      keys(msg, ['role', 'results'], 'tool message');
      array(msg.results, 'tool results', 64);
      for (const raw of msg.results) {
        const result = record(raw, 'tool result');
        keys(result, ['toolCallId', 'name', 'ok', 'output', 'data'], 'tool result');
        text(result.toolCallId, 'tool result ID', 200, true);
        text(result.name, 'tool name', 128, true);
        text(result.output, 'tool output');
        if (typeof result.ok !== 'boolean') fail('Tool result ok must be boolean.');
        if (result.data !== undefined) record(result.data, 'tool result data');
      }
    } else fail('Unsupported session message role.');
  }
}

/** Repair uncertain in-flight calls as evidence, never as replayable operations. */
function reconcileMessages(messages: CoordinatorMessage[]): { messages: CoordinatorMessage[]; interrupted: boolean } {
  const output: CoordinatorMessage[] = [];
  const pending = new Map<string, string>();
  let interrupted = false;
  const flush = () => {
    if (!pending.size) return;
    const results: ToolResult[] = [...pending].map(([toolCallId, name]) => ({ toolCallId, name, ok: false, output: INTERRUPTED_TOOL }));
    output.push({ role: 'tool', results });
    pending.clear();
    interrupted = true;
  };
  for (const message of messages) {
    if (message.role !== 'tool') flush();
    if (message.role === 'assistant') {
      for (const call of message.toolCalls ?? []) {
        if (pending.has(call.id)) fail('Duplicate tool call ID in a model turn.');
        pending.set(call.id, call.name);
      }
    } else if (message.role === 'tool') {
      for (const result of message.results) {
        if (pending.get(result.toolCallId) !== result.name) fail('Tool result has no matching assistant tool call.');
        pending.delete(result.toolCallId);
      }
    }
    output.push(message);
  }
  flush();
  if (output.length > MAX_MESSAGES || Buffer.byteLength(JSON.stringify(output), 'utf8') > SESSION_MAX_BYTES) {
    fail('Recovered session exceeds the history storage limit.');
  }
  return { messages: output, interrupted };
}

function validateSnapshot(raw: unknown, repoRoot: string, expectedId?: string): AgentSessionSnapshot {
  checkJson(raw);
  const s = record(raw, 'session');
  keys(s, ['version', 'id', 'title', 'repoRoot', 'parentSessionId', 'createdAt', 'updatedAt', 'revision', 'mode', 'status', 'messages', 'usage', 'plan', 'linkedRunIds', 'execution'], 'session');
  if (s.version !== 1) fail('Unsupported session format version.');
  id(s.id);
  if (expectedId && s.id !== expectedId) fail('Session ID does not match its filename.');
  if (s.repoRoot !== repoRoot) fail('Session belongs to a different workspace.');
  text(s.title, 'session title', 200, true);
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(s.title)) fail('Session title cannot contain control characters.');
  if (s.parentSessionId !== undefined) id(s.parentSessionId);
  timestamp(s.createdAt, 'createdAt');
  timestamp(s.updatedAt, 'updatedAt');
  if (!Number.isSafeInteger(s.revision) || Number(s.revision) < 1) fail('Session revision must be a positive integer.');
  if (s.mode !== 'plan' && s.mode !== 'code') fail('Session mode must be plan or code.');
  if (!['idle', 'running', 'interrupted'].includes(String(s.status))) fail('Invalid session status.');
  validateMessages(s.messages);
  // Validate call/result relationships without modifying the stored snapshot.
  reconcileMessages(s.messages);
  const plan = record(s.plan, 'plan');
  keys(plan, ['goal', 'steps', 'explanation'], 'plan');
  if (plan.goal !== undefined) text(plan.goal, 'plan goal', 2_000);
  if (plan.explanation !== undefined) text(plan.explanation, 'plan explanation', 2_000);
  array(plan.steps, 'plan steps', 100);
  const stepIds = new Set<string>();
  for (const rawStep of plan.steps) {
    const step = record(rawStep, 'plan step');
    keys(step, ['id', 'title', 'status'], 'plan step');
    text(step.id, 'plan step ID', 64, true);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(step.id) || stepIds.has(step.id)) fail('Plan step IDs must be unique safe identifiers.');
    stepIds.add(step.id);
    text(step.title, 'plan step title', 300, true);
    if (!['pending', 'in_progress', 'completed', 'blocked'].includes(String(step.status))) fail('Invalid plan step status.');
  }
  if (s.linkedRunIds !== undefined) {
    array(s.linkedRunIds, 'linked runs', 1_000);
    for (const runId of s.linkedRunIds) text(runId, 'run ID', 200, true);
  }
  if (s.execution !== undefined) {
    const execution = record(s.execution, 'execution owner');
    keys(execution, ['ownerId', 'pid', 'host'], 'execution owner');
    executionOwnerId(execution.ownerId);
    text(execution.host, 'execution host', 255, true);
    if (!Number.isSafeInteger(execution.pid) || Number(execution.pid) <= 0 || Number(execution.pid) > 0x7fffffff) fail('Invalid execution process ID.');
  }
  if (s.usage !== undefined) {
    const usage = record(s.usage, 'session usage');
    const fields = ['modelTurns', 'turnsSinceCompact', 'inputTokens', 'cachedInputTokens', 'outputTokens', 'totalTokens', 'lastInputTokens', 'peakInputTokens'];
    keys(usage, [...fields, 'lastProviderLabel'], 'session usage');
    for (const field of fields) {
      if (!Number.isSafeInteger(usage[field]) || Number(usage[field]) < 0) fail(`Invalid session usage ${field}.`);
    }
    if (usage.lastProviderLabel !== undefined) text(usage.lastProviderLabel, 'provider label', 200);
  }
  const encoded = JSON.stringify(s);
  if (Buffer.byteLength(encoded, 'utf8') > SESSION_MAX_BYTES) fail('Session exceeds the 4 MiB storage limit.');
  return JSON.parse(encoded) as AgentSessionSnapshot;
}

/**
 * Versioned workspace sessions. Atomic replacements preserve complete records;
 * revision checks under an exclusive lock prevent concurrent lost updates.
 * Locks never expire automatically: after a crash, remove the named lock only
 * after ensuring no TaskForge process is using this workspace.
 */
export class SessionStore {
  readonly repoRoot: string;
  private warnings: string[] = [];

  constructor(repoRoot: string) {
    this.repoRoot = fs.realpathSync(path.resolve(repoRoot));
  }

  getLoadWarnings(): readonly string[] { return [...this.warnings]; }

  private file(name: string): string {
    return resolveSafeWorkspacePath(this.repoRoot, path.join('.taskforge', 'sessions', name));
  }

  private readJson(file: string, maxBytes = SESSION_MAX_BYTES): unknown {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes) fail(`Invalid or oversized session file: ${path.basename(file)}.`);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const actual = fs.fstatSync(fd);
      if (!actual.isFile() || actual.size > maxBytes) fail('Invalid or oversized session file.');
      const bytes = Buffer.alloc(maxBytes + 1);
      let length = 0;
      while (length < bytes.length) {
        const read = fs.readSync(fd, bytes, length, bytes.length - length, null);
        if (!read) break;
        length += read;
      }
      if (length > maxBytes) fail('Session exceeds the storage limit.');
      try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length))); }
      catch { fail(`Malformed session JSON: ${path.basename(file)}.`); }
    } finally { fs.closeSync(fd); }
  }

  private read(idValue: string): AgentSessionSnapshot | undefined {
    id(idValue);
    const file = this.file(`${idValue}.json`);
    if (!fs.existsSync(file)) return undefined;
    return validateSnapshot(this.readJson(file), this.repoRoot, idValue);
  }

  load(idValue: string): AgentSessionSnapshot | undefined {
    const saved = this.read(idValue);
    if (!saved) return undefined;
    if (saved.execution && executionIsLive(saved.execution)) this.busy(saved);
    const recovered = reconcileMessages(saved.messages);
    return { ...saved, execution: undefined, messages: recovered.messages, status: saved.execution || saved.status === 'running' || recovered.interrupted ? 'interrupted' : saved.status };
  }

  list(): AgentSessionSummary[] {
    this.warnings = [];
    const directory = this.file('.');
    if (!fs.existsSync(directory)) return [];
    const names = fs.readdirSync(directory).filter((name) => name.endsWith('.json') && SESSION_ID.test(name.slice(0, -5)));
    const summaries: AgentSessionSummary[] = [];
    for (const name of names) {
      try {
        const s = this.read(name.slice(0, -5));
        if (s) {
          const status = s.execution && executionIsLive(s.execution) ? 'running'
            : s.execution || s.status === 'running' ? 'interrupted' : s.status;
          summaries.push({ id: s.id, title: s.title, parentSessionId: s.parentSessionId, createdAt: s.createdAt, updatedAt: s.updatedAt, revision: s.revision, mode: s.mode, status, messageCount: s.messages.length });
        }
      } catch (error) {
        this.warnings.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  }

  latest(): AgentSessionSnapshot | undefined {
    for (const summary of this.list()) {
      try { const session = this.load(summary.id); if (session) return session; }
      catch (error) { this.warnings.push(error instanceof Error ? error.message : String(error)); }
    }
    return this.importLegacy();
  }

  private atomicJson(file: string, value: unknown): void {
    const encoded = JSON.stringify(value, null, 2);
    if (Buffer.byteLength(encoded, 'utf8') > SESSION_MAX_BYTES) fail('Session exceeds the 4 MiB storage limit.');
    const tmp = this.file(`.tmp-${randomUUID()}`);
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, encoded, 'utf8');
      fs.fsyncSync(fd);
    } catch (error) {
      fs.rmSync(tmp, { force: true });
      throw error;
    } finally { fs.closeSync(fd); }
    try { fs.renameSync(tmp, file); }
    finally { fs.rmSync(tmp, { force: true }); }
  }

  private withLock<T>(operation: () => T): T {
    const directory = this.file('.');
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const ownerFile = this.file(`.owner-${randomUUID()}`);
    const lock = this.file('.write.lock');
    const token = randomUUID();
    const owner = { token, pid: process.pid, host: os.hostname() };
    fs.writeFileSync(ownerFile, JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
    try {
      try { fs.linkSync(ownerFile, lock); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        throw new SessionConflictError(`Session store is locked by another writer. Retry after it finishes. If it crashed, remove ${lock} only after ensuring no TaskForge process is using this workspace.`);
      }
      try { return operation(); }
      finally {
        const current = record(this.readJson(lock, 4_096), 'session lock');
        if (current.token === token) fs.unlinkSync(lock);
      }
    } finally { fs.rmSync(ownerFile, { force: true }); }
  }

  private fresh(options: { title?: string; mode?: 'plan' | 'code' } = {}): AgentSessionSnapshot {
    const now = new Date().toISOString();
    return { version: 1, id: `ses-${randomUUID()}`, title: options.title ?? 'New session', repoRoot: this.repoRoot, createdAt: now, updatedAt: now, revision: 1, mode: options.mode ?? 'code', status: 'idle', messages: [], plan: { steps: [] }, linkedRunIds: [] };
  }

  create(options: { title?: string; mode?: 'plan' | 'code' } = {}): AgentSessionSnapshot {
    return this.withLock(() => {
      const session = validateSnapshot(this.fresh(options), this.repoRoot);
      this.atomicJson(this.file(`${session.id}.json`), session);
      return session;
    });
  }

  private busy(session: AgentSessionSnapshot): never {
    throw new SessionConflictError(`Session ${session.id} is running in another runtime (PID ${session.execution?.pid} on ${session.execution?.host}). Wait for it to finish, cancel it there, or start a new session.`);
  }

  private currentRevision(proposed: AgentSessionSnapshot): AgentSessionSnapshot {
    const current = this.read(proposed.id);
    if (!current || current.revision !== proposed.revision) throw new SessionConflictError(`Session ${proposed.id} changed in another terminal. Reload or fork it before saving; no data was overwritten.`);
    if (current.createdAt !== proposed.createdAt || current.parentSessionId !== proposed.parentSessionId) fail('Session origin metadata cannot be changed.');
    return current;
  }

  private writeRevision(proposed: AgentSessionSnapshot): AgentSessionSnapshot {
    const now = Math.max(Date.now(), Date.parse(proposed.updatedAt) + 1);
    const session = validateSnapshot({ ...proposed, updatedAt: new Date(now).toISOString(), revision: proposed.revision + 1 }, this.repoRoot);
    this.atomicJson(this.file(`${session.id}.json`), session);
    return session;
  }

  save(input: AgentSessionSnapshot, ownerId?: string): AgentSessionSnapshot {
    const proposed = validateSnapshot(input, this.repoRoot);
    return this.withLock(() => {
      const current = this.currentRevision(proposed);
      const active = current.execution && executionIsLive(current.execution) ? current.execution : undefined;
      if (active && (active.ownerId !== ownerId || active.pid !== process.pid || active.host !== os.hostname())) this.busy(current);
      if (proposed.execution && JSON.stringify(proposed.execution) !== JSON.stringify(current.execution)) fail('Execution ownership can only be changed through claimExecution/releaseExecution.');
      return this.writeRevision({ ...proposed, execution: active });
    });
  }

  /** Claim the whole model/tool turn; a loaded snapshot never grants ownership. */
  claimExecution(input: AgentSessionSnapshot, ownerId: string): AgentSessionSnapshot {
    executionOwnerId(ownerId);
    const proposed = validateSnapshot(input, this.repoRoot);
    return this.withLock(() => {
      const stored = this.read(proposed.id);
      if (stored?.execution && executionIsLive(stored.execution) &&
          (stored.execution.ownerId !== ownerId || stored.execution.pid !== process.pid || stored.execution.host !== os.hostname())) this.busy(stored);
      const current = this.currentRevision(proposed);
      const messages = current.execution && !executionIsLive(current.execution)
        ? reconcileMessages(proposed.messages).messages : proposed.messages;
      return this.writeRevision({ ...proposed, messages, status: 'running', execution: { ownerId, pid: process.pid, host: os.hostname() } });
    });
  }

  releaseExecution(input: AgentSessionSnapshot, ownerId: string): AgentSessionSnapshot {
    executionOwnerId(ownerId);
    const proposed = validateSnapshot(input, this.repoRoot);
    return this.withLock(() => {
      const current = this.currentRevision(proposed);
      if (!current.execution) return current;
      if (current.execution.ownerId !== ownerId || current.execution.pid !== process.pid || current.execution.host !== os.hostname()) this.busy(current);
      return this.writeRevision({ ...proposed, status: proposed.status === 'running' ? 'idle' : proposed.status, execution: undefined });
    });
  }

  fork(idValue: string, options: { title?: string } = {}): AgentSessionSnapshot {
    return this.withLock(() => {
      const source = this.load(idValue);
      if (!source) fail(`Session ${idValue} was not found.`);
      const session = validateSnapshot({ ...source, ...this.fresh({ title: options.title ?? `${source.title.slice(0, 190)} (fork)`, mode: source.mode }), parentSessionId: source.id, messages: source.messages, plan: source.plan, linkedRunIds: source.linkedRunIds, usage: undefined }, this.repoRoot);
      this.atomicJson(this.file(`${session.id}.json`), session);
      return session;
    });
  }

  importLegacy(): AgentSessionSnapshot | undefined {
    const legacy = resolveSafeWorkspacePath(this.repoRoot, '.taskforge/v2-session.json');
    if (!fs.existsSync(legacy) || fs.existsSync(this.file('.legacy-import.json'))) return undefined;
    return this.withLock(() => {
      if (fs.existsSync(this.file('.legacy-import.json'))) return undefined;
      const old = record(this.readJson(legacy), 'legacy session');
      keys(old, ['messages', 'updatedAt'], 'legacy session');
      checkJson(old);
      validateMessages(old.messages);
      // Stable ID makes recovery idempotent if a crash occurs between writing
      // the imported session and its completion marker. Preserve the old file.
      const digest = createHash('sha256').update(`${this.repoRoot}\0${JSON.stringify(old)}`).digest('hex');
      const legacyId = `ses-${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20, 32)}`;
      let session = this.read(legacyId);
      if (!session) {
        session = validateSnapshot({ ...this.fresh({ title: 'Imported session' }), id: legacyId, messages: old.messages }, this.repoRoot);
        this.atomicJson(this.file(`${session.id}.json`), session);
      }
      this.atomicJson(this.file('.legacy-import.json'), { version: 1, importedSessionId: session.id });
      return this.load(session.id);
    });
  }
}
