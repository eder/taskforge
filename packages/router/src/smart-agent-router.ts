import type { AgentRole, TaskType } from '@taskforge/shared';
import { AgentFitScorer } from './agent-fit.js';
import type { RoleRequest } from './router-types.js';

export type TaskDifficulty = 'trivial' | 'low' | 'medium' | 'high';
export type RecommendedEffort = 'low' | 'medium' | 'high';

export interface TaskDifficultyInput {
  title?: string;
  description: string;
  type?: TaskType | string;
  scope?: readonly string[];
  reworkCount?: number;
  readOnly?: boolean;
}

export interface TaskDifficultyAssessment {
  difficulty: TaskDifficulty;
  recommendedEffort: RecommendedEffort;
  reasons: string[];
}

export interface AgentHistoricalPerformance {
  sampleSize: number;
  successRate: number;
  firstPassRate: number;
  averageDurationMs: number;
  reworkRate: number;
  costPerSuccessfulTask: number;
}

export interface AgentWindowLoad {
  dispatches: number;
  totalTokens: number;
  effectiveTokens: number;
  totalCostUsd?: number;
}

export interface AgentRuntimeSignals {
  agentId: string;
  /** Recent token & dispatch load (e.g. last 4 hours + current session). */
  recentLoad?: AgentWindowLoad;
  /** Historical performance for this agent on similar role/taskType. */
  history?: AgentHistoricalPerformance;
  /** Number of tasks already assigned to this agent in the current parallel wave. */
  inWaveAssignments?: number;
}

export interface AgentTelemetryProvider {
  getSignals(agentId: string, role: AgentRole, taskType?: TaskType): AgentRuntimeSignals | undefined;
}

export interface SmartCandidateScore {
  agentId: string;
  totalScore: number;
  fitScore: number;
  difficultyAdjustment: number;
  performanceAdjustment: number;
  quotaPressurePenalty: number;
  waveSpreadPenalty: number;
  pressureLevel: 'low' | 'medium' | 'high';
  reasons: string[];
}

export interface SmartRouteDecision {
  agentId: string;
  difficulty: TaskDifficulty;
  recommendedEffort: RecommendedEffort;
  score: number;
  reason: string;
  ranked: SmartCandidateScore[];
}

const HIGH_DIFFICULTY_RE =
  /\b(architect(?:ure)?|system design|refactor|migrat(?:e|ion)|schema|prisma|database|security|auth(?:entication|orization)?|oauth|jwt|crypt(?:o|ography)|concurren(?:cy|t)|race condition|deadlock|realtime|websocket|webrtc|distributed|state machine|multi-?agent|scheduler|orchestrat|merge conflict|debug complex|root cause)\b/i;

const TRIVIAL_TASK_RE =
  /\b(typo|readme|changelog|comment|doc(?:s|umentation)?|format(?:ting)?|prettier|eslint|lint(?:ing)?|rename|badge|license|gitignore|list files|quick check|status check)\b/i;

/**
 * Deterministically classifies task difficulty (`trivial | low | medium | high`) and
 * recommends the matching reasoning effort tier (`low | medium | high`) with zero API calls.
 */
export function classifyTaskDifficulty(input: TaskDifficultyInput): TaskDifficultyAssessment {
  const text = `${input.title ?? ''} ${input.description}`.trim();
  const type = String(input.type ?? 'implementation').toLowerCase();
  const scope = input.scope ?? [];
  const reworkCount = input.reworkCount ?? 0;
  const reasons: string[] = [];

  if (reworkCount >= 1) {
    reasons.push(`rework #${reworkCount}`);
    return { difficulty: 'high', recommendedEffort: 'high', reasons };
  }

  const broadScope =
    scope.length >= 3 ||
    scope.some((s) => s === '**' || s === '*' || s.includes('apps/**') || s.includes('packages/**'));

  if (input.readOnly || type === 'investigation') {
    if (HIGH_DIFFICULTY_RE.test(text) && text.length > 220) {
      reasons.push('deep architecture/root-cause investigation');
      return { difficulty: 'medium', recommendedEffort: 'medium', reasons };
    }
    if (TRIVIAL_TASK_RE.test(text) || text.length < 100) {
      reasons.push('quick read-only inspection');
      return { difficulty: 'trivial', recommendedEffort: 'low', reasons };
    }
    reasons.push('read-only analysis');
    return { difficulty: 'low', recommendedEffort: 'low', reasons };
  }

  if (type === 'architecture' || HIGH_DIFFICULTY_RE.test(text)) {
    reasons.push(type === 'architecture' ? 'architecture task' : 'high-complexity domain keywords');
    if (broadScope) reasons.push('broad multi-module scope');
    return { difficulty: 'high', recommendedEffort: 'high', reasons };
  }

  if (type === 'refactoring' && (broadScope || text.length > 180)) {
    reasons.push('multi-file refactoring');
    return { difficulty: 'high', recommendedEffort: 'high', reasons };
  }

  if (TRIVIAL_TASK_RE.test(text) && !broadScope && text.length < 180) {
    reasons.push('lightweight doc/lint/config change');
    return { difficulty: 'trivial', recommendedEffort: 'low', reasons };
  }

  if (type === 'testing' && !broadScope) {
    reasons.push('scoped test task');
    return { difficulty: 'low', recommendedEffort: 'low', reasons };
  }

  if (type === 'review') {
    const isComplexReview = HIGH_DIFFICULTY_RE.test(text) || broadScope;
    reasons.push(isComplexReview ? 'complex cross-module review' : 'standard code review');
    return {
      difficulty: isComplexReview ? 'high' : 'medium',
      recommendedEffort: isComplexReview ? 'high' : 'medium',
      reasons,
    };
  }

  if (broadScope && text.length > 260) {
    reasons.push('broad multi-package implementation');
    return { difficulty: 'high', recommendedEffort: 'high', reasons };
  }

  reasons.push('standard scoped implementation');
  return { difficulty: 'medium', recommendedEffort: 'medium', reasons };
}

