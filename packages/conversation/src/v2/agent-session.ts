import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import * as path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { CoordinatorAgent, type CoordinatorAgentOptions } from './coordinator-agent.js';
import { PolicyGate } from './policy-gate.js';
import { SessionStore, type AgentSessionSnapshot, type AgentSessionSummary } from './session-store.js';
import { createPlanTool, formatAgentPlan, type AgentPlan } from './tools-session.js';
import type {
  AgentMode,
  CoordinatorEvent,
  CoordinatorMessage,
  CoordinatorSessionUsage,
  CoordinatorTurnOutcome,
  ToolExecutionContext,
} from './types.js';

export type AgentSessionEvent = CoordinatorEvent
  | { type: 'session_changed'; session: AgentSessionSnapshot }
  | { type: 'plan_changed'; plan: AgentPlan }
  | { type: 'turn_complete'; outcome: CoordinatorTurnOutcome };

export interface AgentSessionEventEnvelope {
  sessionId: string;
  sequence: number;
  timestamp: string;
  event: AgentSessionEvent;
}

export interface AgentSessionOptions extends Omit<CoordinatorAgentOptions,
  'policyGate' | 'onCheckpoint' | 'onEvent' | 'buildDynamicContext'> {
  repoRoot: string;
  policyGate?: PolicyGate;
  mode?: AgentMode;
  autoApprove?: boolean;
  sessionId?: string;
  title?: string;
  freshSession?: boolean;
  /** Disable durable storage for embedded/temporary use. Defaults to true. */
  persist?: boolean;
  buildDynamicContext?: () => Promise<string> | string;
  onEvent?: (event: AgentSessionEventEnvelope) => void;
}

export type AgentSessionTurnContext = Omit<ToolExecutionContext, 'repoRoot'>;

/**
 * Terminal-independent session lifecycle shared by the CLI and embedded clients.
 * Resuming restores context, never a queued command or an approval grant.
 */
export class AgentSession {
  readonly repoRoot: string;
  readonly coordinator: CoordinatorAgent;
  readonly policyGate: PolicyGate;
  private store?: SessionStore;
  private snapshot: AgentSessionSnapshot;
  private activeAbort?: AbortController;
  private readonly executionOwner = randomUUID();
  private sequence = 0;
  private lastSessionContext?: string;
  private readonly listeners = new Set<(event: AgentSessionEventEnvelope) => void>();

  constructor(private readonly options: AgentSessionOptions) {
    this.repoRoot = realpathSync(path.resolve(options.repoRoot));
    this.policyGate = options.policyGate ?? new PolicyGate(this.repoRoot, {
      autoApprove: options.autoApprove, mode: options.mode,
    });
    if (options.persist !== false) this.store = new SessionStore(this.repoRoot);
    if (options.sessionId && options.freshSession) {
      throw new Error('Choose either a new session or a session to resume.');
    }
    const existing = options.sessionId
      ? this.store?.load(options.sessionId)
      : options.freshSession ? undefined : this.store?.latest();
    if (options.sessionId && !existing) throw new Error(`Session not found: ${options.sessionId}`);
    const requestedMode = options.mode ?? (options.policyGate?.getMode() === 'plan' ? 'plan' : undefined);
    this.snapshot = existing ?? this.createSnapshot(options.title, requestedMode);
    this.policyGate.setMode(requestedMode ?? this.snapshot.mode);
    this.snapshot.mode = this.policyGate.getMode();
    if (options.onEvent) this.listeners.add(options.onEvent);

    this.coordinator = new CoordinatorAgent({
      ...options,
      policyGate: this.policyGate,
      tools: [...options.tools, createPlanTool((plan) => this.updatePlan(plan))],
      isAutoApprove: options.isAutoApprove ?? (() => this.policyGate.isAutoApproveEnabled()),
      buildDynamicContext: async () => {
        const project = await options.buildDynamicContext?.();
        const sessionContext = [
          `[Agent Session: ${this.snapshot.id}]`,
          `Mode: ${this.policyGate.getMode()}. ${this.policyGate.getMode() === 'plan'
            ? 'Inspect and plan only. Workspace mutations, delegated writes and delivery are disabled. Use update_plan to record the plan.'
            : 'Implement and verify the user objective. Mutating tools follow the active approval policy.'}`,
          `Current plan:\n${formatAgentPlan(this.snapshot.plan)}`,
        ].join('\n');
        const changed = sessionContext !== this.lastSessionContext;
        this.lastSessionContext = sessionContext;
        return [changed ? sessionContext : '', project ?? ''].filter(Boolean).join('\n');
      },
      onAutoCompacted: (info) => {
        this.lastSessionContext = undefined;
        options.onAutoCompacted?.(info);
      },
      onCheckpoint: (messages, usage) => this.checkpoint(messages, usage),
      onEvent: (event) => {
        if (event.type === 'tool_end') {
          const runId = event.result.data?.runId;
          if (typeof runId === 'string' && runId.length <= 200 && !this.snapshot.linkedRunIds?.includes(runId)) {
            this.snapshot.linkedRunIds = [...(this.snapshot.linkedRunIds ?? []), runId];
          }
        }
        this.emit(event);
      },
    });
    this.restoreCoordinator();
  }

