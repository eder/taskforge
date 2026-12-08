/**
 * Core contracts for TaskForge v2 — Agentic Coordinator + Deterministic Tool Engine.
 *
 * Design invariant (CLAUDE.md):
 *   "Model output may propose; deterministic code controls permissions,
 *    processes, Git state and verification."
 */

export type AgentMode = 'plan' | 'code';

export type ToolRiskLevel = 'read' | 'confirm';

export type ToolApprovalCategory = 'shell' | 'file_write' | 'worktree_run' | 'delivery';

export interface ToolJsonSchemaProperty {
  type: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object';
  description?: string;
  enum?: string[];
  items?: ToolJsonSchemaProperty;
  properties?: Record<string, ToolJsonSchemaProperty>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface ToolJsonSchema {
  type: 'object';
  properties: Record<string, ToolJsonSchemaProperty>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  /** A provider returned malformed arguments; preserve the call for a recoverable tool error. */
  argumentError?: string;
  /** Optional provider-specific opaque token (e.g. Gemini thoughtSignature) preserved across tool round-trips. */
  providerMeta?: Record<string, unknown>;
}

export interface ToolExecutionOutput {
  ok: boolean;
  output: string;
  data?: Record<string, unknown>;
}

export interface ToolResult extends ToolExecutionOutput {
  toolCallId: string;
  name: string;
}

export type CoordinatorMessage =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string; toolCalls?: ToolCall[] }
  | { role: 'tool'; results: ToolResult[] };

export interface ToolExecutionContext {
  repoRoot: string;
  abortSignal?: AbortSignal;
  onProgress?: (line: string) => void;
  onTextDelta?: (delta: string) => void;
  onRepoStateChanged?: () => Promise<void> | void;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: ToolJsonSchema;
  risk: ToolRiskLevel | ((args: Record<string, unknown>) => ToolRiskLevel);
  approvalCategory?: ToolApprovalCategory;
  /** Set false for reads that must run alone (for example updates to session metadata). */
  parallelSafe?: boolean;
  /** Extra cross-field constraints, checked before policy evaluation and execution. */
  validateArgs?: (args: Record<string, unknown>) => string | undefined;
  /** Optional human-readable summary shown in the single unified approval prompt. */
  summarizeForApproval?: (args: Record<string, unknown>) => string;
  execute(args: Record<string, unknown>, ctx: ToolExecutionContext): Promise<ToolExecutionOutput>;
}

export interface PendingApprovalItem {
  toolCall: ToolCall;
  category: ToolApprovalCategory;
  summary: string;
  allowSessionOption: boolean;
}

export interface PendingApprovalRequest {
  items: PendingApprovalItem[];
  /** Results from the prefix of the model's tool batch completed before this approval barrier. */
  completedResults: ToolResult[];
}

/**
 * Single discriminated state machine for the v2 REPL.
 * Replaces the 11 overlapping `pending*` / `focused*` fields in legacy InteractiveShell.
 */
export type ShellSessionState =
  | { kind: 'idle' }
  | { kind: 'thinking'; abort: AbortController }
  | { kind: 'awaiting_approval'; request: PendingApprovalRequest }
  | { kind: 'running_workers'; label: string; abort: AbortController };

export type CoordinatorTurnOutcome =
  | {
      kind: 'message';
      text: string;
      toolCallsExecuted: number;
      providerLabel: string;
    }
  | {
      kind: 'awaiting_approval';
      request: PendingApprovalRequest;
      preamble?: string;
      providerLabel: string;
    }
  | {
      kind: 'error';
      message: string;
      providerLabel?: string;
    };

export type ReasoningEffort = 'none' | 'low' | 'medium' | 'high';

export interface ModelTurnRequest {
  systemPrompt: string;
  messages: readonly CoordinatorMessage[];
  tools: readonly ToolDefinition[];
  /** Stable per-workspace key passed to providers that support prompt cache routing (e.g. OpenAI prompt_cache_key). */
  cacheKey?: string;
  /** Optional per-turn reasoning effort override for OpenAI reasoning models (`gpt-5*`, `o3*`, `o4*`). */
  reasoningEffort?: ReasoningEffort;
  /** Optional SSE text streaming callback (enables `stream: true` + `include_usage` on OpenAI). */
  onTextDelta?: (delta: string) => void;
  abortSignal?: AbortSignal;
}

export interface ModelTurnResponse {
  text: string;
  toolCalls: ToolCall[];
  providerLabel: string;
  usage?: {
    inputTokens?: number;
    cachedInputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
  };
}

export interface CoordinatorSessionUsage {
  modelTurns: number;
  /** API turns executed since the latest `/compact` or `/clear` (used for live context-length health). */
  turnsSinceCompact: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** Prompt token count of the latest API call (current context window footprint). */
  lastInputTokens: number;
  /** Highest single-call prompt token count seen in this session. */
  peakInputTokens: number;
  lastProviderLabel?: string;
}

/** Observational events; listener failures never grant permission or stop tool execution. */
export type CoordinatorEvent =
  | { type: 'text_delta'; delta: string }
  | { type: 'tool_start'; call: ToolCall }
  | { type: 'tool_end'; result: ToolResult }
  | { type: 'usage'; usage: CoordinatorSessionUsage }
  | { type: 'approval'; request: PendingApprovalRequest };

export interface CoordinatorModelClient {
  readonly id: string;
  describe(): Promise<{ provider: string; model: string; ready: boolean; detail?: string }>;
  generateTurn(request: ModelTurnRequest): Promise<ModelTurnResponse>;
  /** Optional runtime model switch (e.g. `/model gpt-5.4-mini` <-> `/model gpt-5.4`). */
  setModel?(model: string): void;
  /** Optional runtime reasoning-effort switch (`low` | `medium` | `high`) for reasoning models. */
  setReasoningEffort?(effort: ReasoningEffort): void;
  getReasoningEffort?(): ReasoningEffort | undefined;
}
