import { randomUUID } from 'node:crypto';
import type { AgentRole, TaskType } from '@taskforge/shared';
import { CostRepository, type TaskForgeDatabase } from '@taskforge/persistence';
import { PerformanceEngine } from '@taskforge/telemetry';
import type {
  AgentRuntimeSignals,
  AgentTelemetryProvider,
  AgentWindowLoad,
} from '@taskforge/router';
import type { CoordinatorSessionUsage } from './types.js';

function ensureGlobalUsageTable(db: TaskForgeDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS global_agent_usage (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      repo_root TEXT NOT NULL,
      source TEXT NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      cached_input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      effective_tokens INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_global_agent_usage_agent_time
      ON global_agent_usage(agent_id, created_at);
  `);
}

export function recordGlobalAgentUsage(
  globalDb: TaskForgeDatabase,
  entry: {
    agentId: string;
    repoRoot: string;
    source: 'readonly' | 'worktree';
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    totalTokens: number;
    durationMs: number;
  },
): void {
  try {
    ensureGlobalUsageTable(globalDb);
    const fresh = Math.max(0, entry.totalTokens - entry.cachedInputTokens);
    const effective = fresh + Math.round(entry.cachedInputTokens * 0.1);
    const nowIso = new Date().toISOString();
    globalDb
      .prepare(
        `INSERT INTO global_agent_usage (
          id, agent_id, repo_root, source, input_tokens, cached_input_tokens,
          output_tokens, total_tokens, effective_tokens, duration_ms, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `gau-${randomUUID().slice(0, 12)}`,
        entry.agentId,
        entry.repoRoot,
        entry.source,
        entry.inputTokens,
        entry.cachedInputTokens,
        entry.outputTokens,
        entry.totalTokens,
        effective,
        entry.durationMs,
        nowIso,
      );
    // Keep the global rolling table lean (retain 48h of recent samples).
    const pruneBefore = new Date(Date.now() - 48 * 3_600_000).toISOString();
    globalDb.prepare('DELETE FROM global_agent_usage WHERE created_at < ?').run(pruneBefore);
  } catch {
    // Best-effort global telemetry mirroring.
  }
}

export function getGlobalRecentAgentUsage(
  globalDb: TaskForgeDatabase,
  windowMs = 4 * 3_600_000,
): Map<string, AgentWindowLoad> {
  const out = new Map<string, AgentWindowLoad>();
  try {
    ensureGlobalUsageTable(globalDb);
    const cutoffIso = new Date(Date.now() - Math.max(60_000, windowMs)).toISOString();
    const rows = globalDb
      .prepare(
        `SELECT
          agent_id,
          COUNT(*) as dispatches,
          COALESCE(SUM(total_tokens), 0) as total_tokens,
          COALESCE(SUM(effective_tokens), 0) as effective_tokens
        FROM global_agent_usage
        WHERE created_at >= ?
        GROUP BY agent_id`,
      )
      .all(cutoffIso) as Array<{
      agent_id: string;
      dispatches: number;
      total_tokens: number;
      effective_tokens: number;
    }>;
    for (const r of rows) {
      out.set(r.agent_id, {
        dispatches: Number(r.dispatches) || 0,
        totalTokens: Number(r.total_tokens) || 0,
        effectiveTokens: Number(r.effective_tokens) || 0,
      });
    }
  } catch {
    // Ignore global DB errors.
  }
  return out;
}

export type HealthSeverity = 'ok' | 'warn' | 'high';

export interface WorkerExecutionSample {
  agentId: string;
  agentName?: string;
  source: 'readonly' | 'worktree';
  label: string;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  durationMs?: number;
  reworkCount?: number;
  budgetRatio?: number;
}

export interface AgentUsageSummary {
  agentId: string;
  dispatches: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  durationMs: number;
}

export interface WorkerSessionUsage {
  dispatches: number;
  worktreeRuns: number;
  readonlyBatches: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  durationMs: number;
  peakSingleTaskTokens: number;
  maxBudgetRatio: number;
  byAgent: AgentUsageSummary[];
}

export interface SessionHealthAssessment {
  severity: HealthSeverity;
  side: 'api' | 'agents';
  message?: string;
}