  getSnapshot(): AgentSessionSnapshot {
    return structuredClone(this.snapshot);
  }

  isRunning(): boolean {
    return this.activeAbort !== undefined;
  }

  subscribe(listener: (event: AgentSessionEventEnvelope) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: AgentSessionEvent): void {
    const envelope: AgentSessionEventEnvelope = {
      sessionId: this.snapshot.id,
      sequence: ++this.sequence,
      timestamp: new Date().toISOString(),
      event,
    };
    for (const listener of this.listeners) {
      try {
        void Promise.resolve(listener(structuredClone(envelope))).catch(() => {});
      } catch {
        // UI/telemetry observers cannot change the execution contract.
      }
    }
  }

  private createSnapshot(title?: string, mode: AgentMode = 'code'): AgentSessionSnapshot {
    if (this.store) return this.store.create({ title, mode });
    const now = new Date().toISOString();
    return {
      version: 1, id: `ses-${randomUUID()}`, title: title ?? 'New session', repoRoot: this.repoRoot,
      createdAt: now, updatedAt: now, revision: 1, mode, status: 'idle',
      messages: [], plan: { steps: [] }, linkedRunIds: [],
    };
  }

  private restoreCoordinator(): void {
    this.coordinator.restoreHistory(this.snapshot.messages);
    if (this.snapshot.usage) this.coordinator.restoreUsage(this.snapshot.usage);
  }

  private assertIdle(): void {
    if (this.activeAbort) throw new Error('The session is busy. Cancel the active turn before changing sessions or mode.');
  }

  private checkpoint(
    messages: readonly CoordinatorMessage[] = this.coordinator.getHistory(),
    usage: CoordinatorSessionUsage = this.coordinator.getSessionUsage(),
    snapshot: AgentSessionSnapshot = this.snapshot,
  ): void {
    const next: AgentSessionSnapshot = {
      ...snapshot,
      mode: this.policyGate.getMode(),
      messages: structuredClone([...messages]),
      usage: { ...usage },
      updatedAt: new Date().toISOString(),
    };
    // Disk failures and concurrent edits are explicit: no best-effort lost checkpoints.
    this.snapshot = this.store ? this.store.save(next, this.executionOwner) : next;
  }

  /** Enable storage after a temporary workspace becomes a Git repository. */
  enablePersistence(): void {
    if (this.store) return;
    this.store = new SessionStore(this.repoRoot);
    const created = this.store.create({ title: this.snapshot.title, mode: this.snapshot.mode });
    this.snapshot = { ...this.snapshot, id: created.id, revision: created.revision,
      repoRoot: created.repoRoot, createdAt: created.createdAt, parentSessionId: undefined };
    if (this.activeAbort) this.snapshot = this.store.claimExecution(this.snapshot, this.executionOwner);
    this.checkpoint();
  }

  listSessions(): AgentSessionSummary[] {
    return this.store?.list() ?? [];
  }

  getLoadWarnings(): readonly string[] {
    return this.store?.getLoadWarnings() ?? [];
  }

  private activate(snapshot: AgentSessionSnapshot): AgentSessionSnapshot {
    this.coordinator.clearHistory();
    this.snapshot = snapshot;
    this.lastSessionContext = undefined;
    this.policyGate.resetSessionPermissions();
    this.policyGate.setAutoApprove(false);
    this.policyGate.setMode(snapshot.mode);
    this.restoreCoordinator();
    this.emit({ type: 'session_changed', session: this.getSnapshot() });
    return this.getSnapshot();
  }

  newSession(title?: string): AgentSessionSnapshot {
    this.assertIdle();
    this.cancelPendingApproval('A new session was started.');
    return this.activate(this.createSnapshot(title, this.policyGate.getMode()));
  }

  resume(id: string): AgentSessionSnapshot {
    this.assertIdle();
    this.cancelPendingApproval('Switched to another session.');
    const session = this.store?.load(id);
    if (!session) throw new Error(`Session not found: ${id}`);
    return this.activate(session);
  }

  fork(title?: string): AgentSessionSnapshot {
    this.assertIdle();
    this.cancelPendingApproval('Forked this conversation; approvals are not inherited.');
    this.checkpoint();
    if (!this.store) throw new Error('Fork requires a persistent workspace session.');
    return this.activate(this.store.fork(this.snapshot.id, { title }));
  }

