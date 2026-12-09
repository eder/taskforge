import type {
  CoordinatorEvent,
  CoordinatorMessage,
  CoordinatorModelClient,
  CoordinatorSessionUsage,
  CoordinatorTurnOutcome,
  PendingApprovalItem,
  PendingApprovalRequest,
  ToolCall,
  ToolDefinition,
  ToolExecutionContext,
  ToolResult,
  ToolRiskLevel,
} from './types.js';
import type { PolicyDecision, PolicyGate } from './policy-gate.js';
import { validateToolArguments } from './tool-validation.js';

export interface CoordinatorAgentOptions {
  modelClient: CoordinatorModelClient;
  tools: ToolDefinition[];
  policyGate: PolicyGate;
  /** Static, byte-stable system prompt to maximize provider prompt-cache hit rate. */
  buildSystemPrompt: () => Promise<string> | string;
  /** Optional lightweight dynamic workspace snapshot appended only on new user turns (never invalidating system prompt cache). */
  buildDynamicContext?: () => Promise<string> | string;
  /** Optional lightweight LLM summarizer (e.g. gpt-5.4-nano) used during semantic compaction to preserve decisions & context. */
  summarizeHistory?: (transcript: string) => Promise<string | undefined>;
  /** Trigger automatic semantic compaction when single-turn prompt tokens reach this threshold (default 70,000). */
  autoCompactInputTokens?: number;
  /** Callback fired after automatic semantic compaction so shell can reset API length warnings and delta cache. */
  onAutoCompacted?: (info: { removed: number; remaining: number; summarized: boolean }) => void;
  /** Stable cache routing key per workspace (e.g. OpenAI prompt_cache_key). */
  cacheKey?: string;
  /** When true (`tf -y` / `/auto on`), automatically nudges hesitant permission-seeking replies into action. */
  isAutoApprove?: () => boolean;
  maxToolTurns?: number;
  /** Maximum simultaneously executing adjacent read calls (default 4). */
  maxParallelReads?: number;
  /** Stop before further requests/tools when reported token usage reaches this per-user-turn limit. */
  maxTurnTokens?: number;
  maxHistoryMessages?: number;
  /** Observational only: errors in listeners are isolated from execution. */
  onEvent?: (event: CoordinatorEvent) => void;
  /** Durable boundary: must complete before any proposed side effect or subsequent tool executes. */
  onCheckpoint?: (
    history: readonly CoordinatorMessage[],
    usage: CoordinatorSessionUsage,
  ) => void | Promise<void>;
}

interface ActiveTurn {
  modelTurns: number;
  toolCallsExecuted: number;
  tokens: number;
  autoNudges: number;
  providerLabel: string;
}

interface ToolBatch {
  calls: ToolCall[];
  nextIndex: number;
  results: ToolResult[];
  resultMessage?: Extract<CoordinatorMessage, { role: 'tool' }>;
  approvedIndices: Set<number>;
  preamble?: string;
}

type CallAssessment =
  | { result: ToolResult }
  | { tool: ToolDefinition; verdict: PolicyDecision; risk: ToolRiskLevel };

class CheckpointError extends Error {}

const HESITANT_PERMISSION_RE =
  /(?:deseja que eu|quer que eu|posso (?:fazer|iniciar|corrigir|prosseguir|criar|continuar|executar|aplicar|implementar|investigar|verificar|retomar)|como prefere (?:proceder|seguir)|qual o pr[óo]ximo passo|se quiser,?\s*posso|would you like me to|shall i|should i (?:proceed|continue|do|run|fix|implement)|how would you like to proceed)/i;

const HUMAN_CREDENTIAL_BLOCK_RE =
  /(?:api[_\s-]?key|token|senha|password|credencial|credential|login|autentica[çc][aã]o|oauth|pnpm approve-builds)/i;

function looksLikeRedundantPermissionQuestion(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (HUMAN_CREDENTIAL_BLOCK_RE.test(trimmed)) return false;
  const tail = trimmed.slice(-500);
  return HESITANT_PERMISSION_RE.test(tail);
}

const MAX_TOOL_OUTPUT_CHARS = 10_000;
const OLD_TOOL_IMMEDIATE_COMPRESS_CHARS = 1_800;
const OLD_TOOL_BATCH_COMPRESS_CHARS = 800;
const OLD_TOOL_CHECKPOINT_STRIDE = 4;
const OLD_TOOL_SUMMARY_CHARS = 260;
const KEEP_FULL_RECENT_TOOL_BLOCKS = 2;
const DEFAULT_AUTO_COMPACT_INPUT_TOKENS = 70_000;

