import type { AgentRole, TaskType } from '@taskforge/shared';
import { CostRepository, type TaskForgeDatabase } from '@taskforge/persistence';
import { PerformanceEngine } from '@taskforge/telemetry';
import type {
  AgentRuntimeSignals,
  AgentTelemetryProvider,
  AgentWindowLoad,
} from '@taskforge/router';
import type { CoordinatorSessionUsage } from './types.js';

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

  constructor(thresholds: Partial<SessionHealthThresholds> = {}) {
    this.thresholds = { ...DEFAULT_SESSION_HEALTH_THRESHOLDS, ...thresholds };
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
 * Combines 4-hour persistent `cost_tracking` telemetry + live in-session worker usage
 * + historical `PerformanceEngine` stats into an `AgentTelemetryProvider` for the
 * Smart Agent Router (zero API cost).
 */
export function createSmartTelemetryProvider(
  getDb: () => TaskForgeDatabase,
  healthMonitor?: SessionHealthMonitor,
  windowMs = 4 * 3_600_000,
): AgentTelemetryProvider & {
  getRecentLoads: () => Map<string, AgentWindowLoad>;
} {
  const getRecentLoads = (): Map<string, AgentWindowLoad> => {
    const loads = new Map<string, AgentWindowLoad>();
    try {
      const costRepo = new CostRepository(getDb());
      for (const row of costRepo.getRecentUsageByAgent(windowMs)) {
        loads.set(row.agentId, {
          dispatches: row.dispatches,
          totalTokens: row.totalTokens,
          effectiveTokens: row.effectiveTokens,
          totalCostUsd: row.totalCostUsd,
        });
      }
    } catch {
      // Best-effort DB lookup.
    }

    if (healthMonitor) {
      for (const agent of healthMonitor.getWorkerUsage().byAgent) {
        const fresh = Math.max(0, agent.totalTokens - agent.cachedInputTokens);
        const sessionEff = fresh + Math.round(agent.cachedInputTokens * 0.1);
        const existing = loads.get(agent.agentId);
        if (!existing) {
          loads.set(agent.agentId, {
            dispatches: agent.dispatches,
            totalTokens: agent.totalTokens,
            effectiveTokens: sessionEff,
          });
        } else {
          // Avoid double-counting worktree runs already persisted in DB; take the higher observed load.
          existing.dispatches = Math.max(existing.dispatches, agent.dispatches);
          existing.totalTokens = Math.max(existing.totalTokens, agent.totalTokens);
          existing.effectiveTokens = Math.max(existing.effectiveTokens, sessionEff);
        }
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
