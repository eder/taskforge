import { randomUUID } from 'node:crypto';
import type { AgentAssignment, AgentContext } from '@taskforge/shared';
import {
  AgentDetector,
  AgentQuotaTracker,
  type AgentAdapter,
  type AgentRegistry,
} from '@taskforge/agents';
import {
  SmartAgentRouter,
  type AgentRuntimeSignals,
  type AgentTelemetryProvider,
} from '@taskforge/router';
import type { SessionHealthMonitor } from './session-health.js';
import type { ToolDefinition } from './types.js';

interface ReadOnlyWorkerTaskInput {
  title: string;
  prompt: string;
  agent?: string;
  files?: string[];
}

interface ReadOnlyWorkerOutcome {
  index: number;
  title: string;
  agentId: string;
  agentName: string;
  ok: boolean;
  output: string;
  durationMs: number;
  tokens?: number;
}

function normalizeRequestedAgent(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const cleaned = raw.trim().replace(/^@/, '').toLowerCase();
  if (cleaned === 'google antigravity' || cleaned === 'antigravity' || cleaned === 'gemini' || cleaned === 'agy') return 'agy';
  if (cleaned === 'codex cli' || cleaned === 'codex' || cleaned === 'openai-codex') return 'codex';
  if (cleaned === 'claude code' || cleaned === 'claude') return 'claude';
  if (cleaned === 'ollama local' || cleaned === 'ollama') return 'ollama';
  return cleaned;
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const slots = Math.min(Math.max(1, limit), items.length);

  await Promise.all(
    Array.from({ length: slots }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        results[idx] = await worker(items[idx], idx);
      }
    }),
  );
  return results;
}

