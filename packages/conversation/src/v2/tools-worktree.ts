import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  generateRunId,
  type TaskForgeConfig,
  type TaskType,
} from '@taskforge/shared';
import { TaskGraph, type Task } from '@taskforge/core';
import {
  EventRepository,
  GoalRepository,
  RunRepository,
  TaskRepository,
  VerificationRepository,
  type TaskForgeDatabase,
} from '@taskforge/persistence';
import { GitService } from '@taskforge/workspace';
import { AgentDetector, AgentQuotaTracker, type AgentRegistry } from '@taskforge/agents';
import { DeliveryService, GitHubWorkflowService } from '@taskforge/integration';
import {
  describeRunConfidence,
  describeRunFailures,
  formatRunConfidence,
  formatRunFailureLines,
  type RunOrchestrator,
} from '@taskforge/scheduler';
import { TelemetryCollector } from '@taskforge/telemetry';
import {
  SmartAgentRouter,
  classifyTaskDifficulty,
  type AgentRuntimeSignals,
  type AgentTelemetryProvider,
} from '@taskforge/router';
import type { SessionHealthMonitor } from './session-health.js';
import type { ToolDefinition } from './types.js';

export interface WorktreeToolsDeps {
  repoRoot: string;
  getConfig: () => TaskForgeConfig;
  getDb: () => TaskForgeDatabase;
  agentRegistry?: AgentRegistry;
  gitService: GitService;
  getDeliveryService: () => DeliveryService;
  getGitHubWorkflowService: () => GitHubWorkflowService;
  buildOrchestrator: (configOverride?: TaskForgeConfig) => RunOrchestrator;
  healthMonitor?: SessionHealthMonitor;
  smartTelemetry?: AgentTelemetryProvider;
  /** Returns true if the current HEAD commit already passed baseline checks in this session (skips duplicate preflight). */
  isHeadVerified?: (headCommit: string) => boolean;
}

const PROJECT_MANIFESTS = [
  'package.json',
  'pyproject.toml',
  'requirements.txt',
  'go.mod',
  'Cargo.toml',
  'pom.xml',
  'build.gradle',
  'Makefile',
];

function isGreenfieldWorkspace(repoRoot: string): boolean {
  return !PROJECT_MANIFESTS.some((name) => fs.existsSync(path.join(repoRoot, name)));
}

const VALID_TASK_TYPES = new Set<TaskType>([
  'implementation',
  'refactoring',
  'testing',
  'review',
  'investigation',
  'architecture',
]);

function mapTaskType(raw: unknown): TaskType {
  if (typeof raw !== 'string') return 'implementation';
  const lower = raw.trim().toLowerCase();
  if (lower === 'refactor') return 'refactoring';
  if (lower === 'test' || lower === 'tests') return 'testing';
  if (lower === 'documentation' || lower === 'docs') return 'implementation';
  return VALID_TASK_TYPES.has(lower as TaskType) ? (lower as TaskType) : 'implementation';
}

function normalizeAgentId(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const cleaned = raw.trim().replace(/^@/, '').toLowerCase();
  if (cleaned === 'google antigravity' || cleaned === 'antigravity' || cleaned === 'gemini' || cleaned === 'agy') return 'agy';
  if (cleaned === 'codex cli' || cleaned === 'codex' || cleaned === 'openai-codex') return 'codex';
  if (cleaned === 'claude code' || cleaned === 'claude') return 'claude';
  if (cleaned === 'ollama local' || cleaned === 'ollama') return 'ollama';
  return cleaned;
}

export function normalizeWorktreeScopeGlob(entry: string, repoRoot?: string): string {
  const trimmed = entry.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!trimmed || trimmed === '*' || trimmed === '**') return trimmed;
  if (trimmed.endsWith('/**')) return trimmed;
  if (trimmed.endsWith('/*')) return `${trimmed.slice(0, -1)}**`;
  if (trimmed.endsWith('/')) return `${trimmed}**`;
  if (!trimmed.includes('*') && repoRoot) {
    try {
      const candidate = path.resolve(repoRoot, trimmed);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        return `${trimmed}/**`;
      }
    } catch {
      // ignore fs errors
    }
  }
  return trimmed;
}

