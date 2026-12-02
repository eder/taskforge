import type {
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
} from './types.js';
import type { PolicyGate } from './policy-gate.js';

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
  maxHistoryMessages?: number;
}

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
  private readonly maxHistoryMessages: number;
  private pendingApproval?: PendingApprovalRequest;
  private pendingTurnsSoFar = 0;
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
    this.maxHistoryMessages = options.maxHistoryMessages ?? 48;
  }

  getHistory(): readonly CoordinatorMessage[] {
    return this.history;
  }

  getSessionUsage(): CoordinatorSessionUsage {
    return { ...this.usage };
  }

  restoreHistory(messages: readonly CoordinatorMessage[]): void {
    this.history.length = 0;
    this.pendingApproval = undefined;
    this.pendingTurnsSoFar = 0;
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
    this.pendingTurnsSoFar = 0;
    this.usage.modelTurns = 0;
    this.usage.turnsSinceCompact = 0;
    this.usage.inputTokens = 0;
    this.usage.cachedInputTokens = 0;
    this.usage.outputTokens = 0;
    this.usage.totalTokens = 0;
    this.usage.lastInputTokens = 0;
    this.usage.peakInputTokens = 0;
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
    const results: ToolResult[] = [
      ...this.pendingApproval.completedResults,
      ...this.pendingApproval.items.map((item) => ({
        toolCallId: item.toolCall.id,
        name: item.toolCall.name,
        ok: false,
        output: reason,
      })),
    ];
    this.history.push({ role: 'tool', results });
    this.pendingApproval = undefined;
    this.pendingTurnsSoFar = 0;
  }

  async runUserTurn(userText: string, ctx: ToolExecutionContext): Promise<CoordinatorTurnOutcome> {
    if (this.pendingApproval) {
      this.cancelPendingApproval('Superseded by a new user message.');
    }
    const autoCompactTokens =
      this.options.autoCompactInputTokens ?? DEFAULT_AUTO_COMPACT_INPUT_TOKENS;
    const needsAutoCompact =
      this.history.length >= this.maxHistoryMessages ||
      (this.usage.lastInputTokens >= autoCompactTokens && this.history.length > 10);
    if (needsAutoCompact) {
      const compactRes = await this.smartCompactHistory(8);
      if (compactRes.removed > 0) {
        ctx.onProgress?.(
          `⚡ Auto-compacted ${compactRes.removed} older message(s) into a concise summary (${compactRes.remaining} kept) to save tokens.`,
        );
        this.options.onAutoCompacted?.(compactRes);
      }
    }

    const dynamicCtx = this.options.buildDynamicContext
      ? (await this.options.buildDynamicContext()).trim()
      : '';
    const enrichedUserText = dynamicCtx ? `${userText}\n\n${dynamicCtx}` : userText;
    this.history.push({ role: 'user', text: enrichedUserText });
    this.trimHistoryIfNeeded();
    return this.continueLoop(ctx, 0);
  }

  async resolveApproval(
    decision: 'allow' | 'allow_session' | 'deny',
    ctx: ToolExecutionContext,
  ): Promise<CoordinatorTurnOutcome> {
    const pending = this.pendingApproval;
    if (!pending) {
      return { kind: 'error', message: 'No pending tool approval to resolve.' };
    }
    this.pendingApproval = undefined;

    if (decision === 'deny') {
      const results: ToolResult[] = [
        ...pending.completedResults,
        ...pending.items.map((item) => ({
          toolCallId: item.toolCall.id,
          name: item.toolCall.name,
          ok: false,
          output: 'User declined this action.',
        })),
      ];
      this.history.push({ role: 'tool', results });
      const turns = this.pendingTurnsSoFar;
      this.pendingTurnsSoFar = 0;
      return this.continueLoop(ctx, turns);
    }

    if (decision === 'allow_session') {
      for (const item of pending.items) {
        if (item.allowSessionOption) {
          this.options.policyGate.allowCategoryForSession(item.category);
        }
      }
    }

    const results: ToolResult[] = [...pending.completedResults];
    let executed = results.length;
    for (const item of pending.items) {
      const res = await this.executeSingleTool(item.toolCall, ctx);
      results.push(res);
      executed++;
    }

    this.history.push({ role: 'tool', results });
    const turns = this.pendingTurnsSoFar + executed;
    this.pendingTurnsSoFar = 0;
    return this.continueLoop(ctx, turns);
  }

  private async continueLoop(
    ctx: ToolExecutionContext,
    toolCallsExecuted: number,
  ): Promise<CoordinatorTurnOutcome> {
    let executed = toolCallsExecuted;
    let lastProviderLabel = 'Coordinator';
    let autoNudges = 0;
    const maxAutoNudges = 2;

    for (let step = 0; step < this.maxToolTurns; step++) {
      if (ctx.abortSignal?.aborted) {
        return { kind: 'error', message: 'Aborted by user.', providerLabel: lastProviderLabel };
      }

      const systemPrompt = await this.options.buildSystemPrompt();
      let modelResponse;
      try {
        modelResponse = await this.options.modelClient.generateTurn({
          systemPrompt,
          messages: buildCompressedMessages(this.history),
          tools: Array.from(this.toolMap.values()),
          cacheKey: this.options.cacheKey,
          onTextDelta: ctx.onTextDelta,
          abortSignal: ctx.abortSignal,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { kind: 'error', message, providerLabel: lastProviderLabel };
      }

      lastProviderLabel = modelResponse.providerLabel;
      this.usage.modelTurns++;
      this.usage.turnsSinceCompact++;
      this.usage.lastProviderLabel = lastProviderLabel;
      if (modelResponse.usage) {
        const turnInput = modelResponse.usage.inputTokens ?? 0;
        this.usage.inputTokens += turnInput;
        this.usage.cachedInputTokens += modelResponse.usage.cachedInputTokens ?? 0;
        this.usage.outputTokens += modelResponse.usage.outputTokens ?? 0;
        this.usage.totalTokens +=
          modelResponse.usage.totalTokens ??
          turnInput + (modelResponse.usage.outputTokens ?? 0);
        if (turnInput > 0) {
          this.usage.lastInputTokens = turnInput;
          if (turnInput > this.usage.peakInputTokens) {
            this.usage.peakInputTokens = turnInput;
          }
        }
      }

      if (modelResponse.toolCalls.length === 0) {
        const finalText = modelResponse.text || '(no response)';
        this.history.push({ role: 'assistant', text: finalText });

        // In auto-approve mode (`tf -y`), don't bounce back to the user when the model
        // pauses to ask "Deseja que eu faça isso?" — nudge it to execute autonomously!
        if (
          this.options.isAutoApprove?.() &&
          autoNudges < maxAutoNudges &&
          step + 1 < this.maxToolTurns &&
          looksLikeRedundantPermissionQuestion(finalText)
        ) {
          autoNudges++;
          ctx.onProgress?.(`⚡ Auto-approve active: continuing autonomously without asking permission (${autoNudges}/${maxAutoNudges})...`);
          this.history.push({
            role: 'user',
            text:
              '[AUTO-APPROVE ACTIVE] Do NOT ask for permission ("Deseja que eu faça isso?" / "Como prefere proceder?"). ' +
              'Execute the concrete next step you just proposed right now using your tools, verify it, and only stop when the work is finished or genuinely blocked by missing human-only credentials.',
          });
          continue;
        }

        return {
          kind: 'message',
          text: finalText,
          toolCallsExecuted: executed,
          providerLabel: lastProviderLabel,
        };
      }

      this.history.push({
        role: 'assistant',
        text: modelResponse.text,
        toolCalls: modelResponse.toolCalls,
      });

      const indexedResults = new Map<number, ToolResult>();
      const needsApproval: PendingApprovalItem[] = [];
      const parallelReadCalls: Array<{ index: number; call: ToolCall }> = [];
      const sequentialMutatingCalls: Array<{ index: number; call: ToolCall }> = [];

      for (let i = 0; i < modelResponse.toolCalls.length; i++) {
        const call = modelResponse.toolCalls[i];
        const tool = this.toolMap.get(call.name);
        if (!tool) {
          indexedResults.set(i, {
            toolCallId: call.id,
            name: call.name,
            ok: false,
            output: `Unknown tool "${call.name}". Available tools: ${Array.from(this.toolMap.keys()).join(', ')}.`,
          });
          continue;
        }

        const verdict = this.options.policyGate.evaluate(tool, call);
        if (verdict.decision === 'deny') {
          indexedResults.set(i, {
            toolCallId: call.id,
            name: call.name,
            ok: false,
            output: verdict.reason,
          });
          continue;
        }

        if (verdict.decision === 'ask') {
          needsApproval.push({
            toolCall: call,
            category: verdict.category,
            summary: verdict.summary,
            allowSessionOption: verdict.allowSessionOption,
          });
          continue;
        }

        const effectiveRisk = typeof tool.risk === 'function' ? tool.risk(call.args) : tool.risk;
        if (effectiveRisk === 'read') {
          parallelReadCalls.push({ index: i, call });
        } else {
          sequentialMutatingCalls.push({ index: i, call });
        }
      }

      // Execute all approved read-only tools concurrently for 2x-4x faster context gathering!
      if (parallelReadCalls.length > 0) {
        const readOutcomes = await Promise.all(
          parallelReadCalls.map(async ({ index, call }) => ({
            index,
            result: await this.executeSingleTool(call, ctx),
          })),
        );
        for (const { index, result } of readOutcomes) {
          indexedResults.set(index, result);
          executed++;
        }
      }

      // Keep auto-approved mutating tools sequential to avoid file/git race conditions.
      for (const { index, call } of sequentialMutatingCalls) {
        const result = await this.executeSingleTool(call, ctx);
        indexedResults.set(index, result);
        executed++;
      }

      const completedResults = [...indexedResults.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, res]) => res);

      if (needsApproval.length > 0) {
        const request: PendingApprovalRequest = {
          items: needsApproval,
          completedResults,
        };
        this.pendingApproval = request;
        this.pendingTurnsSoFar = executed;
        return {
          kind: 'awaiting_approval',
          request,
          preamble: modelResponse.text || undefined,
          providerLabel: lastProviderLabel,
        };
      }

      this.history.push({ role: 'tool', results: completedResults });
    }

    return {
      kind: 'error',
      message: `Stopped after ${this.maxToolTurns} consecutive tool turns to avoid an infinite loop. Ask me to continue if more work is needed.`,
      providerLabel: lastProviderLabel,
    };
  }

  private async executeSingleTool(call: ToolCall, ctx: ToolExecutionContext): Promise<ToolResult> {
    const tool = this.toolMap.get(call.name);
    if (!tool) {
      return {
        toolCallId: call.id,
        name: call.name,
        ok: false,
        output: `Unknown tool "${call.name}".`,
      };
    }

    ctx.onProgress?.(`⚙ ${call.name} ${formatCompactArgs(call.args)}`);
    try {
      const output = await tool.execute(call.args, ctx);
      return {
        toolCallId: call.id,
        name: call.name,
        ok: output.ok,
        output: truncateToolOutput(output.output),
        data: output.data,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        toolCallId: call.id,
        name: call.name,
        ok: false,
        output: `Tool "${call.name}" failed: ${msg}`,
      };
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
