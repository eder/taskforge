import { describe, it, expect } from 'vitest';
import {
  SmartAgentRouter,
  classifyTaskDifficulty,
  type AgentRuntimeSignals,
} from '../src/smart-agent-router.js';

describe('SmartAgentRouter — Difficulty, Cost, Performance & Quota-Pressure Routing', () => {
  it('classifies task difficulty and recommended effort accurately across trivial, low, medium, high, and rework', () => {
    expect(
      classifyTaskDifficulty({
        title: 'Fix typo in README',
        description: 'Update badge typo in README.md',
        type: 'implementation',
        scope: ['README.md'],
      }),
    ).toMatchObject({ difficulty: 'trivial', recommendedEffort: 'low' });

    expect(
      classifyTaskDifficulty({
        title: 'Add unit tests',
        description: 'Add unit tests for date helper',
        type: 'testing',
        scope: ['packages/shared/tests/date.test.ts'],
      }),
    ).toMatchObject({ difficulty: 'low', recommendedEffort: 'low' });

    expect(
      classifyTaskDifficulty({
        title: 'Add user profile endpoint',
        description: 'Implement GET /users/:id handler in apps/api/src/users.ts',
        type: 'implementation',
        scope: ['apps/api/src/users.ts'],
      }),
    ).toMatchObject({ difficulty: 'medium', recommendedEffort: 'medium' });

    expect(
      classifyTaskDifficulty({
        title: 'Design OAuth2 + Prisma multi-tenant migration',
        description: 'Refactor database schema and authentication middleware across packages',
        type: 'architecture',
        scope: ['packages/persistence/**', 'apps/api/**', 'packages/auth/**'],
      }),
    ).toMatchObject({ difficulty: 'high', recommendedEffort: 'high' });

    // Any rework automatically escalates to high difficulty + high effort
    expect(
      classifyTaskDifficulty({
        title: 'Fix typo',
        description: 'Retry failing change',
        type: 'implementation',
        reworkCount: 1,
      }),
    ).toMatchObject({ difficulty: 'high', recommendedEffort: 'high' });
  });

  it('prefers economical local ollama for trivial tasks while protecting claude for high-difficulty architecture', () => {
    const trivialDecision = SmartAgentRouter.selectBestAgent({
      candidateIds: ['claude', 'codex', 'agy', 'ollama'],
      roleRequest: {
        role: 'researcher',
        requiredCapabilities: ['canRead'],
        objective: 'Quick status check of README comments',
      },
      taskInput: {
        title: 'Quick README check',
        description: 'Check README typo',
        type: 'investigation',
        readOnly: true,
      },
    });
    expect(trivialDecision?.difficulty).toBe('trivial');
    expect(trivialDecision?.recommendedEffort).toBe('low');
    expect(['ollama', 'agy']).toContain(trivialDecision?.agentId);

    const archDecision = SmartAgentRouter.selectBestAgent({
      candidateIds: ['claude', 'codex', 'agy', 'ollama'],
      roleRequest: {
        role: 'architecture_reviewer',
        requiredCapabilities: ['canRead'],
        objective: 'Review distributed concurrency state machine and OAuth security architecture',
      },
      taskInput: {
        title: 'Architecture & Security Review',
        description: 'Review distributed concurrency state machine and OAuth security architecture',
        type: 'architecture',
      },
    });
    expect(archDecision?.difficulty).toBe('high');
    expect(archDecision?.recommendedEffort).toBe('high');
    expect(archDecision?.agentId).toBe('claude');
  });

  it('proactively shifts load away from a heavily-loaded agent BEFORE quota exhaustion', () => {
    // Normally codex wins standard code implementation, BUT when codex already burned 3M eff tokens
    // in the recent 4h window and claude is completely fresh, SmartAgentRouter spares codex!
    const signals = new Map<string, AgentRuntimeSignals>([
      [
        'codex',
        {
          agentId: 'codex',
          recentLoad: { dispatches: 15, totalTokens: 3_500_000, effectiveTokens: 3_000_000 },
        },
      ],
      [
        'claude',
        {
          agentId: 'claude',
          recentLoad: { dispatches: 0, totalTokens: 0, effectiveTokens: 0 },
        },
      ],
      [
        'agy',
        {
          agentId: 'agy',
          recentLoad: { dispatches: 1, totalTokens: 120_000, effectiveTokens: 100_000 },
        },
      ],
    ]);

    const decision = SmartAgentRouter.selectBestAgent({
      candidateIds: ['codex', 'claude', 'agy'],
      roleRequest: {
        role: 'implementer',
        requiredCapabilities: ['canWrite'],
        objective: 'Implement payment webhook handler with signature verification',
      },
      taskInput: {
        title: 'Payment webhook handler',
        description: 'Implement payment webhook handler with signature verification',
        type: 'implementation',
      },
      signalsByAgent: signals,
    });

    expect(decision?.agentId).toBe('claude');
    expect(decision?.reason).toContain('spared busy codex');
  });

  it('incorporates historical speed & firstPassRate from PerformanceEngine signals', () => {
    const signals = new Map<string, AgentRuntimeSignals>([
      [
        'codex',
        {
          agentId: 'codex',
          history: {
            sampleSize: 6,
            successRate: 0.33,
            firstPassRate: 0.2,
            averageDurationMs: 280_000,
            reworkRate: 1.5,
            costPerSuccessfulTask: 0.4,
          },
        },
      ],
      [
        'agy',
        {
          agentId: 'agy',
          history: {
            sampleSize: 6,
            successRate: 0.95,
            firstPassRate: 0.9,
            averageDurationMs: 42_000,
            reworkRate: 0.1,
            costPerSuccessfulTask: 0.08,
          },
        },
      ],
    ]);

    const decision = SmartAgentRouter.selectBestAgent({
      candidateIds: ['codex', 'agy'],
      roleRequest: {
        role: 'implementer',
        requiredCapabilities: ['canWrite'],
        objective: 'Add helper utility function',
      },
      taskInput: {
        title: 'Add helper utility',
        description: 'Add helper utility function',
        type: 'implementation',
      },
      signalsByAgent: signals,
    });

    expect(decision?.agentId).toBe('agy');
    expect(decision?.reason).toContain('high 1st-pass');
  });

  it('spreads concurrent wave tasks across multiple ready agents via inWaveAssignments', () => {
    const first = SmartAgentRouter.selectBestAgent({
      candidateIds: ['codex', 'claude'],
      roleRequest: {
        role: 'implementer',
        requiredCapabilities: ['canWrite'],
        objective: 'Refactor authentication module',
      },
      taskInput: {
        title: 'Refactor auth',
        description: 'Refactor authentication module',
        type: 'refactoring',
      },
      signalsByAgent: new Map([
        ['codex', { agentId: 'codex', inWaveAssignments: 0 }],
        ['claude', { agentId: 'claude', inWaveAssignments: 0 }],
      ]),
    });

    const winner1 = first!.agentId;
    const other = winner1 === 'codex' ? 'claude' : 'codex';

    // Once winner1 already holds 2 tasks in the wave, SmartAgentRouter balances to the other agent
    const next = SmartAgentRouter.selectBestAgent({
      candidateIds: ['codex', 'claude'],
      roleRequest: {
        role: 'implementer',
        requiredCapabilities: ['canWrite'],
        objective: 'Refactor billing module',
      },
      taskInput: {
        title: 'Refactor billing',
        description: 'Refactor billing module',
        type: 'refactoring',
      },
      signalsByAgent: new Map([
        [winner1, { agentId: winner1, inWaveAssignments: 2 }],
        [other, { agentId: other, inWaveAssignments: 0 }],
      ]),
    });
    expect(next?.agentId).toBe(other);
  });
});