export function createReadOnlyMultiAgentTools(
  agentRegistry: AgentRegistry,
  healthMonitor?: SessionHealthMonitor,
  smartTelemetry?: AgentTelemetryProvider,
): ToolDefinition[] {
  const listAgentsTool: ToolDefinition = {
    name: 'list_agents',
    description:
      'List all configured coding agents (claude, codex, agy, ollama, etc.), their readiness, model override, and quota availability.',
    risk: 'read',
    parameters: {
      type: 'object',
      properties: {},
    },
    async execute() {
      const adapters = agentRegistry.list();
      const reports = await AgentDetector.detect(adapters);
      const quota = AgentQuotaTracker.getInstance();
      const lines = reports.map((r) => {
        const adapter = agentRegistry.get(r.id);
        const cfg = adapter?.getModelConfig?.();
        const quotaAvail = quota.isAvailable(r.id);
        const status = !r.ready ? 'not detected' : quotaAvail ? 'ready' : 'quota cooled down';
        const modelInfo = cfg?.model ? ` model=${cfg.model}` : '';
        const effortInfo = cfg?.effort ? ` effort=${cfg.effort}` : '';
        return `- ${r.id} (${r.name}): ${status}${modelInfo}${effortInfo}`;
      });
      return {
        ok: true,
        output: lines.length > 0 ? lines.join('\n') : 'No agents registered.',
        data: { readyIds: reports.filter((r) => r.ready).map((r) => r.id) },
      };
    },
  };

  const dispatchReadOnlyAgentsTool: ToolDefinition = {
    name: 'dispatch_readonly_agents',
    description:
      'Run multiple read-only research, file-reading, spec-understanding, or audit tasks IN PARALLEL across coding agents (claude, codex, agy, ollama). Does NOT require a Git repository or git worktrees. Use this whenever the user asks multiple agents to read, inspect, analyze, or understand files/code.',
    risk: 'read',
    parameters: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          description: 'List of independent read-only tasks to execute in parallel (1-8 tasks).',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'Short task title.' },
              prompt: { type: 'string', description: 'Detailed read-only instructions for this worker.' },
              agent: {
                type: 'string',
                description: 'Optional preferred agent id for this specific task (e.g. "agy", "codex", "claude").',
              },
              files: {
                type: 'array',
                description: 'Optional list of relative file paths for this worker to focus on.',
                items: { type: 'string' },
              },
            },
            required: ['title', 'prompt'],
          },
        },
        agents: {
          type: 'array',
          description:
            'Optional pool of agent ids to distribute tasks across in round-robin order (e.g. ["agy", "codex"]).',
          items: { type: 'string' },
        },
        maxParallel: {
          type: 'integer',
          description: 'Maximum concurrent workers (1-6, default min(4, tasks.length)).',
        },
      },
      required: ['tasks'],
    },
    async execute(args, ctx) {
      const rawTasks = Array.isArray(args.tasks) ? args.tasks : [];
      const tasks: ReadOnlyWorkerTaskInput[] = [];
      for (const item of rawTasks.slice(0, 8)) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const title = typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : '';
        const prompt = typeof rec.prompt === 'string' && rec.prompt.trim() ? rec.prompt.trim() : '';
        if (!title || !prompt) continue;
        tasks.push({
          title,
          prompt,
          agent: normalizeRequestedAgent(rec.agent),
          files: Array.isArray(rec.files)
            ? rec.files.filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
            : undefined,
        });
      }

      if (tasks.length === 0) {
        return { ok: false, output: 'Provide at least one valid task with "title" and "prompt".' };
      }

      const reports = await AgentDetector.detect(agentRegistry.list());
      const quota = AgentQuotaTracker.getInstance();
      const readyAdapters = new Map<string, AgentAdapter>();
      for (const r of reports) {
        if (!r.ready) continue;
        if (!quota.isAvailable(r.id)) continue;
        const adapter = agentRegistry.get(r.id);
        if (adapter) readyAdapters.set(r.id, adapter);
      }

      if (readyAdapters.size === 0) {
        return {
          ok: false,
          output: 'No ready coding agents detected (or all agents are currently on quota cooldown). Run list_agents to inspect availability.',
        };
      }

      const requestedPool = Array.isArray(args.agents)
        ? args.agents
            .map(normalizeRequestedAgent)
            .filter((id): id is string => Boolean(id && readyAdapters.has(id)))
        : [];
      const fallbackPool =
        requestedPool.length > 0 ? requestedPool : Array.from(readyAdapters.keys());

      const maxParallel = Math.min(6, Math.max(1, Number(args.maxParallel) || Math.min(4, tasks.length)));
      const runBatchId = `ro-${randomUUID().slice(0, 8)}`;

      healthMonitor?.recordReadonlyBatch();
      ctx.onProgress?.(
        `⚡ Launching ${tasks.length} read-only worker(s) (concurrency ${maxParallel}, pool: ${fallbackPool.join(', ')})`,
      );

      // Pre-assign each task with SmartAgentRouter when no explicit per-task agent was set,
      // balancing across difficulty, recent 4h quota load, historical speed/quality, and wave spread.
      const inWaveCounts = new Map<string, number>();
      const plannedAssignments = tasks.map((task, idx) => {
        if (task.agent && readyAdapters.has(task.agent)) {
          inWaveCounts.set(task.agent, (inWaveCounts.get(task.agent) ?? 0) + 1);
          return {
            agentId: task.agent,
            effort:
              args.effort === 'low' || args.effort === 'medium' || args.effort === 'high'
                ? (args.effort as 'low' | 'medium' | 'high')
                : ('low' as const),
          };
        }
        const signalsMap = new Map<string, AgentRuntimeSignals>();
        for (const aid of fallbackPool) {
          const base = smartTelemetry?.getSignals(aid, 'researcher', 'investigation') ?? { agentId: aid };
          signalsMap.set(aid, { ...base, inWaveAssignments: inWaveCounts.get(aid) ?? 0 });
        }
        const decision = SmartAgentRouter.selectBestAgent({
          candidateIds: fallbackPool,
          roleRequest: {
            role: 'researcher',
            requiredCapabilities: ['canRead'],
            objective: `${task.title}: ${task.prompt}`,
          },
          taskInput: {
            title: task.title,
            description: task.prompt,
            type: 'investigation',
            scope: task.files,
            readOnly: true,
          },
          signalsByAgent: signalsMap,
        });
        const chosenId = decision?.agentId ?? fallbackPool[idx % fallbackPool.length];
        const effort: 'low' | 'medium' | 'high' =
          args.effort === 'low' || args.effort === 'medium' || args.effort === 'high'
            ? (args.effort as 'low' | 'medium' | 'high')
            : (decision?.recommendedEffort ?? 'low');
        inWaveCounts.set(chosenId, (inWaveCounts.get(chosenId) ?? 0) + 1);
        if (decision) {
          ctx.onProgress?.(`🧭 [R${idx + 1}] ${chosenId} (effort=${effort}) — ${decision.reason}`);
        }
        return { agentId: chosenId, effort };
      });

      const outcomes = await runWithConcurrency(tasks, maxParallel, async (task, idx): Promise<ReadOnlyWorkerOutcome> => {
        const { agentId: chosenId, effort: requestedEffort } = plannedAssignments[idx];
        const adapter = readyAdapters.get(chosenId)!;
        const start = Date.now();
        ctx.onProgress?.(`  ▶ [${idx + 1}/${tasks.length}] ${adapter.name}: ${task.title}`);

        const fileHint =
          task.files && task.files.length > 0
            ? `\nFocus files:\n${task.files.map((f) => `- ${f}`).join('\n')}`
            : '';

        const fullPrompt = [
          'STRICT READ-ONLY ANALYSIS TASK.',
          'You MUST NOT create, modify, or delete any files, and you MUST NOT run mutating git or shell commands.',
          `Workspace directory: ${ctx.repoRoot}`,
          fileHint,
          '',
          `Task: ${task.title}`,
          task.prompt,
          '',
          'Provide a clear, grounded, concise summary referencing exact file paths and key details.',
        ]
          .filter(Boolean)
          .join('\n');

        const assignment: AgentAssignment = {
          id: `${runBatchId}-w${idx + 1}`,
          taskId: `${runBatchId}-t${idx + 1}`,
          agentId: adapter.id,
          role: 'researcher',
          objective: fullPrompt,
          worktreePath: ctx.repoRoot,
          branchName: 'readonly',
          status: 'running',
        };
        const context: AgentContext = {
          worktreePath: ctx.repoRoot,
          mutationAllowed: false,
          task: {
            objective: fullPrompt,
            allowedScope: [],
            forbiddenChanges: ['*'],
            acceptanceCriteria: [],
            dependencies: [],
            completionMode: 'report',
            metadata: { effort: requestedEffort },
          },
          assignment,
          effort: requestedEffort,
          originalUserRequest: task.prompt,
          timeoutMs: 180_000,
          abortSignal: ctx.abortSignal,
        };

        try {
          const res = await adapter.execute(assignment, context);
          const durationMs = Date.now() - start;
          const ok = res.success;
          ctx.onProgress?.(
            `  ${ok ? '✔' : '✖'} [${idx + 1}/${tasks.length}] ${adapter.name}: ${task.title} (${(durationMs / 1000).toFixed(1)}s)`,
          );
          const inlineWarn = healthMonitor?.recordWorkerExecution({
            agentId: adapter.id,
            agentName: adapter.name,
            source: 'readonly',
            label: task.title,
            inputTokens: res.usage?.inputTokens,
            cachedInputTokens: res.usage?.cachedInputTokens,
            outputTokens: res.usage?.outputTokens,
            totalTokens: res.usage?.totalTokens,
            durationMs,
          });
          if (inlineWarn) ctx.onProgress?.(inlineWarn);
          const body = (
            res.normalizedOutcome?.finalResponse ||
            res.output ||
            res.message ||
            '(no output)'
          ).trim();
          return {
            index: idx + 1,
            title: task.title,
            agentId: adapter.id,
            agentName: adapter.name,
            ok,
            output: body,
            durationMs,
            tokens: res.usage?.totalTokens,
          };
        } catch (err) {
          const durationMs = Date.now() - start;
          const msg = err instanceof Error ? err.message : String(err);
          ctx.onProgress?.(
            `  ✖ [${idx + 1}/${tasks.length}] ${adapter.name}: ${task.title} (${msg.slice(0, 80)})`,
          );
          return {
            index: idx + 1,
            title: task.title,
            agentId: adapter.id,
            agentName: adapter.name,
            ok: false,
            output: `Error: ${msg}`,
            durationMs,
          };
        }
      });

      const succeeded = outcomes.filter((o) => o.ok).length;
      const totalTokens = outcomes.reduce((acc, o) => acc + (o.tokens ?? 0), 0);
      const sections = outcomes.map((o) => {
        const badge = o.ok ? 'OK' : 'FAILED';
        const secs = `${(o.durationMs / 1000).toFixed(1)}s`;
        const tok = o.tokens ? `, ${o.tokens.toLocaleString()} tokens` : '';
        return `### [${o.index}] ${o.title} — ${o.agentName} (${badge}, ${secs}${tok})\n${o.output}`;
      });

      return {
        ok: succeeded > 0,
        output: [
          `Read-only multi-agent batch finished: ${succeeded}/${outcomes.length} succeeded${totalTokens ? ` (${totalTokens.toLocaleString()} total tokens)` : ''}.`,
          '',
          ...sections,
        ].join('\n'),
        data: {
          succeeded,
          total: outcomes.length,
          agentsUsed: outcomes.map((o) => o.agentId),
        },
      };
    },
  };

  return [listAgentsTool, dispatchReadOnlyAgentsTool];
}