function fmtTokensShort(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

/**
 * Multi-factor deterministic agent router combining:
 *  1. Task-agent capability/role fit (`AgentFitScorer`)
 *  2. Task difficulty × agent cost/quality tier (`trivial | low | medium | high`)
 *  3. Historical performance (`firstPassRate`, `successRate`, latency, `reworkRate`)
 *  4. Proactive quota/token pressure balancing over the recent window (last 4h + session)
 *  5. In-wave concurrency spread across ready agents
 */
export class SmartAgentRouter {
  static scoreCandidate(
    agentId: string,
    roleRequest: RoleRequest,
    difficulty: TaskDifficulty,
    signals?: AgentRuntimeSignals,
  ): SmartCandidateScore {
    const id = agentId.toLowerCase();
    const fit = AgentFitScorer.assess(id, roleRequest);
    const reasons: string[] = [];

    // 1. Difficulty × Agent Cost/Capability Tier alignment
    let difficultyAdjustment = 0;
    const isReadOnlyRole = roleRequest.role === 'researcher' || roleRequest.role === 'reviewer';

    if (difficulty === 'trivial') {
      if (id === 'ollama') {
        difficultyAdjustment += 22;
        reasons.push('local zero-cost model for trivial task');
      } else if (id === 'agy') {
        difficultyAdjustment += 10;
        reasons.push('economical fast tier');
      } else if (id === 'codex') {
        difficultyAdjustment += 6;
      } else if (id === 'claude') {
        difficultyAdjustment -= 6;
        reasons.push('preserving premium claude quota for harder work');
      }
    } else if (difficulty === 'low') {
      if (id === 'ollama' && isReadOnlyRole) {
        difficultyAdjustment += 10;
        reasons.push('zero-cost local read-only');
      } else if (id === 'agy' && isReadOnlyRole) {
        difficultyAdjustment += 12;
        reasons.push('fast economical research');
      } else if (id === 'codex') {
        difficultyAdjustment += 8;
        reasons.push('fast scoped execution');
      } else if (id === 'claude') {
        difficultyAdjustment -= 3;
      }
    } else if (difficulty === 'medium') {
      if (id === 'codex') {
        difficultyAdjustment += 10;
      } else if (id === 'claude') {
        difficultyAdjustment += 8;
      } else if (id === 'agy') {
        difficultyAdjustment += 4;
      } else if (id === 'ollama') {
        difficultyAdjustment -= 12;
        reasons.push('local model less reliable on medium coding');
      }
    } else {
      // difficulty === 'high'
      if (id === 'claude') {
        difficultyAdjustment += 18;
        reasons.push('top reasoning tier for high-difficulty task');
      } else if (id === 'codex') {
        difficultyAdjustment += 14;
        reasons.push('strong coding tier for high-difficulty task');
      } else if (id === 'agy') {
        difficultyAdjustment += 4;
      } else if (id === 'ollama') {
        difficultyAdjustment -= 30;
        reasons.push('avoiding small local model on high-difficulty task');
      }
    }

    // 2. Historical performance feedback (only when we have >= 2 real samples)
    let performanceAdjustment = 0;
    const hist = signals?.history;
    if (hist && hist.sampleSize >= 2) {
      if (hist.firstPassRate >= 0.8) {
        performanceAdjustment += 10;
        reasons.push(`high 1st-pass (${Math.round(hist.firstPassRate * 100)}%)`);
      } else if (hist.successRate < 0.5) {
        performanceAdjustment -= 16;
        reasons.push(`low success (${Math.round(hist.successRate * 100)}%)`);
      }

      if (hist.reworkRate >= 0.8) {
        performanceAdjustment -= 8;
        reasons.push(`high rework (${hist.reworkRate.toFixed(1)}x)`);
      }

      if (hist.averageDurationMs > 240_000) {
        performanceAdjustment -= 10;
        reasons.push(`slow avg (${Math.round(hist.averageDurationMs / 1000)}s)`);
      } else if (hist.averageDurationMs > 120_000) {
        performanceAdjustment -= 4;
      } else if (hist.averageDurationMs > 0 && hist.averageDurationMs <= 60_000) {
        performanceAdjustment += 4;
        reasons.push(`fast avg (${Math.round(hist.averageDurationMs / 1000)}s)`);
      }
    }

    // 3. Proactive quota/token pressure balancing over the recent window (prevents burning 1 provider out)
    let quotaPressurePenalty = 0;
    let pressureLevel: 'low' | 'medium' | 'high' = 'low';
    const load = signals?.recentLoad;
    if (load) {
      const eff = load.effectiveTokens;
      const dispatches = load.dispatches;
      if (eff >= 2_500_000 || dispatches >= 14) {
        quotaPressurePenalty = -36;
        pressureLevel = 'high';
        reasons.push(`heavy window load (${fmtTokensShort(eff)} eff tok)`);
      } else if (eff >= 1_200_000 || dispatches >= 8) {
        quotaPressurePenalty = -24;
        pressureLevel = 'high';
        reasons.push(`high window load (${fmtTokensShort(eff)} eff tok)`);
      } else if (eff >= 450_000 || dispatches >= 4) {
        quotaPressurePenalty = -12;
        pressureLevel = 'medium';
        reasons.push(`moderate load (${fmtTokensShort(eff)} eff tok)`);
      }
    }

    // 4. In-wave concurrency spread (actually distributes parallel wave tasks across healthy ready agents)
    const inWave = signals?.inWaveAssignments ?? 0;
    const waveSpreadPenalty = inWave > 0 ? -Math.min(75, inWave * 28) : 0;
    if (inWave > 0) {
      reasons.push(`already running ${inWave} task(s) in wave`);
    }

    const totalScore =
      fit.score +
      difficultyAdjustment +
      performanceAdjustment +
      quotaPressurePenalty +
      waveSpreadPenalty;

    return {
      agentId: id,
      totalScore,
      fitScore: fit.score,
      difficultyAdjustment,
      performanceAdjustment,
      quotaPressurePenalty,
      waveSpreadPenalty,
      pressureLevel,
      reasons,
    };
  }

  /**
   * Selects the best candidate agent from `candidateIds` given task difficulty,
   * role fit, historical performance, recent quota pressure, and current wave load.
   */
  static selectBestAgent(options: {
    candidateIds: readonly string[];
    roleRequest: RoleRequest;
    taskInput: TaskDifficultyInput;
    signalsByAgent?: ReadonlyMap<string, AgentRuntimeSignals>;
  }): SmartRouteDecision | undefined {
    if (options.candidateIds.length === 0) return undefined;
    const assessment = classifyTaskDifficulty(options.taskInput);
    const ranked = options.candidateIds
      .map((id) =>
        this.scoreCandidate(
          id,
          options.roleRequest,
          assessment.difficulty,
          options.signalsByAgent?.get(id),
        ),
      )
      .sort((a, b) => b.totalScore - a.totalScore);

    const winner = ranked[0];
    const summaryParts = [
      `difficulty=${assessment.difficulty} (effort=${assessment.recommendedEffort})`,
      `score=${winner.totalScore} (fit=${winner.fitScore})`,
      ...winner.reasons.slice(0, 2),
    ];
    // Mention if another strong candidate was avoided due to high quota pressure
    const heavySkipped = ranked.find(
      (c) => c.agentId !== winner.agentId && c.pressureLevel === 'high' && c.fitScore >= winner.fitScore,
    );
    if (heavySkipped) {
      summaryParts.push(`spared busy ${heavySkipped.agentId}`);
    }

    return {
      agentId: winner.agentId,
      difficulty: assessment.difficulty,
      recommendedEffort: assessment.recommendedEffort,
      score: winner.totalScore,
      reason: summaryParts.join(' · '),
      ranked,
    };
  }
}