export interface SessionHealthThresholds {
  apiWarnInputTokens: number;
  apiHighInputTokens: number;
  apiWarnHistoryMessages: number;
  apiHighHistoryMessages: number;
  apiWarnTurns: number;
  apiHighTurns: number;
  workerTaskWarnTokens: number;
  workerTaskWarnDurationMs: number;
  workerSessionWarnTokens: number;
  workerSessionHighTokens: number;
  workerSessionWarnDispatches: number;
  workerSessionHighDispatches: number;
  workerSessionWarnDurationMs: number;
  workerSessionHighDurationMs: number;
  workerBudgetWarnRatio: number;
  workerBudgetHighRatio: number;
}

export const DEFAULT_SESSION_HEALTH_THRESHOLDS: SessionHealthThresholds = {
  apiWarnInputTokens: 35_000,
  apiHighInputTokens: 70_000,
  apiWarnHistoryMessages: 20,
  apiHighHistoryMessages: 34,
  apiWarnTurns: 12,
  apiHighTurns: 22,
  workerTaskWarnTokens: 120_000,
  workerTaskWarnDurationMs: 120_000,
  workerSessionWarnTokens: 300_000,
  workerSessionHighTokens: 700_000,
  workerSessionWarnDispatches: 8,
  workerSessionHighDispatches: 16,
  workerSessionWarnDurationMs: 10 * 60_000,
  workerSessionHighDurationMs: 20 * 60_000,
  workerBudgetWarnRatio: 0.6,
  workerBudgetHighRatio: 0.85,
};