  setMode(mode: AgentMode): void {
    this.assertIdle();
    if (mode !== 'plan' && mode !== 'code') throw new Error('Mode must be plan or code.');
    this.cancelPendingApproval('Mode changed; the previous approval request was cancelled.');
    this.policyGate.setMode(mode);
    this.checkpoint();
    this.emit({ type: 'session_changed', session: this.getSnapshot() });
  }

  clear(): void {
    this.assertIdle();
    this.coordinator.clearHistory();
    this.policyGate.resetSessionPermissions();
    this.policyGate.setAutoApprove(false);
    this.snapshot = { ...this.snapshot, plan: { steps: [] }, linkedRunIds: [], status: 'idle' };
    this.lastSessionContext = undefined;
    this.checkpoint();
    this.emit({ type: 'session_changed', session: this.getSnapshot() });
  }

  save(): void {
    this.assertIdle();
    this.checkpoint();
  }

  async compact(keepLastN = 6): Promise<{ removed: number; remaining: number; summarized: boolean }> {
    this.assertIdle();
    this.cancelPendingApproval('Compacting session context; the pending approval was cancelled.');
    this.activeAbort = new AbortController();
    let claimed = false;
    try {
      if (this.store) {
        this.snapshot = this.store.claimExecution(this.snapshot, this.executionOwner);
        claimed = true;
      }
      const result = await this.coordinator.smartCompactHistory(keepLastN, { force: true });
      this.lastSessionContext = undefined;
      this.snapshot.status = 'idle';
      this.checkpoint();
      return result;
    } finally {
      try {
        if (this.store && (claimed || this.snapshot.execution?.ownerId === this.executionOwner)) {
          this.snapshot = this.store.releaseExecution(this.snapshot, this.executionOwner);
        }
      } finally { this.activeAbort = undefined; }
    }
  }

  private updatePlan(plan: AgentPlan): void {
    this.checkpoint(this.coordinator.getHistory(), this.coordinator.getSessionUsage(), {
      ...this.snapshot, plan: { ...plan, goal: plan.goal ?? this.snapshot.plan.goal },
    });
    this.emit({ type: 'plan_changed', plan: structuredClone(this.snapshot.plan) });
  }

  cancelPendingApproval(reason = 'Approval cancelled by user.'): boolean {
    this.assertIdle();
    if (!this.coordinator.getPendingApproval()) return false;
    this.coordinator.cancelPendingApproval(reason);
    this.snapshot.status = 'idle';
    this.checkpoint();
    return true;
  }

  cancel(): void {
    if (this.activeAbort) this.activeAbort.abort();
    else this.cancelPendingApproval();
  }

  async send(text: string, context: AgentSessionTurnContext = {}): Promise<CoordinatorTurnOutcome> {
    if (!text.trim()) throw new Error('A message cannot be empty.');
    return this.run((ctx) => this.coordinator.runUserTurn(text, ctx), context, text);
  }

  async approve(
    decision: 'allow' | 'allow_session' | 'deny',
    context: AgentSessionTurnContext = {},
  ): Promise<CoordinatorTurnOutcome> {
    return this.run((ctx) => this.coordinator.resolveApproval(decision, ctx), context);
  }

  private async run(
    operation: (context: ToolExecutionContext) => Promise<CoordinatorTurnOutcome>,
    context: AgentSessionTurnContext,
    input?: string,
  ): Promise<CoordinatorTurnOutcome> {
    this.assertIdle();
    const controller = new AbortController();
    this.activeAbort = controller;
    const signal = context.abortSignal
      ? AbortSignal.any([controller.signal, context.abortSignal])
      : controller.signal;
    let claimed = false;
    try {
      if (this.store) {
        this.snapshot = this.store.claimExecution(this.snapshot, this.executionOwner);
        claimed = true;
      }
      if (input && this.snapshot.title === 'New session') {
        this.snapshot.title = stripVTControlCharacters(input).replace(/\p{Cc}/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || 'New session';
      }
      this.snapshot.status = 'running';
      this.checkpoint();
      const outcome = await operation({ ...context, repoRoot: this.repoRoot, abortSignal: signal });
      this.snapshot.status = outcome.kind === 'error' || signal.aborted ? 'interrupted' : 'idle';
      this.checkpoint();
      this.emit({ type: 'turn_complete', outcome });
      return outcome;
    } catch (error) {
      this.snapshot.status = 'interrupted';
      throw error;
    } finally {
      try {
        if (this.store && (claimed || this.snapshot.execution?.ownerId === this.executionOwner)) {
          this.snapshot = this.store.releaseExecution(this.snapshot, this.executionOwner);
        }
      } finally { this.activeAbort = undefined; }
    }
  }
}