function truncateToolOutput(text: string): string {
  if (text.length <= MAX_TOOL_OUTPUT_CHARS) return text;
  const head = text.slice(0, Math.floor(MAX_TOOL_OUTPUT_CHARS * 0.7));
  const tail = text.slice(-Math.floor(MAX_TOOL_OUTPUT_CHARS * 0.25));
  return `${head}\n\n... (${text.length - head.length - tail.length} chars omitted) ...\n\n${tail}`;
}

/**
 * Prefix-cache-friendly tool output compression:
 * - Keeps the latest 2 tool blocks intact in full.
 * - Compresses very large older outputs (>= 1,800 chars) immediately to stop re-billing huge file reads/diffs.
 * - Compresses medium older outputs (800–1,799 chars) only in batch checkpoints (every 4 tool blocks) so the
 *   prompt prefix stays byte-identical across intermediate turns (maximizing OpenAI automatic prompt caching).
 * - Leaves small outputs (< 800 chars) untouched so they never invalidate the cached prefix.
 */
function buildCompressedMessages(history: readonly CoordinatorMessage[]): CoordinatorMessage[] {
  const toolIndices: number[] = [];
  for (let i = 0; i < history.length; i++) {
    if (history[i].role === 'tool') toolIndices.push(i);
  }
  if (toolIndices.length <= KEEP_FULL_RECENT_TOOL_BLOCKS) {
    return [...history];
  }
  const keepFullSet = new Set(toolIndices.slice(-KEEP_FULL_RECENT_TOOL_BLOCKS));
  const olderCount = toolIndices.length - KEEP_FULL_RECENT_TOOL_BLOCKS;
  const batchBoundary = Math.floor(olderCount / OLD_TOOL_CHECKPOINT_STRIDE) * OLD_TOOL_CHECKPOINT_STRIDE;
  const batchEligibleSet = new Set(toolIndices.slice(0, batchBoundary));

  return history.map((msg, idx) => {
    if (msg.role !== 'tool' || keepFullSet.has(idx)) return msg;
    const batchEligible = batchEligibleSet.has(idx);
    return {
      role: 'tool',
      results: msg.results.map((r) => {
        const shouldCompress =
          r.output.length >= OLD_TOOL_IMMEDIATE_COMPRESS_CHARS ||
          (batchEligible && r.output.length >= OLD_TOOL_BATCH_COMPRESS_CHARS);
        if (!shouldCompress) return r;
        const firstLines = r.output
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(0, 3)
          .join(' | ')
          .slice(0, OLD_TOOL_SUMMARY_CHARS);
        return {
          ...r,
          output: `[compressed older ${r.name} output (${r.output.length} chars) to save tokens; re-run if needed] ${firstLines}`,
        };
      }),
    };
  });
}

function formatMessagesForSummary(messages: readonly CoordinatorMessage[]): string {
  const lines: string[] = [];
  for (const m of messages) {
    if (m.role === 'user') {
      const clean = m.text.split('\n\n[Workspace Context')[0].trim().slice(0, 400);
      if (clean) lines.push(`USER: ${clean}`);
    } else if (m.role === 'assistant') {
      const textPart = m.text.trim().slice(0, 400);
      const calls = m.toolCalls?.length
        ? ` [tools: ${m.toolCalls.map((c) => c.name).join(', ')}]`
        : '';
      if (textPart || calls) lines.push(`ASSISTANT: ${textPart}${calls}`);
    } else if (m.role === 'tool') {
      const summary = m.results
        .map((r) => `${r.name}(${r.ok ? 'ok' : 'err'})`)
        .join(', ');
      if (summary) lines.push(`TOOLS: ${summary}`);
    }
  }
  return lines.join('\n').slice(0, 7_500);
}