function fmtK(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

function severityRank(s: HealthSeverity): number {
  return s === 'high' ? 2 : s === 'warn' ? 1 : 0;
}

/**
 * Tracks both Coordinator API context growth and coding-agent (worker) session load,
 * producing proactive, de-duplicated warnings when either side grows too long.
 */
export class SessionHealthMonitor {
  private readonly thresholds: SessionHealthThresholds;
  private readonly agents = new Map<string, AgentUsageSummary>();
  private dispatches = 0;
  private worktreeRuns = 0;
  private readonlyBatches = 0;
  private inputTokens = 0;
  private cachedInputTokens = 0;
  private outputTokens = 0;
  private totalTokens = 0;
  private durationMs = 0;
  private peakSingleTaskTokens = 0;
  private maxBudgetRatio = 0;

  private lastNotifiedApiLevel: HealthSeverity = 'ok';
  private lastNotifiedApiTurn = 0;
  private lastNotifiedWorkerLevel: HealthSeverity = 'ok';
  private lastNotifiedWorkerDispatches = 0;
  private readonly onWorkerSample?: (sample: {
    agentId: string;
    source: 'readonly' | 'worktree';
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    totalTokens: number;
    durationMs: number;
  }) => void;

  constructor(
    thresholds: Partial<SessionHealthThresholds> = {},
    options: {
      onWorkerSample?: (sample: {
        agentId: string;
        source: 'readonly' | 'worktree';
        inputTokens: number;
        cachedInputTokens: number;
        outputTokens: number;
        totalTokens: number;
        durationMs: number;
      }) => void;
    } = {},
  ) {
    this.thresholds = { ...DEFAULT_SESSION_HEALTH_THRESHOLDS, ...thresholds };
    this.onWorkerSample = options.onWorkerSample;
  }

  /** Resets API-side alert watermark (called after `/compact` or `/clear`). */
  resetApiAlerts(): void {
    this.lastNotifiedApiLevel = 'ok';
    this.lastNotifiedApiTurn = 0;
  }

  /** Resets all worker usage counters and alert watermarks (called on `/clear`). */
  resetAll(): void {
    this.resetApiAlerts();
    this.agents.clear();
    this.dispatches = 0;
    this.worktreeRuns = 0;
    this.readonlyBatches = 0;
    this.inputTokens = 0;
    this.cachedInputTokens = 0;
    this.outputTokens = 0;
    this.totalTokens = 0;
    this.durationMs = 0;
    this.peakSingleTaskTokens = 0;
    this.maxBudgetRatio = 0;
    this.lastNotifiedWorkerLevel = 'ok';
    this.lastNotifiedWorkerDispatches = 0;
  }

  recordReadonlyBatch(): void {
    this.readonlyBatches++;
  }

  recordWorktreeRun(budgetRatio?: number): void {
    this.worktreeRuns++;
    if (typeof budgetRatio === 'number' && Number.isFinite(budgetRatio)) {
      this.maxBudgetRatio = Math.max(this.maxBudgetRatio, budgetRatio);
    }
  }

  /**
   * Records a single worker execution sample and returns an immediate inline warning
   * if that individual task/agent call was unusually heavy.
   */
  recordWorkerExecution(sample: WorkerExecutionSample): string | undefined {
    const input = sample.inputTokens ?? 0;
    const cached = sample.cachedInputTokens ?? 0;
    const output = sample.outputTokens ?? 0;
    const total = sample.totalTokens ?? input + output;
    const dur = sample.durationMs ?? 0;

    this.dispatches++;
    this.inputTokens += input;
    this.cachedInputTokens += cached;
    this.outputTokens += output;
    this.totalTokens += total;
    this.durationMs += dur;
    if (total > this.peakSingleTaskTokens) this.peakSingleTaskTokens = total;
    if (typeof sample.budgetRatio === 'number' && Number.isFinite(sample.budgetRatio)) {
      this.maxBudgetRatio = Math.max(this.maxBudgetRatio, sample.budgetRatio);
    }

    const prev = this.agents.get(sample.agentId) ?? {
      agentId: sample.agentId,
      dispatches: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      durationMs: 0,
    };
    prev.dispatches++;
    prev.inputTokens += input;
    prev.cachedInputTokens += cached;
    prev.outputTokens += output;
    prev.totalTokens += total;
    prev.durationMs += dur;
    this.agents.set(sample.agentId, prev);

    this.onWorkerSample?.({
      agentId: sample.agentId,
      source: sample.source,
      inputTokens: input,
      cachedInputTokens: cached,
      outputTokens: output,
      totalTokens: total,
      durationMs: dur,
    });

    const heavyTokens = total >= this.thresholds.workerTaskWarnTokens;
    const heavyDuration = dur >= this.thresholds.workerTaskWarnDurationMs;
    const heavyRework = (sample.reworkCount ?? 0) >= 2;

    if (heavyTokens || heavyDuration || heavyRework) {
      const reasons: string[] = [];
      if (total > 0) reasons.push(`~${fmtK(total)} tokens`);
      if (dur > 0) reasons.push(`${(dur / 1000).toFixed(0)}s`);
      if (heavyRework) reasons.push(`${sample.reworkCount} retrabalhos`);
      return `⚠ [Agente:${sample.agentId}] Execução longa/pesada em "${sample.label}" (${reasons.join(' · ')}) — considere quebrar em escopos menores para poupar cota e tempo.`;
    }
    return undefined;
  }

  getWorkerUsage(): WorkerSessionUsage {
    return {
      dispatches: this.dispatches,
      worktreeRuns: this.worktreeRuns,
      readonlyBatches: this.readonlyBatches,
      inputTokens: this.inputTokens,
      cachedInputTokens: this.cachedInputTokens,
      outputTokens: this.outputTokens,
      totalTokens: this.totalTokens,
      durationMs: this.durationMs,
      peakSingleTaskTokens: this.peakSingleTaskTokens,
      maxBudgetRatio: this.maxBudgetRatio,
      byAgent: [...this.agents.values()].sort((a, b) => b.totalTokens - a.totalTokens || b.dispatches - a.dispatches),
    };
  }

  assessApiHealth(usage: CoordinatorSessionUsage, historyMessages: number): SessionHealthAssessment {
    const t = this.thresholds;
    const ctxTokens = usage.lastInputTokens ?? 0;
    const activeTurns = usage.turnsSinceCompact ?? usage.modelTurns;
    const isHigh =
      ctxTokens >= t.apiHighInputTokens ||
      historyMessages >= t.apiHighHistoryMessages ||
      activeTurns >= t.apiHighTurns;
    const isWarn =
      ctxTokens >= t.apiWarnInputTokens ||
      historyMessages >= t.apiWarnHistoryMessages ||
      activeTurns >= t.apiWarnTurns;

    const severity: HealthSeverity = isHigh ? 'high' : isWarn ? 'warn' : 'ok';
    if (severity === 'ok') return { severity: 'ok', side: 'api' };

    const cachePct =
      usage.inputTokens > 0 ? Math.round((usage.cachedInputTokens / usage.inputTokens) * 100) : 0;
    const details = [
      ctxTokens > 0 ? `~${fmtK(ctxTokens)} tokens/turno` : '',
      `${historyMessages} msgs`,
      `${activeTurns} chamadas`,
      usage.inputTokens > 0 ? `cache ${cachePct}%` : '',
    ]
      .filter(Boolean)
      .join(' · ');

    const message =
      severity === 'high'
        ? `⚠ [API] Sessão muito longa (${details}). Recomendo rodar /compact ou /clear agora — contextos muito extensos aumentam custo e podem reduzir precisão.`
        : `⚠ [API] Sessão ficando longa (${details}). Considere rodar /compact (ou /clear ao mudar de milestone) para economizar tokens e manter a qualidade.`;

    return { severity, side: 'api', message };
  }

  assessWorkerHealth(): SessionHealthAssessment {
    const t = this.thresholds;
    const u = this.getWorkerUsage();
    const isHigh =
      u.totalTokens >= t.workerSessionHighTokens ||
      u.dispatches >= t.workerSessionHighDispatches ||
      u.durationMs >= t.workerSessionHighDurationMs ||
      u.maxBudgetRatio >= t.workerBudgetHighRatio;
    const isWarn =
      u.totalTokens >= t.workerSessionWarnTokens ||
      u.dispatches >= t.workerSessionWarnDispatches ||
      u.durationMs >= t.workerSessionWarnDurationMs ||
      u.maxBudgetRatio >= t.workerBudgetWarnRatio;

    const severity: HealthSeverity = isHigh ? 'high' : isWarn ? 'warn' : 'ok';
    if (severity === 'ok') return { severity: 'ok', side: 'agents' };

    const breakdown = u.byAgent
      .slice(0, 4)
      .map((a) =>
        a.totalTokens > 0
          ? `${a.agentId}: ${fmtK(a.totalTokens)} (${a.dispatches}x)`
          : `${a.agentId}: ${a.dispatches}x`,
      )
      .join(', ');
    const details = [
      `${u.dispatches} execuções`,
      u.totalTokens > 0 ? `~${fmtK(u.totalTokens)} tokens` : '',
      u.durationMs >= 60_000 ? `${(u.durationMs / 60_000).toFixed(1)} min` : '',
      u.maxBudgetRatio >= t.workerBudgetWarnRatio ? `${Math.round(u.maxBudgetRatio * 100)}% do budget` : '',
      breakdown ? `[${breakdown}]` : '',
    ]
      .filter(Boolean)
      .join(' · ');

    const message =
      severity === 'high'
        ? `⚠ [Agentes] Sessão dos workers muito longa (${details}). Finalize/commite as entregas atuais e rode /clear antes da próxima milestone para proteger sua cota e evitar retrabalho.`
        : `⚠ [Agentes] Sessão dos workers já está longa (${details}). Boa hora para consolidar/commitar as entregas e iniciar uma nova sessão (/clear) ao trocar de etapa.`;

    return { severity, side: 'agents', message };
  }

  /**
   * Returns any newly crossed or periodic reminder warnings for BOTH API and Agents sides,
   * avoiding spam on every single turn.
   */
  collectNewWarnings(usage: CoordinatorSessionUsage, historyMessages: number): string[] {
    const out: string[] = [];

    const api = this.assessApiHealth(usage, historyMessages);
    if (api.severity !== 'ok' && api.message) {
      const crossedUp = severityRank(api.severity) > severityRank(this.lastNotifiedApiLevel);
      const periodicHighReminder =
        api.severity === 'high' && usage.modelTurns - this.lastNotifiedApiTurn >= 8;
      if (crossedUp || periodicHighReminder) {
        out.push(api.message);
        this.lastNotifiedApiLevel = api.severity;
        this.lastNotifiedApiTurn = usage.modelTurns;
      }
    }

    const workers = this.assessWorkerHealth();
    if (workers.severity !== 'ok' && workers.message) {
      const crossedUp = severityRank(workers.severity) > severityRank(this.lastNotifiedWorkerLevel);
      const periodicHighReminder =
        workers.severity === 'high' && this.dispatches - this.lastNotifiedWorkerDispatches >= 6;
      if (crossedUp || periodicHighReminder) {
        out.push(workers.message);
        this.lastNotifiedWorkerLevel = workers.severity;
        this.lastNotifiedWorkerDispatches = this.dispatches;
      }
    }

    return out;
  }
}

/**
 * Combines 4-hour cross-project `global_agent_usage` (in `~/.taskforge/state.db`) +
 * local repo `cost_tracking` telemetry + live in-session worker usage + historical
 * `PerformanceEngine` stats into an `AgentTelemetryProvider` for the Smart Agent Router.
 */
export function createSmartTelemetryProvider(
  getDb: () => TaskForgeDatabase,
  healthMonitor?: SessionHealthMonitor,
  windowMs = 4 * 3_600_000,
  getGlobalDb?: () => TaskForgeDatabase | undefined,
): AgentTelemetryProvider & {
  getRecentLoads: () => Map<string, AgentWindowLoad>;
} {
  const mergeLoad = (loads: Map<string, AgentWindowLoad>, agentId: string, incoming: AgentWindowLoad) => {
    const existing = loads.get(agentId);
    if (!existing) {
      loads.set(agentId, { ...incoming });
    } else {
      existing.dispatches = Math.max(existing.dispatches, incoming.dispatches);
      existing.totalTokens = Math.max(existing.totalTokens, incoming.totalTokens);
      existing.effectiveTokens = Math.max(existing.effectiveTokens, incoming.effectiveTokens);
      if (incoming.totalCostUsd !== undefined) {
        existing.totalCostUsd = Math.max(existing.totalCostUsd ?? 0, incoming.totalCostUsd);
      }
    }
  };

  const getRecentLoads = (): Map<string, AgentWindowLoad> => {
    const loads = new Map<string, AgentWindowLoad>();

    // 1. Cross-project global rolling usage (sums across all repos in ~/.taskforge/state.db)
    const globalDb = getGlobalDb?.();
    if (globalDb) {
      for (const [agentId, row] of getGlobalRecentAgentUsage(globalDb, windowMs).entries()) {
        mergeLoad(loads, agentId, row);
      }
    }

    // 2. Local repo cost_tracking fallback/merge
    try {
      const costRepo = new CostRepository(getDb());
      for (const row of costRepo.getRecentUsageByAgent(windowMs)) {
        mergeLoad(loads, row.agentId, {
          dispatches: row.dispatches,
          totalTokens: row.totalTokens,
          effectiveTokens: row.effectiveTokens,
          totalCostUsd: row.totalCostUsd,
        });
      }
    } catch {
      // Best-effort DB lookup.
    }

    // 3. Live in-session worker usage
    if (healthMonitor) {
      for (const agent of healthMonitor.getWorkerUsage().byAgent) {
        const fresh = Math.max(0, agent.totalTokens - agent.cachedInputTokens);
        const sessionEff = fresh + Math.round(agent.cachedInputTokens * 0.1);
        mergeLoad(loads, agent.agentId, {
          dispatches: agent.dispatches,
          totalTokens: agent.totalTokens,
          effectiveTokens: sessionEff,
        });
      }
    }
    return loads;
  };

  return {
    getRecentLoads,
    getSignals(agentId: string, role: AgentRole, taskType: TaskType = 'implementation'): AgentRuntimeSignals {
      const loads = getRecentLoads();
      let history: AgentRuntimeSignals['history'];
      try {
        const perf = new PerformanceEngine(getDb());
        const stats = perf.getAgentStats({ agentId, role, taskType });
        if (stats.sampleSize > 0) {
          history = {
            sampleSize: stats.sampleSize,
            successRate: stats.successRate,
            firstPassRate: stats.firstPassRate,
            averageDurationMs: stats.averageDurationMs,
            reworkRate: stats.reworkRate,
            costPerSuccessfulTask: stats.costPerSuccessfulTask,
          };
        }
      } catch {
        // Ignore when DB schema is minimal/unavailable.
      }
      return {
        agentId,
        recentLoad: loads.get(agentId),
        history,
      };
    },
  };
}