function buildGraphFromToolTasks(
  goalId: string,
  rawTasks: unknown[],
  defaults: {
    repoRoot?: string;
    executorAgent?: string;
    reviewerAgent?: string;
    readyAgentIds?: readonly string[];
    smartTelemetry?: AgentTelemetryProvider;
    onRouteDecision?: (line: string) => void;
  } = {},
): TaskGraph | undefined {
  const tasks: Task[] = [];
  const now = new Date();
  const idByIndex: string[] = [];
  const inWaveCount = new Map<string, number>();

  for (let i = 0; i < rawTasks.length; i++) {
    const item = rawTasks[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const title = typeof rec.title === 'string' ? rec.title.trim() : '';
    const description = typeof rec.description === 'string' ? rec.description.trim() : '';
    if (!title || !description) continue;

    const id = `T${tasks.length + 1}`;
    idByIndex[i] = id;

    const type = mapTaskType(rec.type);
    const scope = Array.isArray(rec.scope)
      ? rec.scope
          .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
          .map((s) => normalizeWorktreeScopeGlob(s, defaults.repoRoot))
      : ['**'];

    const difficultyAssessment = classifyTaskDifficulty({
      title,
      description,
      type,
      scope,
      readOnly: type === 'investigation',
    });

    const explicitAgent = normalizeAgentId(rec.agent ?? rec.preferredAgent);
    let preferredAgent =
      explicitAgent ?? (type === 'review' ? defaults.reviewerAgent : defaults.executorAgent);

    const explicitEffort =
      rec.effort === 'low' || rec.effort === 'medium' || rec.effort === 'high'
        ? rec.effort
        : undefined;
    let tieredEffort: 'low' | 'medium' | 'high' =
      explicitEffort ?? difficultyAssessment.recommendedEffort;

    // When no explicit agent was pinned for this task and ready agents are known,
    // use SmartAgentRouter (difficulty + historical performance + 4h quota pressure + wave spread).
    if (!preferredAgent && defaults.readyAgentIds && defaults.readyAgentIds.length > 0) {
      const role =
        type === 'investigation'
          ? 'researcher'
          : type === 'review'
            ? 'reviewer'
            : type === 'testing'
              ? 'tester'
              : 'implementer';
      const signalsMap = new Map<string, AgentRuntimeSignals>();
      for (const aid of defaults.readyAgentIds) {
        const baseSignals = defaults.smartTelemetry?.getSignals(aid, role, type) ?? { agentId: aid };
        signalsMap.set(aid, {
          ...baseSignals,
          inWaveAssignments: inWaveCount.get(aid) ?? 0,
        });
      }
      const decision = SmartAgentRouter.selectBestAgent({
        candidateIds: defaults.readyAgentIds,
        roleRequest: {
          role,
          requiredCapabilities: type === 'investigation' || type === 'review' ? ['canRead'] : ['canWrite'],
          objective: `${title}: ${description}`,
        },
        taskInput: { title, description, type, scope, readOnly: type === 'investigation' },
        signalsByAgent: signalsMap,
      });
      if (decision) {
        preferredAgent = decision.agentId;
        tieredEffort = explicitEffort ?? decision.recommendedEffort;
        defaults.onRouteDecision?.(
          `🧭 [${id}] ${decision.agentId} (effort=${tieredEffort}) — ${decision.reason}`,
        );
      }
    } else if (preferredAgent) {
      defaults.onRouteDecision?.(
        `🧭 [${id}] ${preferredAgent} (effort=${tieredEffort}) — difficulty=${difficultyAssessment.difficulty} (explicitly pinned)`,
      );
    }

    if (preferredAgent) {
      inWaveCount.set(preferredAgent, (inWaveCount.get(preferredAgent) ?? 0) + 1);
    }

    const acceptanceCriteria = Array.isArray(rec.acceptanceCriteria)
      ? rec.acceptanceCriteria.filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
      : [];

    tasks.push({
      id,
      goalId,
      title,
      description,
      type,
      status: 'proposed',
      dependencies: [],
      contract: {
        objective: description,
        allowedScope: scope.length > 0 ? scope : ['**'],
        forbiddenChanges: [],
        acceptanceCriteria,
        dependencies: [],
        completionMode:
          type === 'investigation' ? 'report' : type === 'review' ? 'review' : 'mutation',
        metadata: {
          effort: tieredEffort,
          difficulty: difficultyAssessment.difficulty,
          ...(preferredAgent ? { preferredAgent } : {}),
        },
      },
      acceptanceCriteria,
      reworkCount: 0,
      createdAt: now,
      updatedAt: now,
    });
  }

  if (tasks.length === 0) return undefined;

  // Wire optional 1-based numeric or task-id dependencies safely (skip invalid/self deps).
  const validIds = new Set(tasks.map((t) => t.id));
  for (let i = 0; i < rawTasks.length; i++) {
    const mappedId = idByIndex[i];
    if (!mappedId) continue;
    const rec = rawTasks[i] as Record<string, unknown>;
    if (!Array.isArray(rec.dependsOn)) continue;
    const targetTask = tasks.find((t) => t.id === mappedId);
    if (!targetTask) continue;
    for (const dep of rec.dependsOn) {
      let depId: string | undefined;
      if (typeof dep === 'number' && Number.isInteger(dep) && dep >= 1 && dep <= tasks.length) {
        depId = `T${dep}`;
      } else if (typeof dep === 'string' && validIds.has(dep.trim())) {
        depId = dep.trim();
      }
      if (depId && depId !== targetTask.id && !targetTask.dependencies.includes(depId)) {
        targetTask.dependencies.push(depId);
      }
    }
  }

  return new TaskGraph(tasks, {
    planner: {
      source: 'coordinator_v2',
    },
  });
}

export function createWorktreeAndDeliveryTools(deps: WorktreeToolsDeps): ToolDefinition[] {
  const recordRunWorkerTelemetry = (
    runId: string,
    durationMs: number,
    tasksExecuted: number,
    tokenBudget: number | undefined,
    onProgress?: (line: string) => void,
  ): void => {
    const monitor = deps.healthMonitor;
    if (!monitor) return;
    try {
      const collector = new TelemetryCollector(deps.getDb());
      const report = collector.getCostReport(runId);
      const effectiveBudgetTokens = collector.getRunBudgetTokens(runId);
      const budgetRatio =
        tokenBudget && tokenBudget > 0 && effectiveBudgetTokens > 0
          ? effectiveBudgetTokens / tokenBudget
          : undefined;
      monitor.recordWorktreeRun(budgetRatio);

      if (report.breakdown.length > 0) {
        const perEntryDuration = Math.round(durationMs / report.breakdown.length);
        for (const item of report.breakdown) {
          const warn = monitor.recordWorkerExecution({
            agentId: item.agentId,
            source: 'worktree',
            label: `${item.taskId} (${runId})`,
            inputTokens: item.inputTokens,
            cachedInputTokens: item.cachedInputTokens,
            outputTokens: item.outputTokens,
            totalTokens: item.totalTokens,
            durationMs: perEntryDuration,
            budgetRatio,
          });
          if (warn) onProgress?.(warn);
        }
      } else {
        const warn = monitor.recordWorkerExecution({
          agentId: 'worktree',
          source: 'worktree',
          label: `${runId} (${tasksExecuted} task${tasksExecuted === 1 ? '' : 's'})`,
          durationMs,
          budgetRatio,
        });
        if (warn) onProgress?.(warn);
      }
    } catch {
      // Best-effort telemetry recording.
    }
  };

  const dispatchWorktreeTasksTool: ToolDefinition = {
    name: 'dispatch_worktree_tasks',
    description:
      'Execute a coding/implementation goal using TaskForge’s multi-agent isolated Git worktree engine (parallel agents, verification gates, cross-agent review, and branch integration ready for apply/PR). Requires a Git repository with at least one commit. Always confirm with the user via PolicyGate before running.',
    risk: 'confirm',
    approvalCategory: 'worktree_run',
    summarizeForApproval(args) {
      const goal = typeof args.goal === 'string' ? args.goal.trim() : '(unspecified goal)';
      const tasks = Array.isArray(args.tasks) ? args.tasks : [];
      const maxParallel = Number(args.maxParallel) || undefined;
      const executor = normalizeAgentId(args.executorAgent);
      const reviewer = normalizeAgentId(args.reviewerAgent);
      const meta = [
        maxParallel ? `parallel=${Math.min(6, Math.max(1, maxParallel))}` : '',
        executor ? `executor=${executor}` : '',
        reviewer ? `reviewer=${reviewer}` : '',
      ]
        .filter(Boolean)
        .join(', ');
      const metaSuffix = meta ? ` [${meta}]` : '';
      if (tasks.length === 0) {
        return `Launch multi-agent worktree run${metaSuffix}: "${goal.slice(0, 110)}"`;
      }
      const list = tasks
        .slice(0, 8)
        .map((t, i) => {
          const rec = t as Record<string, unknown>;
          const agent = normalizeAgentId(rec.agent ?? rec.preferredAgent) ?? executor;
          return `    ${i + 1}. ${String(rec.title ?? 'Task')}${agent ? ` [${agent}]` : ''}`;
        })
        .join('\n');
      return `Launch multi-agent worktree run (${tasks.length} task${tasks.length === 1 ? '' : 's'}${meta ? ` · ${meta}` : ''}): "${goal.slice(0, 90)}"\n${list}`;
    },
    parameters: {
      type: 'object',
      properties: {
        goal: {
          type: 'string',
          description: 'Clear engineering objective to execute in isolated git worktrees.',
        },
        maxParallel: {
          type: 'integer',
          description: 'Maximum concurrent worktree tasks (1-6, overrides default maxParallelTasks and per-agent concurrency for this run).',
        },
        executorAgent: {
          type: 'string',
          description: 'Optional default agent id for implementation tasks (e.g. "codex", "claude", "agy").',
        },
        reviewerAgent: {
          type: 'string',
          description: 'Optional independent reviewer agent id (e.g. "agy" for Google Antigravity/Gemini, "claude", "codex").',
        },
        tasks: {
          type: 'array',
          description:
            'Optional explicit task breakdown for parallel execution. If omitted, TaskForge’s planner decomposes the goal automatically.',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'Short imperative task title.' },
              description: { type: 'string', description: 'Detailed implementation instructions.' },
              type: {
                type: 'string',
                enum: ['implementation', 'refactor', 'test', 'review', 'investigation', 'documentation'],
              },
              scope: {
                type: 'array',
                description: 'Allowed file globs for this task (e.g. ["src/auth/**"]).',
                items: { type: 'string' },
              },
              agent: {
                type: 'string',
                description: 'Optional preferred agent id ("claude", "codex", "agy", "ollama").',
              },
              dependsOn: {
                type: 'array',
                description: 'Optional 1-based task indices or task IDs ("T1") this task depends on.',
                items: { type: 'string' },
              },
            },
            required: ['title', 'description'],
          },
        },
        fakeFallback: {
          type: 'boolean',
          description: 'Use simulated agents only when explicitly requested for testing (default false).',
        },
      },
      required: ['goal'],
    },
    async execute(args, ctx) {
      const goal = typeof args.goal === 'string' ? args.goal.trim() : '';
      if (!goal) {
        return { ok: false, output: 'Missing required parameter "goal".' };
      }

      if (!(await deps.gitService.isGitRepo())) {
        return {
          ok: false,
          output:
            `${deps.repoRoot} is not a Git repository. Multi-agent worktree execution requires a Git repository with at least one commit. ` +
            `Offer to initialize Git via run_shell("git init") + first commit, or use dispatch_readonly_agents if only read-only analysis is needed.`,
        };
      }

      const repoStatus = await deps.gitService.getStatus(deps.repoRoot, ['.taskforge']).catch(() => undefined);
      if (repoStatus && repoStatus.headCommit === 'EMPTY_TREE' && !repoStatus.isClean) {
        return {
          ok: false,
          output:
            `This repository has files but no commits yet (unborn HEAD). TaskForge needs a base commit for worktrees and will not commit existing files silently. ` +
            `Create the initial commit first (e.g. deliver_work(action="commit") or run_shell).`,
        };
      }
      if (repoStatus && repoStatus.uncommittedFiles.length > 0 && args.allowDirty !== true) {
        const preview = repoStatus.uncommittedFiles.slice(0, 10).join(', ');
        const extra =
          repoStatus.uncommittedFiles.length > 10
            ? ` (+${repoStatus.uncommittedFiles.length - 10} more)`
            : '';
        return {
          ok: false,
          output:
            `Working tree has ${repoStatus.uncommittedFiles.length} uncommitted file(s): ${preview}${extra}. ` +
            `Isolated Git worktrees branch from committed HEAD and WILL NOT SEE uncommitted files (such as a newly written package.json or pnpm-workspace.yaml), which causes verification failures like "Command not found". ` +
            `Commit these changes first with deliver_work(action="commit", message="...") before calling dispatch_worktree_tasks.`,
        };
      }

      const runId = generateRunId();
      const goalId = `goal-${Date.now()}`;
      let executorAgent = normalizeAgentId(args.executorAgent);
      let reviewerAgent = normalizeAgentId(args.reviewerAgent);

      // Verify requested executor/reviewer against live detected ready agents so passing an
      // undetected CLI (e.g. `claude` when only `codex` and `agy` are installed) never
      // disables ready workers or starves requested parallelism.
      let readyAgentIds: string[] = [];
      if (deps.agentRegistry && args.fakeFallback !== true) {
        const reports = await AgentDetector.detect(deps.agentRegistry.list());
        const quota = AgentQuotaTracker.getInstance();
        readyAgentIds = reports.filter((r) => r.ready && quota.isAvailable(r.id)).map((r) => r.id);
        if (readyAgentIds.length > 0) {
          if (executorAgent && !readyAgentIds.includes(executorAgent)) {
            const fallbackExec = readyAgentIds.find((id) => id !== reviewerAgent) ?? readyAgentIds[0];
            ctx.onProgress?.(
              `⚠ Requested executor "${executorAgent}" is not ready; using ready agent "${fallbackExec}" instead.`,
            );
            executorAgent = fallbackExec;
          }
          if (reviewerAgent && !readyAgentIds.includes(reviewerAgent)) {
            const fallbackRev = readyAgentIds.find((id) => id !== executorAgent);
            if (fallbackRev) {
              ctx.onProgress?.(
                `⚠ Requested reviewer "${reviewerAgent}" is not ready; using "${fallbackRev}" instead.`,
              );
            }
            reviewerAgent = fallbackRev;
          }
        }
      }

      const rawTasksArray = Array.isArray(args.tasks) ? args.tasks : [];
      const requestedMaxParallel =
        typeof args.maxParallel === 'number' && Number.isFinite(args.maxParallel)
          ? Math.min(6, Math.max(1, Math.floor(args.maxParallel)))
          : rawTasksArray.length > 1
            ? Math.min(4, rawTasksArray.length)
            : undefined;

      const preplannedGraph =
        rawTasksArray.length > 0
          ? buildGraphFromToolTasks(goalId, rawTasksArray, {
              repoRoot: deps.repoRoot,
              executorAgent,
              reviewerAgent,
              readyAgentIds,
              smartTelemetry: deps.smartTelemetry,
              onRouteDecision: (line) => ctx.onProgress?.(line),
            })
          : undefined;

      // Always reload live project config so `.taskforge/config.yaml` edits take effect immediately.
      const baseConfig = deps.getConfig();
      let runConfig: TaskForgeConfig = baseConfig;
      const greenfieldWithoutChecks =
        isGreenfieldWorkspace(deps.repoRoot) &&
        baseConfig.verification.commands.length === 0 &&
        baseConfig.verification.scopedCommands.length === 0;

      if (requestedMaxParallel || executorAgent || reviewerAgent || greenfieldWithoutChecks) {
        const agentsCopy: TaskForgeConfig['agents'] = { ...baseConfig.agents };
        const allowedExplicitAgents = new Set<string>();
        if (executorAgent) allowedExplicitAgents.add(executorAgent);
        if (reviewerAgent) allowedExplicitAgents.add(reviewerAgent);
        if (preplannedGraph) {
          for (const t of preplannedGraph.getAllTasks()) {
            const pref = t.contract.metadata?.preferredAgent;
            if (typeof pref === 'string') allowedExplicitAgents.add(pref);
          }
        }
        // Only restrict unselected agents when at least one requested agent is genuinely ready.
        const hasReadyRequested =
          readyAgentIds.length === 0 || [...allowedExplicitAgents].some((id) => readyAgentIds.includes(id));
        if (executorAgent && hasReadyRequested) {
          for (const id of Object.keys(agentsCopy)) {
            if (!allowedExplicitAgents.has(id)) {
              agentsCopy[id] = { ...agentsCopy[id], enabled: false };
            }
          }
        }
        if (requestedMaxParallel) {
          const targetPool =
            allowedExplicitAgents.size > 0 && hasReadyRequested
              ? [...allowedExplicitAgents]
              : readyAgentIds.length > 0
                ? readyAgentIds
                : Object.keys(agentsCopy);
          for (const id of targetPool) {
            const prev = agentsCopy[id] ?? { enabled: true, maxParallel: 1 };
            agentsCopy[id] = {
              ...prev,
              enabled: true,
              maxParallel: Math.max(prev.maxParallel ?? 1, requestedMaxParallel),
            };
          }
        }
        runConfig = {
          ...baseConfig,
          execution: {
            ...baseConfig.execution,
            ...(requestedMaxParallel
              ? { maxParallelTasks: Math.max(baseConfig.execution.maxParallelTasks, requestedMaxParallel) }
              : {}),
          },
          collaboration: {
            ...baseConfig.collaboration,
            ...(reviewerAgent && executorAgent && reviewerAgent !== executorAgent
              ? { maxAgentsPerTask: Math.max(baseConfig.collaboration.maxAgentsPerTask, 2) }
              : {}),
          },
          verification: greenfieldWithoutChecks
            ? {
                ...baseConfig.verification,
                tests: false,
                lint: false,
                typecheck: false,
                preflight: false,
              }
            : baseConfig.verification,
          agents: agentsCopy,
        };
      }

      const headCommit = repoStatus?.headCommit;
      const skipPreflight = Boolean(
        headCommit &&
        headCommit !== 'EMPTY_TREE' &&
        deps.isHeadVerified?.(headCommit),
      );
      if (skipPreflight) {
        ctx.onProgress?.(
          `⚡ Skipping duplicate preflight (HEAD ${headCommit!.slice(0, 7)} already verified in this session).`,
        );
      }

      const activeWorkers = new Map<string, string>();
      const parallelCap = runConfig.execution.maxParallelTasks;
      ctx.onProgress?.(
        `⚡ Starting multi-agent worktree run ${runId} (maxParallel=${parallelCap}${executorAgent ? `, executor=${executorAgent}` : ''}${reviewerAgent ? `, reviewer=${reviewerAgent}` : ''}${greenfieldWithoutChecks ? ', greenfield-bootstrap' : ''})...`,
      );
      const orchestrator = deps.buildOrchestrator(runConfig);
      const result = await orchestrator.run(goal, {
        runId,
        preplannedGraph,
        fakeFallback: args.fakeFallback === true,
        skipPreflight,
        abortSignal: ctx.abortSignal,
        onProgress: (msg) => {
          const assignMatch = /^\[([^\]]+)\]\s+Assigned to ([^:]+):/.exec(msg);
          if (assignMatch) {
            activeWorkers.set(assignMatch[1], assignMatch[2].trim());
            const summary = [...activeWorkers.entries()].map(([t, a]) => `${t}:${a}`).join(', ');
            ctx.onProgress?.(`  ${msg}  (${activeWorkers.size}/${parallelCap} active: ${summary})`);
            return;
          }
          const doneMatch = /^\[([^\]]+)\]\s+(?:Agent .+ (?:completed|failed)|✗ Task is BLOCKED|✓ )/.exec(msg);
          if (doneMatch) {
            activeWorkers.delete(doneMatch[1]);
          }
          ctx.onProgress?.(`  ${msg}`);
        },
      });

      const db = deps.getDb();
      const deliveryService = deps.getDeliveryService();
      const taskRepo = new TaskRepository(db);
      const eventRepo = new EventRepository(db);
      const verificationRepo = new VerificationRepository(db);
      const delivery = deliveryService.getDelivery(result.runId);
      const failures = describeRunFailures({ taskRepo, eventRepo }, result.runId);
      const failureLines = formatRunFailureLines(failures, result.runId, { repoRoot: deps.repoRoot });
      const confidence = describeRunConfidence({ taskRepo, verificationRepo, eventRepo }, result.runId);
      const confidenceLines = formatRunConfidence(confidence, goal);

      const totalTasks = result.graph.getAllTasks().length;
      recordRunWorkerTelemetry(
        result.runId,
        result.durationMs,
        totalTasks,
        runConfig.execution.tokenBudget,
        ctx.onProgress,
      );
      const summaryParts = [
        `Run ${result.runId}: status=${result.status}`,
        `Tasks: ${result.tasksCompleted}/${totalTasks} completed${result.tasksFailed > 0 ? `, ${result.tasksFailed} failed` : ''}`,
        delivery
          ? `Delivery: status=${delivery.status}, branch=${delivery.branch}, target=${delivery.targetBranch}`
          : 'Delivery: no branch changes produced',
        confidenceLines.length > 0 ? `\nVerification:\n${confidenceLines.join('\n')}` : '',
        failureLines.length > 0 ? `\nFailures:\n${failureLines.join('\n')}` : '',
      ].filter(Boolean);

      return {
        ok: result.status === 'completed',
        output: summaryParts.join('\n'),
        data: {
          runId: result.runId,
          status: result.status,
          completedTasks: result.tasksCompleted,
          totalTasks,
          deliveryStatus: delivery?.status,
          branch: delivery?.branch,
        },
      };
    },
  };

  const resumeWorktreeRunTool: ToolDefinition = {
    name: 'resume_worktree_run',
    description:
      'Resume a stopped, failed, or blocked TaskForge worktree run from its saved progress and candidate commits (reloads .taskforge/config.yaml first). Prefer this over starting a brand-new run when a previous run already produced candidate work.',
    risk: 'confirm',
    approvalCategory: 'worktree_run',
    summarizeForApproval(args) {
      const runId = typeof args.runId === 'string' && args.runId.trim() ? args.runId.trim() : 'latest';
      return `Resume TaskForge worktree run: ${runId}`;
    },
    parameters: {
      type: 'object',
      properties: {
        runId: {
          type: 'string',
          description: 'Run ID to resume (or "last" for the most recent unfinished run).',
        },
        guidance: {
          type: 'string',
          description: 'Optional extra instructions for the resumed agents.',
        },
      },
    },
    async execute(args, ctx) {
      const db = deps.getDb();
      const runRepo = new RunRepository(db);
      const runs = runRepo.listAll();
      const requested = typeof args.runId === 'string' ? args.runId.trim() : 'last';
      const target =
        !requested || requested === 'last' || requested === 'latest'
          ? runs.find((r) => r.status !== 'completed') ?? runs[0]
          : runs.find((r) => r.id === requested || r.id.includes(requested));

      if (!target) {
        return { ok: false, output: `No resumable run found matching "${requested}".` };
      }

      const freshConfig = deps.getConfig();
      const orchestrator = deps.buildOrchestrator(freshConfig);
      ctx.onProgress?.(`↻ Resuming worktree run ${target.id}...`);
      const result = await orchestrator.resume(target.id, {
        guidance: typeof args.guidance === 'string' ? args.guidance : undefined,
        abortSignal: ctx.abortSignal,
        onProgress: (msg) => ctx.onProgress?.(`  ${msg}`),
      });

      const delivery = deps.getDeliveryService().getDelivery(result.runId);
      const totalTasks = result.graph.getAllTasks().length;
      recordRunWorkerTelemetry(
        result.runId,
        result.durationMs,
        totalTasks,
        freshConfig.execution.tokenBudget,
        ctx.onProgress,
      );
      return {
        ok: result.status === 'completed',
        output: [
          `Resumed run ${result.runId}: status=${result.status}`,
          `Tasks: ${result.tasksCompleted}/${totalTasks} completed${result.tasksFailed > 0 ? `, ${result.tasksFailed} failed` : ''}`,
          delivery ? `Delivery: ${delivery.status} (${delivery.branch} -> ${delivery.targetBranch})` : '',
        ]
          .filter(Boolean)
          .join('\n'),
        data: { runId: result.runId, status: result.status },
      };
    },
  };

  const listRunsTool: ToolDefinition = {
    name: 'list_runs',
    description: 'List recent TaskForge multi-agent runs, their status, goal, and delivery state.',
    risk: 'read',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: 'Maximum number of runs to return (default 10).' },
      },
    },
    async execute(args) {
      const db = deps.getDb();
      const deliveryService = deps.getDeliveryService();
      const limit = Math.min(30, Math.max(1, Number(args.limit) || 10));
      const runRepo = new RunRepository(db);
      const goalRepo = new GoalRepository(db);
      const runs = runRepo.listAll().slice(0, limit);
      if (runs.length === 0) {
        return { ok: true, output: 'No TaskForge runs recorded in this workspace yet.' };
      }
      const lines = runs.map((r) => {
        const goal = r.goalId ? (goalRepo.get(r.goalId)?.description ?? '(no goal)') : '(no goal)';
        const delivery = deliveryService.getDelivery(r.id);
        const delInfo = delivery ? ` delivery=${delivery.status} (${delivery.branch})` : '';
        return `- ${r.id} [${r.status}]${delInfo} — ${goal.slice(0, 90)}`;
      });
      return { ok: true, output: lines.join('\n') };
    },
  };

  const inspectRunTool: ToolDefinition = {
    name: 'inspect_run',
    description: 'Inspect a TaskForge run in detail: tasks, verification confidence, failures, and delivery branch.',
    risk: 'read',
    parameters: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Run ID (or "last" for the most recent run).' },
      },
    },
    async execute(args) {
      const db = deps.getDb();
      const deliveryService = deps.getDeliveryService();
      const runRepo = new RunRepository(db);
      const goalRepo = new GoalRepository(db);
      const taskRepo = new TaskRepository(db);
      const eventRepo = new EventRepository(db);
      const verificationRepo = new VerificationRepository(db);

      const requested = typeof args.runId === 'string' ? args.runId.trim() : 'last';
      const runs = runRepo.listAll();
      const target =
        !requested || requested === 'last'
          ? runs[0]
          : runs.find((r) => r.id === requested || r.id.includes(requested));

      if (!target) {
        return { ok: false, output: `Run "${requested}" not found.` };
      }

      const goal = target.goalId ? (goalRepo.get(target.goalId)?.description ?? '') : '';
      const tasks = taskRepo.listByRun(target.id);
      const delivery = deliveryService.getDelivery(target.id);
      const confidence = describeRunConfidence({ taskRepo, verificationRepo, eventRepo }, target.id);
      const failures = describeRunFailures({ taskRepo, eventRepo }, target.id);

      const lines = [
        `Run: ${target.id} (${target.status})`,
        goal ? `Goal: ${goal}` : '',
        delivery
          ? `Delivery: ${delivery.status} (branch: ${delivery.branch} -> ${delivery.targetBranch}${delivery.prUrl ? `, PR: ${delivery.prUrl}` : ''})`
          : 'Delivery: none',
        `Tasks (${tasks.length}):`,
        ...tasks.map((t) => `  - ${t.id} [${t.status}] ${t.title}`),
        '',
        ...formatRunConfidence(confidence, goal),
        ...formatRunFailureLines(failures, target.id, { repoRoot: deps.repoRoot }),
      ].filter(Boolean);

      return { ok: true, output: lines.join('\n') };
    },
  };

  const deliverWorkTool: ToolDefinition = {
    name: 'deliver_work',
    description:
      'Inspect or deliver completed work: view run diff, merge/apply a run to target branch, open or edit a GitHub PR, commit working tree changes, discard a run, or undo an applied run.',
    risk(args) {
      const action = typeof args.action === 'string' ? args.action : '';
      return action === 'diff' || action === 'inspect_pr' ? 'read' : 'confirm';
    },
    approvalCategory: 'delivery',
    summarizeForApproval(args) {
      const action = String(args.action ?? '');
      const runId = typeof args.runId === 'string' ? args.runId : 'latest';
      const title = typeof args.title === 'string' ? ` "${args.title}"` : '';
      const msg = typeof args.message === 'string' ? ` "${args.message}"` : '';
      return `Deliver work: ${action} (run=${runId}${title}${msg})`;
    },
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['diff', 'apply', 'open_pr', 'edit_pr', 'inspect_pr', 'commit', 'discard', 'undo'],
          description: 'Delivery action to perform.',
        },
        runId: {
          type: 'string',
          description: 'Optional TaskForge run ID (defaults to latest ready or applied run).',
        },
        message: { type: 'string', description: 'Commit message when action="commit".' },
        title: { type: 'string', description: 'Optional PR title for action="open_pr" or "edit_pr".' },
        body: { type: 'string', description: 'Optional PR body markdown for action="edit_pr".' },
        prNumber: { type: 'string', description: 'Optional PR number for action="edit_pr".' },
        draft: { type: 'boolean', description: 'Open as draft PR when action="open_pr".' },
      },
      required: ['action'],
    },
    async execute(args, ctx) {
      const deliveryService = deps.getDeliveryService();
      const githubWorkflowService = deps.getGitHubWorkflowService();
      const action = typeof args.action === 'string' ? args.action : '';
      if (!(await deps.gitService.isGitRepo())) {
        return { ok: false, output: `${deps.repoRoot} is not a Git repository.` };
      }

      const resolveTargetRunId = (mode: 'ready' | 'applied'): string | undefined => {
        if (typeof args.runId === 'string' && args.runId.trim() && args.runId !== 'last' && args.runId !== 'latest') {
          return args.runId.trim();
        }
        return mode === 'applied'
          ? deliveryService.findLatestApplied()?.runId
          : deliveryService.findLatestReady()?.runId;
      };

      if (action === 'diff') {
        const runId = resolveTargetRunId('ready');
        if (!runId) {
          const stat = (await deps.gitService.exec(['diff', 'HEAD', '--stat'], deps.repoRoot).catch(() => '')).trim();
          return { ok: true, output: stat || 'No ready run or uncommitted diff found.' };
        }
        const diffOut = await deliveryService.diff(runId);
        return { ok: true, output: `Diff for ${runId}:\n${diffOut || '(empty diff)'}` };
      }

      if (action === 'apply') {
        const runId = resolveTargetRunId('ready');
        if (!runId) return { ok: false, output: 'No ready_to_apply run found.' };
        const res = await deliveryService.apply(runId);
        await ctx.onRepoStateChanged?.();
        return {
          ok: true,
          output: res.alreadyApplied
            ? `Run ${runId} was already applied.`
            : `Applied run ${runId} (merge commit ${res.commit.slice(0, 7)}).`,
        };
      }

      if (action === 'open_pr') {
        const runId = resolveTargetRunId('ready');
        if (!runId) return { ok: false, output: 'No ready_to_apply run found to open a PR from.' };
        const headBranch = await deliveryService.prepareDeliveryBranch(runId);
        const delivery = deliveryService.getDelivery(runId);
        const prRes = await githubWorkflowService.createPullRequest({
          runId,
          headBranch,
          targetBranch: delivery?.targetBranch,
          title: typeof args.title === 'string' ? args.title : undefined,
          draft: args.draft === true,
          repoRoot: deps.repoRoot,
        });
        if (prRes.success && prRes.prUrl) {
          deliveryService.markPrCreated(runId, prRes.prUrl);
        }
        return {
          ok: prRes.success,
          output: prRes.prUrl ? `PR created: ${prRes.prUrl}\n${prRes.message}` : prRes.message,
        };
      }

      if (action === 'inspect_pr') {
        const pr = await githubWorkflowService.getLatestOpenPullRequest(
          typeof args.prNumber === 'string' ? args.prNumber : undefined,
          deps.repoRoot,
        );
        if (!pr) return { ok: true, output: 'No open Pull Request found for this repository/branch.' };
        return {
          ok: true,
          output: `PR #${pr.number}: ${pr.title}\nURL: ${pr.url}\nBranch: ${pr.headRefName ?? 'unknown'}\n\n${pr.body}`,
        };
      }

      if (action === 'edit_pr') {
        const res = await githubWorkflowService.editPullRequest({
          prNumber: typeof args.prNumber === 'string' ? args.prNumber : undefined,
          title: typeof args.title === 'string' ? args.title : undefined,
          body: typeof args.body === 'string' ? args.body : undefined,
          repoRoot: deps.repoRoot,
        });
        return { ok: res.success, output: res.prUrl ? `${res.message} (${res.prUrl})` : res.message };
      }

      if (action === 'commit') {
        const msg = typeof args.message === 'string' && args.message.trim()
          ? args.message.trim()
          : 'chore: update workspace changes';
        const hash = await deps.gitService.stageAndCommit(msg, deps.repoRoot);
        await ctx.onRepoStateChanged?.();
        return { ok: true, output: `Created commit ${hash.slice(0, 7)} — ${msg}` };
      }

      if (action === 'discard') {
        const runId = resolveTargetRunId('ready');
        if (!runId) return { ok: false, output: 'No ready_to_apply run found to discard.' };
        deliveryService.discard(runId);
        return { ok: true, output: `Discarded run ${runId}.` };
      }

      if (action === 'undo') {
        const runId = resolveTargetRunId('applied');
        if (!runId) return { ok: false, output: 'No applied run found to undo.' };
        const res = await deliveryService.undo(runId);
        await ctx.onRepoStateChanged?.();
        return {
          ok: true,
          output: `Reverted run ${runId} (applied ${res.appliedCommit.slice(0, 7)} -> revert commit ${res.revertCommit.slice(0, 7)}).`,
        };
      }

      return { ok: false, output: `Unknown deliver_work action "${action}".` };
    },
  };

  return [dispatchWorktreeTasksTool, resumeWorktreeRunTool, listRunsTool, inspectRunTool, deliverWorkTool];
}