function buildDeterministicFallbackSummary(messages: readonly CoordinatorMessage[]): string {
  const userGoals: string[] = [];
  const outcomes: string[] = [];
  const toolsUsed = new Set<string>();
  for (const m of messages) {
    if (m.role === 'user') {
      const clean = m.text.split('\n\n[Workspace Context')[0].trim();
      if (clean && !clean.startsWith('[AUTO-APPROVE') && !clean.startsWith('[Session Summary')) {
        userGoals.push(clean.slice(0, 140));
      }
    } else if (m.role === 'assistant') {
      if (m.text.trim() && !m.toolCalls?.length) {
        outcomes.push(m.text.trim().slice(0, 180));
      }
      for (const tc of m.toolCalls ?? []) toolsUsed.add(tc.name);
    }
  }
  return [
    userGoals.length > 0 ? `- Earlier requests: ${userGoals.slice(-4).join(' | ')}` : '',
    outcomes.length > 0 ? `- Key conclusions: ${outcomes.slice(-3).join(' | ')}` : '',
    toolsUsed.size > 0 ? `- Tools already run: ${[...toolsUsed].join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * TaskForge v2 Agentic Coordinator Loop.
 *
 * Replaces the legacy 15-layer regex/enum/modal-state pipeline with a single,
 * predictable LLM ↔ Tool loop governed by a deterministic PolicyGate:
 *   - Read-only tools execute immediately (zero friction, works outside Git repos).
 *   - Confirm-gated tools pause cleanly in a single pending approval state.
 *   - Denying or typing a brand-new message cancels the pending approval cleanly
 *     so the user can never get trapped in a stale loop.
 */
export class CoordinatorAgent {
  private readonly toolMap = new Map<string, ToolDefinition>();
  private readonly history: CoordinatorMessage[] = [];
  private readonly maxToolTurns: number;
  private readonly maxParallelReads: number;
  private readonly maxHistoryMessages: number;
  private pendingApproval?: PendingApprovalRequest;
  private pendingBatch?: ToolBatch;
  private activeTurn?: ActiveTurn;
  private operationRunning = false;
  private readonly usage: CoordinatorSessionUsage = {
    modelTurns: 0,
    turnsSinceCompact: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    lastInputTokens: 0,
    peakInputTokens: 0,
  };

  constructor(private readonly options: CoordinatorAgentOptions) {
    for (const tool of options.tools) {
      this.toolMap.set(tool.name, tool);
    }
    this.maxToolTurns = options.maxToolTurns ?? 35;
    this.maxParallelReads = options.maxParallelReads ?? 4;
    for (const [name, limit] of [
      ['maxToolTurns', this.maxToolTurns],
      ['maxParallelReads', this.maxParallelReads],
      ['maxTurnTokens', options.maxTurnTokens],
    ] as const) {
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit <= 0)) {
        throw new Error(`${name} must be a positive safe integer.`);
      }
    }
    this.maxHistoryMessages = options.maxHistoryMessages ?? 48;
  }

  getHistory(): readonly CoordinatorMessage[] {
    return this.history;
  }

  getSessionUsage(): CoordinatorSessionUsage {
    return { ...this.usage };
  }

  restoreUsage(usage: CoordinatorSessionUsage): void {
    for (const key of [
      'modelTurns', 'turnsSinceCompact', 'inputTokens', 'cachedInputTokens',
      'outputTokens', 'totalTokens', 'lastInputTokens', 'peakInputTokens',
    ] as const) {
      const value = usage[key];
      this.usage[key] = Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
    }
    this.usage.lastProviderLabel = typeof usage.lastProviderLabel === 'string'
      ? usage.lastProviderLabel
      : undefined;
  }

  restoreHistory(messages: readonly CoordinatorMessage[]): void {
    this.history.length = 0;
    this.pendingApproval = undefined;
    this.pendingBatch = undefined;
    this.activeTurn = undefined;
    for (const msg of messages) {
      if (msg.role === 'user' || msg.role === 'assistant' || msg.role === 'tool') {
        this.history.push(msg);
      }
    }
    this.trimHistoryIfNeeded();
  }

  getPendingApproval(): PendingApprovalRequest | undefined {
    return this.pendingApproval;
  }

  clearHistory(): void {
    this.history.length = 0;
    this.pendingApproval = undefined;
    this.pendingBatch = undefined;
    this.activeTurn = undefined;
    this.usage.modelTurns = 0;
    this.usage.turnsSinceCompact = 0;
    this.usage.inputTokens = 0;
    this.usage.cachedInputTokens = 0;
    this.usage.outputTokens = 0;
    this.usage.totalTokens = 0;
    this.usage.lastInputTokens = 0;
    this.usage.peakInputTokens = 0;
    this.usage.lastProviderLabel = undefined;
  }

  /**
   * Finds a safe user-message boundary to cut history at (`1 <= cutIndex < history.length`),
   * searching forward first and then backward so long tool-call chains never block compaction.
   */
  private findUserCutBoundary(keepRecent: number): number | undefined {
    const target = Math.max(1, this.history.length - keepRecent);
    for (let i = target; i < this.history.length; i++) {
      if (this.history[i].role === 'user') return i;
    }
    for (let i = Math.min(target - 1, this.history.length - 1); i >= 1; i--) {
      if (this.history[i].role === 'user') return i;
    }
    return undefined;
  }

  compactHistory(keepRecent = 12): { removed: number; remaining: number } {
    if (this.history.length <= keepRecent) {
      return { removed: 0, remaining: this.history.length };
    }
    const prevLen = this.history.length;
    const cutIndex = this.findUserCutBoundary(keepRecent);
    if (cutIndex === undefined) {
      // Single giant turn (index 0 is the only user message followed by many assistant/tool pairs):
      // keep the opening user prompt + final assistant answer (if any) cleanly.
      const last = this.history[this.history.length - 1];
      if (this.history[0]?.role === 'user' && last?.role === 'assistant' && !last.toolCalls?.length && prevLen > 2) {
        const firstUser = this.history[0];
        this.history.length = 0;
        this.history.push(firstUser, last);
        this.usage.turnsSinceCompact = 0;
        this.usage.lastInputTokens = Math.round(this.usage.lastInputTokens * (2 / prevLen));
        return { removed: prevLen - 2, remaining: 2 };
      }
      return { removed: 0, remaining: this.history.length };
    }
    this.history.splice(0, cutIndex);
    this.usage.turnsSinceCompact = 0;
    if (prevLen > 0) {
      this.usage.lastInputTokens = Math.round(
        this.usage.lastInputTokens * (this.history.length / prevLen),
      );
    }
    return { removed: cutIndex, remaining: this.history.length };
  }

  /**
   * Semantically compacts older conversation turns into a concise structured summary
   * (using an optional cheap model such as `gpt-5.4-nano`, with deterministic fallback)
   * so the coordinator keeps key decisions & file context while slashing token cost.
   * Handles BOTH multi-turn histories AND single-turn histories with many tool calls.
   */
  async smartCompactHistory(
    keepRecent = 8,
    options: { force?: boolean } = {},
  ): Promise<{ removed: number; remaining: number; summarized: boolean }> {
    const prevLen = this.history.length;
    if (prevLen <= 2) {
      return { removed: 0, remaining: prevLen, summarized: false };
    }
    if (!options.force && prevLen <= keepRecent) {
      return { removed: 0, remaining: prevLen, summarized: false };
    }

    const cutIndex = this.findUserCutBoundary(keepRecent);

    // Case A: Multi-turn history with a later `user` boundary — summarize `0..cutIndex`, keep `cutIndex..end`.
    // Case B: Single long turn (e.g. 1 user + 22 tool messages + final assistant reply) OR forced compact with <= keepRecent msgs —
    // summarize the whole earlier chain and keep the final assistant reply cleanly (collapsing 24 msgs -> 2 msgs!).
    const singleTurnCollapse = cutIndex === undefined;
    const lastMsg = this.history[prevLen - 1];
    const hasCleanFinalAssistant = lastMsg?.role === 'assistant' && !lastMsg.toolCalls?.length;

    const removedMessages = singleTurnCollapse
      ? hasCleanFinalAssistant
        ? this.history.slice(0, prevLen - 1)
        : this.history.slice(0)
      : this.history.slice(0, cutIndex);

    if (removedMessages.length === 0) {
      return { removed: 0, remaining: prevLen, summarized: false };
    }

    const transcript = formatMessagesForSummary(removedMessages);
    let summaryText: string | undefined;
    let summarizedByLlm = false;
    if (this.options.summarizeHistory && transcript.trim()) {
      try {
        const llmSummary = await this.options.summarizeHistory(transcript);
        if (llmSummary && llmSummary.trim()) {
          summaryText = llmSummary.trim().slice(0, 1_800);
          summarizedByLlm = true;
        }
      } catch {
        // Fall back cleanly to deterministic summary.
      }
    }
    if (!summaryText) {
      summaryText = buildDeterministicFallbackSummary(removedMessages);
    }
    if (!summaryText) {
      summaryText = `Earlier ${removedMessages.length} turn(s) completed and compacted.`;
    }

    const kept = singleTurnCollapse ? [] : this.history.slice(cutIndex);
    this.history.length = 0;
    this.history.push(
      {
        role: 'user',
        text: `[Session Summary — earlier ${removedMessages.length} message(s) compacted to save tokens]\n${summaryText}`,
      },
      {
        role: 'assistant',
        text:
          singleTurnCollapse && hasCleanFinalAssistant
            ? lastMsg.text
            : 'Understood — continuing seamlessly from the compacted session summary.',
      },
      ...kept,
    );

    this.usage.turnsSinceCompact = 0;
    if (prevLen > 0) {
      this.usage.lastInputTokens = Math.min(
        Math.round(this.usage.lastInputTokens * (this.history.length / prevLen)),
        this.history.length <= 4 ? 4_000 : this.usage.lastInputTokens,
      );
    }
    return {
      removed: removedMessages.length,
      remaining: this.history.length,
      summarized: summarizedByLlm || Boolean(summaryText),
    };
  }

  /**
   * Cancels any awaiting tool approval cleanly and records the cancellation in
   * conversation history so model tool-call/result pairs remain structurally valid.
   */
  cancelPendingApproval(reason = 'Cancelled by user.'): void {
    if (!this.pendingApproval) return;
    this.finishUnexecutedBatch(reason);
    this.pendingApproval = undefined;
    this.pendingBatch = undefined;
    this.activeTurn = undefined;
  }

  async runUserTurn(userText: string, ctx: ToolExecutionContext): Promise<CoordinatorTurnOutcome> {
    return this.runOperation(async () => {
      if (this.pendingApproval) {
        this.cancelPendingApproval('Superseded by a new user message.');
      }
      this.activeTurn = {
        modelTurns: 0,
        toolCallsExecuted: 0,
        tokens: 0,
        autoNudges: 0,
        providerLabel: 'Coordinator',
      };
      const autoCompactTokens =
        this.options.autoCompactInputTokens ?? DEFAULT_AUTO_COMPACT_INPUT_TOKENS;
      const needsAutoCompact =
        this.history.length >= this.maxHistoryMessages ||
        (this.usage.lastInputTokens >= autoCompactTokens && this.history.length > 10);
      if (needsAutoCompact && !ctx.abortSignal?.aborted) {
        const compactRes = await this.smartCompactHistory(8);
        if (compactRes.removed > 0) {
          this.notifyProgress(ctx,
            `⚡ Auto-compacted ${compactRes.removed} older message(s) into a concise summary (${compactRes.remaining} kept) to save tokens.`,
          );
          this.options.onAutoCompacted?.(compactRes);
        }
      }

      const dynamicCtx = this.options.buildDynamicContext && !ctx.abortSignal?.aborted
        ? (await this.options.buildDynamicContext()).trim()
        : '';
      const enrichedUserText = dynamicCtx ? `${userText}\n\n${dynamicCtx}` : userText;
      this.history.push({ role: 'user', text: enrichedUserText });
      this.trimHistoryIfNeeded();
      await this.checkpoint();
      return this.continueLoop(ctx);
    });
  }

  async resolveApproval(
    decision: 'allow' | 'allow_session' | 'deny',
    ctx: ToolExecutionContext,
  ): Promise<CoordinatorTurnOutcome> {
    return this.runOperation(async () => {
      const pending = this.pendingApproval;
      const batch = this.pendingBatch;
      if (!pending || !batch || !this.activeTurn) {
        return { kind: 'error', message: 'No pending tool approval to resolve.' };
      }
      this.pendingApproval = undefined;
      const stop = this.stopReason(ctx, false);
      if (stop) {
        this.finishUnexecutedBatch(stop);
        await this.checkpoint();
        return this.errorOutcome(stop);
      }

      if (decision === 'deny') {
        this.finishUnexecutedBatch('User declined this action; remaining calls in this batch were not executed.');
        await this.checkpoint();
        this.pendingBatch = undefined;
        return this.continueLoop(ctx);
      }

      for (let offset = 0; offset < pending.items.length; offset++) {
        const index = batch.nextIndex + offset;
        const assessment = this.assessCall(batch.calls[index]);
        // A previous approval never overrides a new mode or hard policy denial.
        if ('result' in assessment || assessment.verdict.decision === 'deny') continue;
        if (decision === 'allow_session' && assessment.verdict.decision === 'ask' && assessment.verdict.allowSessionOption) {
          this.options.policyGate.allowCategoryForSession(assessment.verdict.category);
        }
        batch.approvedIndices.add(index);
      }

      // The checkpoint can fail or be interrupted while the human was deciding.
      // Re-establish a durable proposal before executing anything approved now.
      await this.checkpoint();
      const outcome = await this.executeBatch(ctx);
      return outcome ?? this.continueLoop(ctx);
    });
  }

  private async runOperation(
    operation: () => Promise<CoordinatorTurnOutcome>,
  ): Promise<CoordinatorTurnOutcome> {
    if (this.operationRunning) {
      return { kind: 'error', message: 'A coordinator turn is already running. Wait for it or cancel it before starting another.' };
    }
    this.operationRunning = true;
    let outcome: CoordinatorTurnOutcome;
    try {
      outcome = await operation();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.finishUnexecutedBatch(error instanceof CheckpointError
        ? 'Not executed because the session checkpoint failed.'
        : `Not executed because the turn stopped: ${message}`);
      outcome = this.errorOutcome(message);
    } finally {
      this.operationRunning = false;
    }
    if (outcome.kind !== 'awaiting_approval') {
      this.pendingApproval = undefined;
      this.pendingBatch = undefined;
      this.activeTurn = undefined;
    }
    return outcome;
  }

  private errorOutcome(message: string): CoordinatorTurnOutcome {
    return { kind: 'error', message, providerLabel: this.activeTurn?.providerLabel };
  }

  private stopReason(ctx: ToolExecutionContext, beforeModel: boolean): string | undefined {
    if (ctx.abortSignal?.aborted) return 'Aborted by user.';
    const turn = this.activeTurn;
    if (!turn) return 'No active coordinator turn.';
    if (this.options.maxTurnTokens !== undefined && turn.tokens >= this.options.maxTurnTokens) {
      return `Stopped after reaching the per-turn token budget (${turn.tokens}/${this.options.maxTurnTokens} reported tokens).`;
    }
    if (beforeModel && turn.modelTurns >= this.maxToolTurns) {
      return `Stopped after ${this.maxToolTurns} model turns to avoid an infinite loop. Ask me to continue if more work is needed.`;
    }
    return undefined;
  }

  private async continueLoop(ctx: ToolExecutionContext): Promise<CoordinatorTurnOutcome> {
    const turn = this.activeTurn!;
    while (true) {
      const stop = this.stopReason(ctx, true);
      if (stop) return this.errorOutcome(stop);
      const systemPrompt = await this.options.buildSystemPrompt();
      const stopAfterPrompt = this.stopReason(ctx, true);
      if (stopAfterPrompt) return this.errorOutcome(stopAfterPrompt);

      turn.modelTurns++;
      const modelResponse = await this.options.modelClient.generateTurn({
        systemPrompt,
        messages: buildCompressedMessages(this.history),
        tools: Array.from(this.toolMap.values()),
        cacheKey: this.options.cacheKey,
        onTextDelta: (delta) => {
          this.emitEvent({ type: 'text_delta', delta });
          try { ctx.onTextDelta?.(delta); } catch { /* Rendering is observational. */ }
        },
        abortSignal: ctx.abortSignal,
      });

      turn.providerLabel = modelResponse.providerLabel;
      this.usage.modelTurns++;
      this.usage.turnsSinceCompact++;
      this.usage.lastProviderLabel = modelResponse.providerLabel;
      if (modelResponse.usage) {
        const input = this.validTokenCount(modelResponse.usage.inputTokens);
        const output = this.validTokenCount(modelResponse.usage.outputTokens);
        const total = Math.max(input + output, this.validTokenCount(modelResponse.usage.totalTokens));
        this.usage.inputTokens += input;
        this.usage.cachedInputTokens += this.validTokenCount(modelResponse.usage.cachedInputTokens);
        this.usage.outputTokens += output;
        this.usage.totalTokens += total;
        turn.tokens += total;
        if (input > 0) {
          this.usage.lastInputTokens = input;
          this.usage.peakInputTokens = Math.max(this.usage.peakInputTokens, input);
        }
      }
      this.emitEvent({ type: 'usage', usage: this.getSessionUsage() });

      if (modelResponse.toolCalls.length === 0) {
        const finalText = modelResponse.text || '(no response)';
        this.history.push({ role: 'assistant', text: finalText });
        await this.checkpoint();
        const stopped = this.stopReason(ctx, false);
        if (stopped) return this.errorOutcome(stopped);

        if (
          this.options.policyGate.getMode() === 'code' &&
          this.options.isAutoApprove?.() &&
          turn.autoNudges < 2 &&
          turn.modelTurns < this.maxToolTurns &&
          looksLikeRedundantPermissionQuestion(finalText)
        ) {
          turn.autoNudges++;
          this.notifyProgress(ctx, `⚡ Continuing the authorized workflow without a redundant question (${turn.autoNudges}/4)...`);
          this.history.push({
            role: 'user',
            text:
              '[WORKFLOW CONTINUATION] Do not ask whether to proceed with a phase already requested by the user. ' +
              'Continue the concrete next step with the available tools. Respect PolicyGate approvals, budgets, and mode restrictions. ' +
              'Only stop for a genuine blocker, missing human credentials, or a task outside the agreed scope.',
          });
          await this.checkpoint();
          continue;
        }
        return {
          kind: 'message',
          text: finalText,
          toolCallsExecuted: turn.toolCallsExecuted,
          providerLabel: turn.providerLabel,
        };
      }

      this.pendingBatch = {
        calls: modelResponse.toolCalls,
        nextIndex: 0,
        results: [],
        approvedIndices: new Set(),
        preamble: modelResponse.text || undefined,
      };
      this.history.push({ role: 'assistant', text: modelResponse.text, toolCalls: modelResponse.toolCalls });
      // Persist the complete proposal before reads, workers, shell, or file writes.
      await this.checkpoint();
      const outcome = await this.executeBatch(ctx);
      if (outcome) return outcome;
    }
  }

  private validTokenCount(value: number | undefined): number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
  }

  private assessCall(call: ToolCall): CallAssessment {
    const tool = this.toolMap.get(call.name);
    if (!tool) {
      return { result: this.failedResult(call, `Unknown tool "${call.name}". Available tools: ${Array.from(this.toolMap.keys()).join(', ')}.`) };
    }
    const argumentError = call.argumentError ?? validateToolArguments(tool, call.args);
    if (argumentError) return { result: this.failedResult(call, `Invalid arguments for "${call.name}": ${argumentError}`) };
    try {
      const verdict = this.options.policyGate.evaluate(tool, call);
      const risk = typeof tool.risk === 'function' ? tool.risk(call.args) : tool.risk;
      return { tool, verdict, risk };
    } catch (error) {
      return { result: this.failedResult(call, `Tool policy failed: ${error instanceof Error ? error.message : String(error)}`) };
    }
  }

  private failedResult(call: ToolCall, output: string): ToolResult {
    return { toolCallId: call.id, name: call.name, ok: false, output };
  }

  private appendBatchResults(batch: ToolBatch, results: ToolResult[]): void {
    if (results.length === 0) return;
    batch.results.push(...results);
    if (!batch.resultMessage) {
      batch.resultMessage = { role: 'tool', results: batch.results };
      this.history.push(batch.resultMessage);
    }
  }

  private finishUnexecutedBatch(reason: string): void {
    const batch = this.pendingBatch;
    if (!batch) return;
    const results = batch.calls.slice(batch.nextIndex).map((call) => this.failedResult(call, reason));
    batch.nextIndex = batch.calls.length;
    this.appendBatchResults(batch, results);
    for (const result of results) this.emitEvent({ type: 'tool_end', result });
  }

  /** Mutations and approval prompts are ordering barriers; only adjacent reads may overlap. */
  private async executeBatch(ctx: ToolExecutionContext): Promise<CoordinatorTurnOutcome | undefined> {
    const batch = this.pendingBatch!;
    while (batch.nextIndex < batch.calls.length) {
      const stop = this.stopReason(ctx, false);
      if (stop) {
        this.finishUnexecutedBatch(stop);
        await this.checkpoint();
        return this.errorOutcome(stop);
      }
      const index = batch.nextIndex;
      const call = batch.calls[index];
      const assessment = this.assessCall(call);
      if ('result' in assessment || assessment.verdict.decision === 'deny') {
        const result = 'result' in assessment
          ? assessment.result
          : this.failedResult(call, assessment.verdict.decision === 'deny' ? assessment.verdict.reason : 'Not permitted.');
        batch.nextIndex++;
        this.appendBatchResults(batch, [result]);
        this.emitEvent({ type: 'tool_end', result });
        await this.checkpoint();
        continue;
      }

      if (assessment.verdict.decision === 'ask' && !batch.approvedIndices.has(index)) {
        const items: PendingApprovalItem[] = [];
        // Group only adjacent calls that need approval; later reads/writes cannot leap this barrier.
        for (let cursor = index; cursor < batch.calls.length; cursor++) {
          const candidate = this.assessCall(batch.calls[cursor]);
          if ('result' in candidate || candidate.verdict.decision !== 'ask') break;
          items.push({
            toolCall: batch.calls[cursor],
            category: candidate.verdict.category,
            summary: candidate.verdict.summary,
            allowSessionOption: candidate.verdict.allowSessionOption,
          });
        }
        const request: PendingApprovalRequest = { items, completedResults: [...batch.results] };
        this.pendingApproval = request;
        await this.checkpoint();
        const stopped = this.stopReason(ctx, false);
        if (stopped) {
          this.pendingApproval = undefined;
          this.finishUnexecutedBatch(stopped);
          await this.checkpoint();
          return this.errorOutcome(stopped);
        }
        this.emitEvent({ type: 'approval', request });
        return {
          kind: 'awaiting_approval',
          request,
          preamble: batch.preamble,
          providerLabel: this.activeTurn!.providerLabel,
        };
      }

      const indices = [index];
      if (assessment.risk === 'read' && assessment.tool.parallelSafe !== false) {
        for (let cursor = index + 1; cursor < batch.calls.length && indices.length < this.maxParallelReads; cursor++) {
          const candidate = this.assessCall(batch.calls[cursor]);
          if ('result' in candidate || candidate.verdict.decision !== 'allow' || candidate.risk !== 'read' || candidate.tool.parallelSafe === false) break;
          indices.push(cursor);
        }
      }
      const results = await Promise.all(indices.map((cursor) =>
        this.executeSingleTool(batch.calls[cursor], ctx, batch.approvedIndices.has(cursor)),
      ));
      batch.nextIndex += indices.length;
      this.appendBatchResults(batch, results);
      // A completed action is durable before the next mutation or model call starts.
      await this.checkpoint();
    }
    this.pendingBatch = undefined;
    return undefined;
  }

  private async executeSingleTool(call: ToolCall, ctx: ToolExecutionContext, approved: boolean): Promise<ToolResult> {
    const stop = this.stopReason(ctx, false);
    if (stop) {
      const result = this.failedResult(call, stop);
      this.emitEvent({ type: 'tool_end', result });
      return result;
    }
    this.notifyProgress(ctx, `⚙ ${call.name} ${formatCompactArgs(call.args)}`);
    this.emitEvent({ type: 'tool_start', call });
    let result: ToolResult;
    // Observers may request cancellation or switch mode. Recheck immediately before execute.
    const stopped = this.stopReason(ctx, false);
    const assessment = this.assessCall(call);
    if (stopped) {
      result = this.failedResult(call, stopped);
    } else if ('result' in assessment) {
      result = assessment.result;
    } else if (assessment.verdict.decision === 'deny') {
      result = this.failedResult(call, assessment.verdict.reason);
    } else if (assessment.verdict.decision === 'ask' && !approved) {
      result = this.failedResult(call, 'Not executed because permission changed before the tool started.');
    } else {
      this.activeTurn!.toolCallsExecuted++;
      try {
        const output = await assessment.tool.execute(call.args, ctx);
        result = { toolCallId: call.id, name: call.name, ok: output.ok, output: truncateToolOutput(output.output), data: output.data };
      } catch (error) {
        result = this.failedResult(call, `Tool "${call.name}" failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    this.emitEvent({ type: 'tool_end', result });
    return result;
  }

  private emitEvent(event: CoordinatorEvent): void {
    try {
      // Snapshot event payloads so an observer cannot mutate approved arguments or results.
      void Promise.resolve(this.options.onEvent?.(structuredClone(event))).catch(() => {});
    } catch {
      // Streaming/UI/logging listeners are observers, never an execution or permission gate.
    }
  }

  private notifyProgress(ctx: ToolExecutionContext, line: string): void {
    try { ctx.onProgress?.(line); } catch { /* Rendering is observational. */ }
  }

  private async checkpoint(): Promise<void> {
    if (!this.options.onCheckpoint) return;
    try {
      await this.options.onCheckpoint(structuredClone(this.history), this.getSessionUsage());
    } catch (error) {
      throw new CheckpointError(`Session checkpoint failed; stopped before further execution: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private trimHistoryIfNeeded(): void {
    if (this.history.length > this.maxHistoryMessages) {
      this.compactHistory(Math.floor(this.maxHistoryMessages * 0.6));
    }
  }
}

function formatCompactArgs(args: Record<string, unknown>): string {
  const keys = Object.keys(args);
  if (keys.length === 0) return '';
  const summary = keys
    .slice(0, 3)
    .map((k) => {
      const v = args[k];
      const rendered =
        typeof v === 'string'
          ? v.length > 48
            ? `"${v.slice(0, 45)}..."`
            : `"${v}"`
          : Array.isArray(v)
            ? `[${v.length} items]`
            : JSON.stringify(v);
      return `${k}=${rendered}`;
    })
    .join(' ');
  return summary;
}
