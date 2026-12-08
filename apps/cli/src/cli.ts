import * as path from 'node:path';
import { Command } from 'commander';
import {
  loadConfig,
  generateRunId,
  resolveOpenAIApiKey,
  resolveOpenAIBaseUrl,
  resolveRouterModel,
  getGlobalStateDatabasePath,
  TASKFORGE_VERSION,
  parseTokenCount,
  markSecurityNoticeShown,
  type TaskForgeConfig,
} from '@taskforge/shared';
import { ProcessRunner } from '@taskforge/execution';
import {
  TaskForgeDatabase,
  RunRepository,
  GoalRepository,
  TaskRepository,
  AssignmentRepository,
  ExecutionRepository,
  EventRepository,
  VerificationRepository,
  WorkspaceRepository,
  InteractionRepository,
  AgentAvailabilityRepository,
} from '@taskforge/persistence';
import {
  GitService,
  WorktreeManager,
  RepositoryAnalyzer,
  RepositoryIndexer,
  parseAgeSpec,
  detectProjectSetup,
  runCheckCommand,
  calibrateScriptTests,
  scriptLoopCommand,
  renderProjectConfig,
  writeProjectConfig,
  hasProjectConfig,
  PROJECT_CONFIG_RELATIVE_PATH,
} from '@taskforge/workspace';
import {
  AgentRegistry,
  AgentDetector,
  FakeAgent,
  AgentQuotaTracker,
  createAgentModelCaller,
} from '@taskforge/agents';
import { SemanticPlanner } from '@taskforge/planner';
import {
  OpenAIRoutingProvider,
  AdaptiveRoutingProvider,
  StaticRoutingProvider,
  type RoutingProvider,
} from '@taskforge/router';
import { TaskGraph, Task } from '@taskforge/core';
import { VerificationRunner } from '@taskforge/verification';
import {
  IntegrationService,
  GitHubWorkflowService,
  DeliveryService,
} from '@taskforge/integration';
import {
  DeterministicScheduler,
  RunOrchestrator,
  describeRunFailures,
  formatRunFailureLines,
  findPriorRunContext,
  renderPriorContext,
  resolveRunRef,
  describeRunConfidence,
  formatRunConfidence,
  planRunRepair,
  repairRun,
} from '@taskforge/scheduler';
import {
  AgenticShell,
  InteractiveShell,
  TuiDashboard,
  runDashStream,
  theme,
  colors,
  summarizeGoal,
  LocalWebCockpitServer,
  TaskForgeMcpServer,
  LocalDaemonController,
  ScheduleStore,
  TaskForgeClient,
} from '@taskforge/conversation';
import { TelemetryCollector, PerformanceEngine, computeInsights, formatInsights } from '@taskforge/telemetry';
import { runSetup } from './setup.js';
import { runSelftest } from './selftest.js';
import { isRunningInContainer } from './isolation.js';

/**
 * Headless commands must survive Ctrl-C gracefully: the first SIGINT/SIGTERM
 * aborts the run (agents are stopped, the run is marked cancelled and can be
 * continued with `tf resume`); a second one exits immediately. Without this,
 * node dies at once and agent processes (which run in their own process
 * groups) keep running, orphaned, while the run stays "running" forever.
 */
export function installGracefulAbort(label: string): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  let received = 0;
  const handler = (name: NodeJS.Signals) => {
    received++;
    if (received > 1) {
      console.error(`\nReceived ${name} again: exiting immediately.`);
      process.exit(130);
    }
    console.error(`\nReceived ${name}: stopping ${label} (press Ctrl-C again to force exit)...`);
    controller.abort();
  };
  const onInt = () => handler('SIGINT');
  const onTerm = () => handler('SIGTERM');
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  return {
    signal: controller.signal,
    dispose: () => {
      process.removeListener('SIGINT', onInt);
      process.removeListener('SIGTERM', onTerm);
    },
  };
}

const AGENT_PLANNING_TIMEOUT_MS = 180_000;

/**
 * Builds the same semantic planner and router stack the interactive REPL uses,
 * so headless `tf run` / `tf issue` split multi-area goals into real parallel
 * tasks (using OpenAI or agent-backed planning) instead of falling back to the
 * 2-task serial HeuristicPlanner. Skipped in `--fake` mode to stay offline.
 */
export function buildHeadlessPlannerAndRouter(
  repoRoot: string,
  config: TaskForgeConfig,
  options: { fake?: boolean; db?: TaskForgeDatabase } = {},
): {
  agentRegistry?: AgentRegistry;
  planner?: SemanticPlanner;
  router?: RoutingProvider;
} {
  if (options.fake) return {};
  const agentRegistry = new AgentRegistry(true, config.agents);
  const openaiApiKey =
    config.router.provider === 'static' ? undefined : resolveOpenAIApiKey(config);
  const openaiBaseUrl = resolveOpenAIBaseUrl(config);
  const routerModel = resolveRouterModel(config);
  const planner = new SemanticPlanner({
    apiKey: openaiApiKey,
    baseUrl: openaiBaseUrl,
    model: process.env.PLANNER_MODEL || routerModel,
    timeoutMs: (config.router.timeoutSeconds ?? 60) * 1000,
    maxTasks: config.planner?.maxTasks,
    agentPlanning: config.planner?.agentPlanning,
    agentCaller: createAgentModelCaller(agentRegistry, {
      cwd: repoRoot,
      timeoutMs: AGENT_PLANNING_TIMEOUT_MS,
    }),
  });
  let router: RoutingProvider;
  if (config.router.adaptive && options.db) {
    router = new AdaptiveRoutingProvider(new PerformanceEngine(options.db));
  } else if (
    (config.router.provider === 'openai' || config.router.provider === 'ollama') &&
    openaiApiKey
  ) {
    router = new OpenAIRoutingProvider(openaiApiKey, routerModel, 15000, {
      baseUrl: openaiBaseUrl,
    });
  } else {
    router = new StaticRoutingProvider();
  }
  return { agentRegistry, planner, router };
}

/** Shown by every command that needs a repository. */
const NOT_A_GIT_REPO =
  'This folder is not a git repository.\nNext: cd into your project, or run `git init` here, then try again. (`tf setup` walks through the first-time checks.)';

/** Prints what a run actually spent, against the plan's estimate and the budget. */
export function printRunSpend(db: TaskForgeDatabase, runId: string, budget?: number): void {
  try {
    console.log(`${colors.dim}${new TelemetryCollector(db).formatSpendLine(runId, budget)}${colors.reset}`);
  } catch {
    // Spend reporting is informational and must never change the outcome.
  }
}

/** Prints how a run's changes were (not) checked and returns the headline. */
function printRunConfidence(db: TaskForgeDatabase, runId: string): 'verified' | 'partly_verified' | 'unverified' | 'not_applicable' {
  const confidence = describeRunConfidence(
    {
      taskRepo: new TaskRepository(db),
      verificationRepo: new VerificationRepository(db),
      eventRepo: new EventRepository(db),
    },
    runId,
  );
  const goalId = new RunRepository(db).get(runId)?.goalId;
  const goal = goalId ? new GoalRepository(db).get(goalId)?.description : undefined;
  console.log('');
  for (const line of formatRunConfidence(confidence, goal)) {
    const t = line.trimStart();
    const color = t.startsWith('✔') ? colors.green : t.startsWith('⚠') || line.startsWith('Not verified') || line.startsWith('Partly') ? colors.yellow : '';
    console.log(color ? `${color}${line}${colors.reset}` : line.endsWith(':') ? `${colors.bold}${line}${colors.reset}` : line);
  }
  console.log('');
  return confidence.headline;
}

/** Asks a yes/no question on the terminal. Unless `defaultYes`, anything but y/yes is a no. */
async function confirmOnTerminal(question: string, defaultYes = false): Promise<boolean> {
  const readline = await import('node:readline/promises');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(question)).trim().toLowerCase();
    if (defaultYes && answer === '') return true;
    return answer === 'y' || answer === 'yes';
  } finally {
    rl.close();
  }
}

/** Reads --budget; exits with a clear message when it is not a token amount. */
function parseBudgetOption(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = parseTokenCount(value);
  if (!parsed) {
    console.error(`--budget expects a number of tokens such as 500000, 500k or 1.5m (got "${value}"). Example: --budget 500k`);
    process.exit(1);
  }
  return parsed;
}

/** Prints why a run did not complete (which task failed and the recorded reason). */
export function printRunFailures(db: TaskForgeDatabase, runId: string): void {
  const lines = formatRunFailureLines(
    describeRunFailures(
      { taskRepo: new TaskRepository(db), eventRepo: new EventRepository(db) },
      runId,
    ),
    runId,
    { repoRoot: process.cwd() },
  );
  if (lines.length === 0) return;
  console.log('');
  lines.forEach((line, index) =>
    console.log(index === 0 ? `${colors.bold}${line}${colors.reset}` : line.trimStart().startsWith('✖') ? `${colors.red}${line}${colors.reset}` : `${colors.dim}${line}${colors.reset}`),
  );
}

export function createCli(): Command {
  const program = new Command();

  program
    .name('tf')
    .alias('taskforge')
    .description('TaskForge: Agentic coordinator & multi-agent git-worktree engine')
    .version(TASKFORGE_VERSION)
    .option('--new', 'Start a fresh session: earlier runs are not offered as context to new requests', false)
    .option('--resume <id>', 'Resume a saved work session (list sessions with /sessions)')
    .option('--plan', 'Start in plan mode: inspect and plan without workspace edits', false)
    .option('-y, --yes', 'Auto-approve mutating tool calls (shell, edits, worktrees, delivery) without prompting', false)
    .option('--auto-approve', 'Alias for --yes: skip interactive approval prompts', false)
    .option('--legacy', 'Launch the legacy v1 InteractiveShell instead of the default v2 AgenticShell', false)
    .action(async (options: { new?: boolean; resume?: string; plan?: boolean; yes?: boolean; autoApprove?: boolean; legacy?: boolean }) => {
      if (options.new && options.resume) program.error('--new and --resume cannot be used together.');
      if (options.legacy && (options.resume || options.plan)) program.error('--resume and --plan belong to the default agent CLI; remove --legacy.');
      if (options.legacy) {
        const legacyShell = new InteractiveShell({ freshSession: options.new ?? false });
        await legacyShell.start();
        process.exit(0);
      }
      const shell = new AgenticShell({
        freshSession: options.new ?? false,
        sessionId: options.resume,
        mode: options.plan ? 'plan' : undefined,
        autoApprove: Boolean(options.yes || options.autoApprove),
      });
      await shell.start();
      process.exit(0);
    });

  // tf clean
  program
    .command('clean')
    .description('Clean up all orphaned TaskForge worktrees and temporary assignment branches')
    .action(async () => {
      const repoRoot = process.cwd();
      const wtManager = new WorktreeManager(repoRoot, loadConfig().execution.worktreesDir);
      const count = await wtManager.cleanOrphanedWorktreesAndBranches();
      console.log(`\n  ${colors.brand}✦ ${colors.bold}TaskForge Workspace Cleanup${colors.reset}`);
      console.log(
        `  ${colors.green}✔${colors.reset} Cleaned up ${count} temporary TaskForge branches and worktrees.\n`,
      );
    });

  /** Resolves `last`, `#2`, an id or a unique id fragment; explains and exits when it cannot. */
  const resolveRunOrExit = (db: TaskForgeDatabase, ref: string): string => {
    const resolved = resolveRunRef(new RunRepository(db), ref);
    if ('error' in resolved) {
      console.error(`\n${resolved.error}\n`);
      db.close();
      return process.exit(1);
    }
    return resolved.runId;
  };

  // tf runs
  program
    .command('runs')
    .description('List past execution runs and their git integration branches')
    .action(() => {
      const config = loadConfig();
      const db = new TaskForgeDatabase(config.execution.databasePath);
      const runRepo = new RunRepository(db);
      const goalRepo = new GoalRepository(db);
      const runs = runRepo.listAll();
      if (runs.length === 0) {
        console.log('\n  No execution runs recorded yet.\n');
        db.close();
        return;
      }
      console.log(`\n  ${colors.brand}✦ ${colors.bold}TaskForge Runs History${colors.reset}`);
      console.log(`  ${colors.darkGray}${'─'.repeat(64)}${colors.reset}`);
      const deliveryService = new DeliveryService(process.cwd(), new GitService(process.cwd()), runRepo);
      for (const [position, r] of runs.slice(0, 10).entries()) {
        const goal = r.goalId ? goalRepo.get(r.goalId) : undefined;
        const statusColor =
          r.status === 'completed'
            ? colors.green
            : r.status === 'failed'
              ? colors.red
              : r.status === 'abandoned'
                ? colors.dim
                : colors.yellow;
        console.log(
          `  ${colors.dim}#${position + 1}${colors.reset} ${colors.bold}${r.id}${colors.reset} [${statusColor}${r.status.toUpperCase()}${colors.reset}] ${colors.dim}(${r.createdAt.slice(0, 19).replace('T', ' ')})${colors.reset}`,
        );
        if (goal) {
          console.log(`    ${colors.dim}Goal:${colors.reset}   ${summarizeGoal(goal.description)}`);
        }
        // Only runs that produced something to deliver have a branch and an
        // apply step; failed or read-only runs do not.
        const delivery = deliveryService.getDelivery(r.id);
        if (delivery) {
          console.log(`    ${colors.dim}Branch:${colors.reset} ${colors.cyan}${delivery.branch}${colors.reset}`);
          if (delivery.status === 'applied') {
            console.log(
              `    ${colors.dim}Delivery:${colors.reset} ${colors.green}✔ applied${colors.reset} to ${delivery.targetBranch}${delivery.appliedCommit ? ` (${delivery.appliedCommit.slice(0, 7)})` : ''}`,
            );
          } else if (delivery.status === 'pr_created') {
            console.log(`    ${colors.dim}Delivery:${colors.reset} ${colors.cyan}PR opened${colors.reset}${delivery.prUrl ? ` ${delivery.prUrl}` : ''}`);
          } else if (delivery.status === 'reverted') {
            console.log(`    ${colors.dim}Delivery:${colors.reset} ${colors.yellow}↩ undone${colors.reset} (reverted by ${delivery.revertCommit?.slice(0, 7) ?? 'a revert commit'})`);
          } else if (delivery.status === 'discarded') {
            console.log(`    ${colors.dim}Delivery:${colors.reset} ${colors.dim}discarded${colors.reset}`);
          } else {
            console.log(`    ${colors.dim}Apply:${colors.reset}  ${colors.green}tf apply ${r.id}${colors.reset}`);
          }
        } else if (r.status === 'abandoned') {
          console.log(`    ${colors.dim}Abandoned: not offered by tf resume.${colors.reset}`);
        } else if (r.status === 'failed' || r.status === 'cancelled' || r.status === 'running') {
          console.log(`    ${colors.dim}Nothing to apply. To continue it: tf resume ${r.id} (or tf abandon ${r.id})${colors.reset}`);
        } else {
          console.log(`    ${colors.dim}Nothing to apply (no changes to deliver).${colors.reset}`);
        }
        console.log('');
      }
      if (runs.length > 10) {
        console.log(`  ${colors.dim}Showing the 10 most recent of ${runs.length} runs.${colors.reset}\n`);
      }
      console.log(`  ${colors.dim}Refer to a run by number or \`last\`: tf resume 2, tf apply last, tf inspect #3.${colors.reset}`);
      console.log(`  ${colors.darkGray}${'─'.repeat(64)}${colors.reset}\n`);
      db.close();
    });

  // tf doctor
  program
    .command('doctor')
    .description('Run environment, provider and workspace diagnostic checks')
    .action(async () => {
      console.log(`\n  ${colors.brand}✦ ${colors.bold}TaskForge Environment Doctor${colors.reset}`);
      console.log(`  ${colors.dim}System and harness diagnostic verification${colors.reset}\n`);

      // 1. Node check
      const nodeVer = process.version;
      console.log(
        `  ${colors.bold}Node.js Runtime:${colors.reset}    ${nodeVer} (>= 22.0.0 required) - ${colors.green}✔ OK${colors.reset}`,
      );

      // Where the agents run decides what they can read; say so before anything else.
      if (isRunningInContainer()) {
        console.log(
          `  ${colors.bold}Isolation:${colors.reset}         container - agents do not see your host HOME - ${colors.green}✔ OK${colors.reset}`,
        );
      } else {
        console.log(
          `  ${colors.bold}Isolation:${colors.reset}         ${colors.yellow}none${colors.reset} - agents run as your user and can read ~/.ssh, ~/.aws, ... (use scripts/tf-container.sh; see SECURITY.md)`,
        );
      }

      // 2. Git check
      const repoRoot = process.cwd();
      const gitService = new GitService(repoRoot);
      const isGit = await gitService.isGitRepo();
      if (!isGit) {
        console.log(
          `  ${colors.bold}Git Repository:${colors.reset}     ${colors.red}✖ NOT A GIT REPOSITORY${colors.reset} (Run inside a git project)`,
        );
      } else {
        const status = await gitService.getStatus();
        const cleanBadge = status.isClean
          ? `${colors.green}clean${colors.reset}`
          : `${colors.yellow}modified${colors.reset}`;
        console.log(
          `  ${colors.bold}Git Repository:${colors.reset}     ${colors.green}✔ OK${colors.reset} (${colors.yellow}${status.currentBranch}${colors.reset} • ${status.headCommit.slice(0, 7)} • ${cleanBadge})`,
        );
      }

      // 3. SQLite check
      try {
        const db = new TaskForgeDatabase(':memory:');
        db.close();
        console.log(
          `  ${colors.bold}SQLite Database:${colors.reset}    ${colors.green}✔ OK${colors.reset}`,
        );
      } catch (err) {
        console.log(
          `  ${colors.bold}SQLite Database:${colors.reset}    ${colors.red}✖ FAILED (${(err as Error).message})${colors.reset}`,
        );
      }

      // 3b. Optional project config
      console.log(
        hasProjectConfig(repoRoot)
          ? `  ${colors.bold}Project Config:${colors.reset}     ${colors.green}✔ ${PROJECT_CONFIG_RELATIVE_PATH}${colors.reset}`
          : `  ${colors.bold}Project Config:${colors.reset}     ${colors.dim}none (optional; defaults in use). Run \`tf init\` to create one.${colors.reset}`,
      );

      // 4. Repository Analyzer
      try {
        const analyzer = new RepositoryAnalyzer(repoRoot, gitService);
        const profile = await analyzer.analyze();
        console.log(`  ${colors.bold}Workspace Profile:${colors.reset}  ${profile.summary}`);
        if (profile.testCommands.length > 0) {
          console.log(
            `  ${colors.bold}Test Command:${colors.reset}       ${colors.dim}${profile.testCommands[0]}${colors.reset}`,
          );
        }
      } catch {
        // ignore
      }

      // 5. Agent Detection. Hydrate the durable quota/circuit state first so
      // doctor does not report an exhausted provider as ready after a restart.
      const availabilityDb = new TaskForgeDatabase(getGlobalStateDatabasePath());
      AgentQuotaTracker.getInstance().configureStore(
        new AgentAvailabilityRepository(availabilityDb),
      );
      const registry = new AgentRegistry(true, loadConfig().agents);
      const reports = await AgentDetector.detect(registry.list());
      console.log(`\n  ${colors.bold}Agent Harness Detection:${colors.reset}`);
      for (const rep of reports) {
        console.log(
          `    ${theme.agentPill(rep.id, rep.name, rep.ready, rep.quotaStatus, rep.quotaReason)}`,
        );
      }
      availabilityDb.close();
      console.log(
        `\n  ${colors.green}✔${colors.reset} ${colors.bold}Diagnostic complete.${colors.reset}\n`,
      );
    });

  // tf agents reset <agent>
  program
    .command('agents')
    .description('Agent availability: `tf agents reset <agent>` forgets a failure TaskForge recorded for it')
    .argument('<action>', 'reset')
    .argument('[agent]', 'agent id, as shown by tf doctor (claude, codex, agy, ...)')
    .action((action: string, agentId?: string) => {
      if (action !== 'reset' || !agentId) {
        console.error('Usage: tf agents reset <agent>   (agent ids are shown by `tf doctor`)');
        process.exitCode = 1;
        return;
      }
      const availabilityDb = new TaskForgeDatabase(getGlobalStateDatabasePath());
      try {
        const tracker = AgentQuotaTracker.getInstance();
        tracker.configureStore(new AgentAvailabilityRepository(availabilityDb));
        const before = tracker.getQuotaStatus(agentId);
        if (before.status === 'ready') {
          console.log(`\n  ${agentId} has no recorded failure; nothing to reset.\n`);
          return;
        }
        tracker.recordSuccess(agentId);
        console.log(
          `\n  ${colors.green}✔${colors.reset} Forgot the recorded ${before.status.replace('_', ' ')} for ${colors.bold}${agentId}${colors.reset}. It will be tried again on the next task; if it really fails, TaskForge records it again.\n`,
        );
      } finally {
        availabilityDb.close();
      }
    });

  // tf setup
  program
    .command('setup')
    .description('Guided first-time setup: checks the environment, creates the project config and runs a small read-only test task')
    .option('-y, --yes', 'Accept the defaults without asking (also runs the test task)', false)
    .option('--no-smoke', 'Skip the small test task')
    .action(async (options: { yes?: boolean; smoke?: boolean }) => {
      const repoRoot = process.cwd();
      const outcome = await runSetup({
        interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
        yes: options.yes ?? false,
        smoke: options.smoke !== false,
        isGitRepo: () => new GitService(repoRoot).isGitRepo(),
        hasConfig: () => hasProjectConfig(repoRoot),
        readyAgents: async () => {
          const availabilityDb = new TaskForgeDatabase(getGlobalStateDatabasePath());
          try {
            AgentQuotaTracker.getInstance().configureStore(new AgentAvailabilityRepository(availabilityDb));
            const registry = new AgentRegistry(true, loadConfig().agents);
            const reports = await AgentDetector.detect(registry.list());
            return reports.filter((r) => r.ready).map((r) => r.id);
          } finally {
            availabilityDb.close();
          }
        },
        ask: (question, defaultYes) => confirmOnTerminal(question, defaultYes),
        runCommand: (args) => createCli().parseAsync(args, { from: 'user' }).then(() => undefined),
        noticeShown: markSecurityNoticeShown,
        log: (line) => console.log(line),
      });
      if (outcome.status === 'needs_attention') process.exitCode = 1;
    });

  // tf selftest
  program
    .command('selftest')
    .description('Prove the whole pipeline on a throwaway project with your real agents (capped), before using it on real work')
    .option('--agent <id>', 'Use this agent (claude, codex, agy); default: the first one that is ready')
    .option('--fake', 'Use a built-in fake agent: checks the pipeline without calling any provider', false)
    .option('--budget <tokens>', 'Token cap for the run', '150k')
    .option('--keep', 'Keep the throwaway project for inspection', false)
    .option('-y, --yes', 'Do not ask before using a real agent', false)
    .action(async (options: { agent?: string; fake?: boolean; budget?: string; keep?: boolean; yes?: boolean }) => {
      const budget = parseBudgetOption(options.budget) ?? 150_000;
      const fake = options.fake ?? false;
      if (!fake && !options.yes) {
        const price = `a real agent works on a tiny throwaway project, capped at ${budget.toLocaleString('en-US')} tokens (usually well under that)`;
        if (!(process.stdin.isTTY && process.stdout.isTTY)) {
          console.log(`\nThe self-test calls a provider: ${price}. Re-run with --yes to go ahead, or --fake to check the pipeline without calling anything.\n`);
          process.exitCode = 1;
          return;
        }
        if (!(await confirmOnTerminal(`The self-test calls a provider: ${price}. Run it? [Y/n] `, true))) {
          console.log('\nNot run. `tf selftest --fake` checks the pipeline without calling anything.\n');
          return;
        }
      }
      const registryFor = () => {
        const availabilityDb = new TaskForgeDatabase(getGlobalStateDatabasePath());
        AgentQuotaTracker.getInstance().configureStore(new AgentAvailabilityRepository(availabilityDb));
        return { registry: new AgentRegistry(true, loadConfig().agents), availabilityDb };
      };
      let held: ReturnType<typeof registryFor> | undefined;
      try {
        const result = await runSelftest({
          fake,
          agentId: options.agent,
          budget,
          keep: options.keep ?? false,
          readyAgents: async () => {
            held = registryFor();
            const reports = await AgentDetector.detect(held.registry.list());
            // Prefer Claude, then Codex, then the rest, so the default is predictable.
            const order = ['claude', 'codex', 'agy'];
            return reports
              .filter((r) => r.ready)
              .sort((a, b) => (order.indexOf(a.id) + 1 || 99) - (order.indexOf(b.id) + 1 || 99))
              .map((r) => ({ id: r.id, name: r.name }));
          },
          createAgent: (id) => held?.registry.get(id),
          log: (line) => console.log(line),
        });
        if (!result.passed) process.exitCode = 1;
      } finally {
        held?.availabilityDb.close();
      }
    });

  // tf health
  program
    .command('health')
    .description('Inspect system health for Router, agents, and local database')
    .action(async () => {
      const shell = new InteractiveShell();
      const output = await shell.handleInput('/health');
      console.log(`\n${output}\n`);
    });

  // tf cleanup
  program
    .command('cleanup')
    .description('Explicit cleanup of worktrees and transient TaskForge artifacts')
    .option('--force', 'Force removal of worktrees', false)
    .option('--prune', 'Only remove stale TaskForge worktrees and temporary branches by age', false)
    .option('--older-than <age>', 'Age threshold for --prune (e.g. 12h, 7d, 2w)', '7d')
    .option('--dry-run', 'With --prune: list what would be removed without removing it', false)
    .action(
      async (options: {
        force?: boolean;
        prune?: boolean;
        olderThan?: string;
        dryRun?: boolean;
      }) => {
      const repoRoot = process.cwd();
      const config = loadConfig();
      const worktreeManager = new WorktreeManager(repoRoot, config.execution.worktreesDir);

      if (options.prune) {
        let olderThanMs: number;
        try {
          olderThanMs = parseAgeSpec(options.olderThan ?? '7d');
        } catch (err) {
          console.error(`Error: ${(err as Error).message}`);
          process.exit(1);
        }
        const report = await worktreeManager.pruneStale({
          olderThanMs,
          dryRun: options.dryRun,
        });
        const verb = report.dryRun ? 'Would remove' : 'Removed';
        for (const p of [...report.worktrees, ...report.directories]) console.log(`  ${p}`);
        for (const b of report.branches) console.log(`  branch ${b}`);
        console.log(
          `${verb} ${report.worktrees.length} worktree(s), ${report.directories.length} leftover director${report.directories.length === 1 ? 'y' : 'ies'} and ${report.branches.length} temporary branch(es) older than ${options.olderThan ?? '7d'}.`,
        );
        return;
      }

      await worktreeManager.prune();

      // Only worktrees under the configured TaskForge worktrees dir are touched;
      // linked worktrees you created yourself are left alone.
      const paths = await worktreeManager.listManagedWorktrees();
      for (const p of paths) {
        await ProcessRunner.run({
          command: 'git',
          args: ['worktree', 'remove', options.force ? '--force' : '', p].filter(Boolean),
          cwd: repoRoot,
        });
      }

      await worktreeManager.prune();
      console.log(`Cleaned up ${paths.length} transient worktrees.`);
    },
    );

  // tf init
  program
    .command('init')
    .description('Create an optional .taskforge/config.yaml for this project (shows it before writing)')
    .option('-y, --yes', 'Write without asking for confirmation', false)
    .option('--print', 'Only print the proposed file; write nothing', false)
    .option('--check', 'Run each detected command once and report whether it works', false)
    .option('--check-timeout <seconds>', 'With --check: stop a command after this many seconds', '120')
    .option('--force', 'Overwrite an existing config', false)
    .action(async (options: { yes?: boolean; print?: boolean; check?: boolean; checkTimeout?: string; force?: boolean }) => {
      const repoRoot = process.cwd();

      if (hasProjectConfig(repoRoot) && !options.force) {
        console.log(
          `\n  ${PROJECT_CONFIG_RELATIVE_PATH} already exists. Edit it directly, or run \`tf init --force\` to replace it.\n`,
        );
        return;
      }

      const setup = detectProjectSetup(repoRoot);

      console.log(`\n  ${colors.brand}✦ ${colors.bold}TaskForge project setup${colors.reset}`);
      console.log(
        `  ${colors.dim}${PROJECT_CONFIG_RELATIVE_PATH} is optional: TaskForge works with its defaults. It mainly tells TaskForge how to verify code changes in this project.${colors.reset}\n`,
      );
      if (setup.stacks.length === 0) {
        console.log('  Detected: nothing recognizable (the file will contain commented examples).');
      } else {
        for (const stack of setup.stacks) {
          console.log(`  Detected: ${stack.label}${stack.autoDiscovered ? ' (TaskForge finds these checks itself)' : ''}`);
        }
      }
      console.log('');

      if (options.check) {
        const timeoutSeconds = Math.max(5, parseInt(options.checkTimeout ?? '120', 10) || 120);
        const abort = installGracefulAbort('the check');

        // Script-style suites: run each file on its own and keep only those that pass here.
        for (const stack of setup.stacks.filter((st) => st.scriptTests)) {
          const suite = stack.scriptTests!;
          console.log(`  --check: running ${suite.files.length} test scripts one by one (${stack.label})`);
          console.log(
            `  ${colors.dim}(each stops after ${Math.min(timeoutSeconds, 60)}s; Ctrl-C to stop; only the ones that pass are kept)${colors.reset}`,
          );
          const calibration = await calibrateScriptTests({
            repoRoot,
            dir: suite.dir,
            python: suite.python,
            files: suite.files,
            timeoutSecondsPerFile: Math.min(timeoutSeconds, 60),
            signal: abort.signal,
            onFile: (file, outcome, why) =>
              console.log(
                outcome === 'passed'
                  ? `  ${colors.green}✔${colors.reset} ${file}`
                  : `  ${colors.red}✖${colors.reset} ${file} ${colors.dim}${why ?? ''}${colors.reset}`,
              ),
          });
          if (abort.signal.aborted) {
            console.log(`  ${colors.yellow}■${colors.reset} stopped before finishing. Nothing was written.\n`);
            process.exitCode = 130;
            abort.dispose();
            return;
          }
          suite.files = calibration.passed;
          suite.excluded = calibration.failed;
          stack.note =
            'Calibrated by `tf init --check`: only the test scripts that passed in this environment are listed. ' +
            'They run one by one (python test_x.py), not with pytest.';
          stack.commands =
            calibration.passed.length > 0
              ? [scriptLoopCommand(suite.dir, suite.python, calibration.passed)]
              : [];
          console.log(
            `  ${calibration.passed.length} passed, ${calibration.failed.length} left out (listed in the file as comments).\n`,
          );
        }

        const commands = setup.stacks.filter((st) => !st.scriptTests).flatMap((stack) => stack.commands);
        if (commands.length === 0 && !setup.stacks.some((st) => st.scriptTests)) {
          console.log('  --check: no detected command to run.\n');
        }
        for (const command of commands) {
          console.log(`  --check: running ${command}`);
          console.log(
            `  ${colors.dim}(runs the command once in this project; stops after ${timeoutSeconds}s; Ctrl-C to stop it now)${colors.reset}`,
          );
          let shown = 0;
          const result = await runCheckCommand(command, {
            cwd: repoRoot,
            timeoutSeconds,
            signal: abort.signal,
            onOutput: (chunk) => {
              // Show the first lines live so it is clear something is happening.
              for (const line of chunk.split('\n').filter((l) => l.trim())) {
                if (shown < 12) console.log(`  ${colors.dim}│ ${line.slice(0, 160)}${colors.reset}`);
                else if (shown === 12) console.log(`  ${colors.dim}│ ... (more output hidden; the last lines are shown at the end)${colors.reset}`);
                shown++;
              }
            },
            onHeartbeat: (seconds) =>
              console.log(`  ${colors.dim}… still running (${seconds}s)${colors.reset}`),
          });
          const seconds = (result.durationMs / 1000).toFixed(1);
          if (result.status === 'passed') {
            console.log(`  ${colors.green}✔${colors.reset} works (exit 0, ${seconds}s)\n`);
          } else if (result.status === 'cancelled') {
            console.log(`  ${colors.yellow}■${colors.reset} stopped before finishing. Nothing was written.\n`);
            process.exitCode = 130;
            break;
          } else {
            const why =
              result.status === 'timeout'
                ? `timed out after ${timeoutSeconds}s (it may be waiting for a service, a database or input)`
                : `failed (exit ${result.exitCode}, ${seconds}s)`;
            console.log(`  ${colors.red}✖${colors.reset} ${why}. Fix the command before relying on it:`);
            for (const line of result.tail) console.log(`    ${line.slice(0, 160)}`);
            if (result.tip) console.log(`\n  ${colors.yellow}Tip:${colors.reset} ${result.tip}`);
            console.log('');
            process.exitCode = 2;
          }
        }
        abort.dispose();
      }

      const content = renderProjectConfig(setup);
      console.log(`\n  ${colors.dim}--- proposed ${PROJECT_CONFIG_RELATIVE_PATH} ---${colors.reset}`);
      console.log(content.split('\n').map((l) => `  ${l}`).join('\n'));
      console.log(`  ${colors.dim}--- end ---${colors.reset}\n`);

      if (options.print) return;

      let confirmed = Boolean(options.yes);
      if (!confirmed) {
        if (!process.stdin.isTTY) {
          console.log('  Not writing: no terminal to ask for confirmation. Re-run with --yes to write it.\n');
          process.exitCode = 1;
          return;
        }
        const rl = (await import('node:readline/promises')).createInterface({
          input: process.stdin,
          output: process.stdout,
        });
        const answer = (await rl.question(`  Write ${PROJECT_CONFIG_RELATIVE_PATH}? [Y/n] `)).trim().toLowerCase();
        rl.close();
        confirmed = answer === '' || answer === 'y' || answer === 'yes';
      }
      if (!confirmed) {
        console.log('\n  Nothing written. TaskForge will keep using its defaults.\n');
        return;
      }

      const written = writeProjectConfig(repoRoot, content, options.force);
      await new GitService(repoRoot).ensureLocalExclude('.taskforge/');
      console.log(`\n  ${colors.green}✔${colors.reset} Wrote ${path.relative(repoRoot, written)}`);
      console.log('  Review it, then run `tf doctor` to check your setup.\n');
    });

  // tf exec [goal]
  program
    .command('exec [goal]')
    .description('Execute engineering objective in headless automation mode')
    .option('-y, --yes', 'Automatically confirm plan and non-interactive permissions', false)
    .option('-c, --concurrency <number>', 'Maximum parallel tasks', '3')
    .option('--fake', 'Use FakeAgents for deterministic execution', false)
    .action(
      async (
        goalText?: string,
        options?: { yes?: boolean; concurrency?: string; fake?: boolean },
      ) => {
        const repoRoot = process.cwd();
        const config = loadConfig();
        if (options?.concurrency) {
          config.execution.maxParallelTasks = parseInt(options.concurrency, 10);
        }

        const gitService = new GitService(repoRoot);
        const isGit = await gitService.isGitRepo();
        if (!isGit) {
          console.error(NOT_A_GIT_REPO);
          process.exit(1);
        }

        const headCommit = await gitService.getHeadCommit();
        const runId = generateRunId();
        console.log(`Starting TaskForge run: ${runId}`);
        console.log(`Base commit: ${headCommit.slice(0, 7)}`);

        const db = new TaskForgeDatabase(config.execution.databasePath);
        const runRepo = new RunRepository(db);
        const goalRepo = new GoalRepository(db);
        const taskRepo = new TaskRepository(db);
        const assignmentRepo = new AssignmentRepository(db);
        const executionRepo = new ExecutionRepository(db);
        const eventRepo = new EventRepository(db);
        const verificationRepo = new VerificationRepository(db);
        const workspaceRepo = new WorkspaceRepository(db);

        const goal = goalRepo.create({
          id: `goal-${runId}`,
          description: goalText ?? 'Deterministic goal execution',
          repository: repoRoot,
        });

        runRepo.create(runId, goal.id);

        // Task ids are global keys in the database: never reuse one from an earlier run.
        const taskId = taskRepo.transaction(() => {
          const id = `TASK-${String(taskRepo.maxNumericTaskId() + 1).padStart(2, '0')}`;
          taskRepo.reserveIds([id], runId);
          return id;
        });
        const agentRegistry = new AgentRegistry(true, config.agents);
        const preferredAgentMapping: Record<string, string> = {};
        if (options?.fake) {
          config.verification.tests = false;
          config.verification.lint = false;
          config.verification.typecheck = false;
          config.verification.review = false;
          preferredAgentMapping[taskId] = 'fake-agent';
          agentRegistry.register(
            new FakeAgent('fake-agent', 'Fake Agent', [
              {
                writeFile: {
                  path: 'taskforge-output.txt',
                  content: `Executed run ${runId} at ${new Date().toISOString()}\n`,
                },
                gitCommitMessage: `feat: completed task in run ${runId}`,
              },
            ]),
          );
        }

        const worktreeManager = new WorktreeManager(
          repoRoot,
          config.execution.worktreesDir,
          config.execution.worktreeLinks,
        );
        const verificationRunner = new VerificationRunner(verificationRepo, eventRepo);
        const integrationService = new IntegrationService(
          repoRoot,
          gitService,
          worktreeManager,
          verificationRunner,
          eventRepo,
        );

        // Define default task
        const defaultTask: Task = {
          id: taskId,
          goalId: goal.id,
          title: 'Initial Goal Execution',
          description: goal.description,
          type: 'implementation',
          status: 'accepted',
          dependencies: [],
          contract: {
            objective: goal.description,
            allowedScope: ['*'],
            forbiddenChanges: [],
            acceptanceCriteria: ['Task completes'],
            dependencies: [],
          },
          acceptanceCriteria: ['Completed'],
          reworkCount: 0,
          createdAt: new Date(),
          updatedAt: new Date(),
        };

        taskRepo.create({
          id: defaultTask.id,
          runId,
          goalId: goal.id,
          title: defaultTask.title,
          description: defaultTask.description,
          type: defaultTask.type,
          status: defaultTask.status,
          contract: defaultTask.contract,
        });

        const graph = new TaskGraph([defaultTask]);

        const abort = installGracefulAbort('execution');
        const scheduler = new DeterministicScheduler({
          abortSignal: abort.signal,
          runId,
          baseCommit: headCommit,
          repoRoot,
          config,
          graph,
          agentRegistry,
          preferredAgentMapping,
          worktreeManager,
          gitService,
          verificationRunner,
          integrationService,
          runRepo,
          taskRepo,
          assignmentRepo,
          executionRepo,
          eventRepo,
          workspaceRepo,
        });

        const result = await scheduler.run();
        abort.dispose();
        console.log(`\nRun finished with status: ${result.status}`);
        console.log(`Tasks completed: ${result.tasksCompleted}, failed: ${result.tasksFailed}`);
        if (result.integrationBranch) {
          console.log(`Integrated into branch: ${result.integrationBranch}`);
        }
        if (result.status === 'failed') printRunFailures(db, runId);

        db.close();
      },
    );

  // tf run [goal]
  program
    .command('run [goal]')
    .description(
      'Run full multi-agent orchestration pipeline: plan, negotiate, schedule, verify and integrate',
    )
    .option('-c, --concurrency <number>', 'Maximum parallel tasks', '3')
    .option('--fake', 'Force deterministic fake agent fallback', false)
    .option('--context <run>', 'Give the agents the output of an earlier run (a run id, or "last")')
    .option('--budget <tokens>', 'Stop starting new tasks after this many tokens (e.g. 500k); overrides execution.tokenBudget')
    .action(async (goalText?: string, options?: { concurrency?: string; fake?: boolean; context?: string; budget?: string }) => {
      const repoRoot = process.cwd();
      const config = loadConfig();
      if (options?.concurrency) {
        config.execution.maxParallelTasks = parseInt(options.concurrency, 10);
      }

      const gitService = new GitService(repoRoot);
      const isGit = await gitService.isGitRepo();
      if (!isGit) {
        console.error(NOT_A_GIT_REPO);
        process.exit(1);
      }

      const orchestrator = new RunOrchestrator({
        repoRoot,
        config,
        gitService,
        ...buildHeadlessPlannerAndRouter(repoRoot, config, { fake: options?.fake }),
      });

      let priorContext: { runId: string; text: string; chars: number } | undefined;
      if (options?.context) {
        const ctxDb = new TaskForgeDatabase(config.execution.databasePath);
        const found = findPriorRunContext(
          { runRepo: new RunRepository(ctxDb), goalRepo: new GoalRepository(ctxDb) },
          {
            explicitRunId: options.context === 'last' ? undefined : options.context,
            maxAgeHours: options.context === 'last' ? config.context?.maxAgeHours : Number.MAX_SAFE_INTEGER,
            maxChars: config.context?.maxChars,
          },
        );
        ctxDb.close();
        if (!found) {
          console.error(
            options.context === 'last'
              ? 'No recent completed run with a report to use as context. `tf runs` lists them; run an analysis first, or name a run: --context <number|id>.'
              : `Run ${options.context} was not found or has no recorded output. Use \`tf runs\` to list runs, or --context last.`,
          );
          process.exit(1);
        }
        priorContext = { runId: found.runId, text: renderPriorContext(found), chars: found.chars };
      }

      const budget = parseBudgetOption(options?.budget) ?? config.execution.tokenBudget;
      console.log('TaskForge Pipeline starting...');
      const abort = installGracefulAbort('the run');
      let result;
      try {
        result = await orchestrator.run(goalText ?? 'Default execution goal', {
          fakeFallback: options?.fake ?? true,
          priorContext,
          tokenBudget: budget,
          onProgress: (msg) => console.log(`[TaskForge] ${msg}`),
          abortSignal: abort.signal,
        });
      } finally {
        abort.dispose();
      }

      console.log(`\nRun completed with status: ${result.status}`);
      console.log(`Tasks: ${result.tasksCompleted} succeeded, ${result.tasksFailed} failed`);
      if (result.integrationBranch) {
        console.log(`Integration branch created: ${result.integrationBranch}`);
      }
      console.log(`Duration: ${(result.durationMs / 1000).toFixed(2)}s`);
      const spendDb = new TaskForgeDatabase(config.execution.databasePath);
      printRunSpend(spendDb, result.runId, budget);
      spendDb.close();
      if (result.status === 'failed') {
        const reportDb = new TaskForgeDatabase(config.execution.databasePath);
        printRunFailures(reportDb, result.runId);
        reportDb.close();
        process.exitCode = 1;
      }
      if (result.status === 'cancelled') {
        console.log(`Run cancelled. Continue it with: tf resume ${result.runId}`);
        process.exitCode = 130;
      }
    });

  // tf abandon <run-id>
  program
    .command('abandon <run>')
    .description('Close a failed, cancelled or interrupted run you no longer want to resume')
    .action((runRef: string) => {
      const config = loadConfig();
      const db = new TaskForgeDatabase(config.execution.databasePath);
      const runRepo = new RunRepository(db);
      const runId = resolveRunOrExit(db, runRef);
      const run = runRepo.get(runId);
      if (!run) {
        console.error(`\nRun ${runId} not found. Use \`tf runs\` to list runs.\n`);
        db.close();
        process.exitCode = 1;
        return;
      }
      if (run.status === 'completed') {
        console.error(`\nRun ${runId} is completed; there is nothing to abandon. Deliver it with tf apply / tf pr create.\n`);
        db.close();
        process.exitCode = 1;
        return;
      }
      runRepo.updateStatus(runId, 'abandoned');
      new EventRepository(db).append({
        id: `evt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        runId,
        type: 'RUN_ABANDONED',
        payload: { previousStatus: run.status },
        timestamp: new Date(),
      });
      console.log(`\n  ${colors.green}✔${colors.reset} Run ${runId} abandoned. It will no longer be offered by \`tf resume\`.`);
      console.log(
        `  ${colors.dim}Nothing was deleted: any work kept on taskforge/candidate/* branches is still there.${colors.reset}\n`,
      );
      db.close();
    });

  // tf resume [run-id]
  program
    .command('resume [run]')
    .description(
      'Resume an interrupted, cancelled or failed run: keeps integrated tasks and re-executes the rest',
    )
    .option('-c, --concurrency <number>', 'Maximum parallel tasks', '3')
    .option('--fake', 'Force deterministic fake agent fallback', false)
    .option('--fresh', 'Discard work kept from blocked tasks and start those tasks over', false)
    .option('--budget <tokens>', 'Total token cap for the run, counting what it already spent (e.g. 1.5m)')
    .action(async (runId?: string, options?: { concurrency?: string; fake?: boolean; fresh?: boolean; budget?: string }) => {
      const repoRoot = process.cwd();
      const config = loadConfig();
      if (options?.concurrency) {
        config.execution.maxParallelTasks = parseInt(options.concurrency, 10);
      }

      const gitService = new GitService(repoRoot);
      if (!(await gitService.isGitRepo())) {
        console.error(NOT_A_GIT_REPO);
        process.exit(1);
      }

      const db = new TaskForgeDatabase(config.execution.databasePath);
      const orchestrator = new RunOrchestrator({ repoRoot, config, gitService, database: db });

      let targetRunId = runId ? resolveRunOrExit(db, runId) : undefined;
      if (!targetRunId) {
        // Without an id, continue the newest run that can actually be resumed.
        // Older runs (for example from before resume checkpoints existed) are
        // skipped, and listed so the user knows why.
        const candidates = new RunRepository(db)
          .listAll()
          .filter((r) => r.status === 'failed' || r.status === 'cancelled' || r.status === 'running');
        const skipped: Array<{ id: string; reason: string }> = [];
        for (const candidate of candidates) {
          const reason = await orchestrator.checkResumable(candidate.id);
          if (!reason) {
            targetRunId = candidate.id;
            break;
          }
          skipped.push({ id: candidate.id, reason });
        }
        if (!targetRunId) {
          console.error(
            candidates.length === 0
              ? '\nNothing to resume: no failed, cancelled or interrupted runs. Use `tf runs` to see all runs.\n'
              : `\nNothing to resume: ${candidates.length} failed/cancelled run(s) were found but none can be continued:`,
          );
          for (const { id, reason } of skipped.slice(0, 5)) console.error(`  - ${reason.startsWith(`Run ${id}`) ? reason : `${id}: ${reason}`}`);
          if (skipped.length > 5) console.error(`  ... and ${skipped.length - 5} more`);
          if (skipped.length > 0) console.error('\nStart a new run instead, or use `tf runs` to inspect them.\n');
          db.close();
          process.exit(1);
        }
        if (skipped.length > 0) {
          console.log(`[TaskForge] Skipped ${skipped.length} run(s) that cannot be resumed (run 'tf resume <id>' for the reason); resuming ${targetRunId}.`);
        }
      }

      const budget = parseBudgetOption(options?.budget) ?? config.execution.tokenBudget;
      const abort = installGracefulAbort('the run');
      try {
        const result = await orchestrator.resume(targetRunId, {
          fakeFallback: options?.fake ?? false,
          freshStart: options?.fresh ?? false,
          tokenBudget: budget,
          onProgress: (msg) => console.log(`[TaskForge] ${msg}`),
          abortSignal: abort.signal,
        });
        console.log(`\nRun ${result.runId} finished with status: ${result.status}`);
        console.log(`Tasks: ${result.tasksCompleted} integrated, ${result.tasksFailed} failed`);
        if (result.integrationBranch) {
          console.log(`Integration branch: ${result.integrationBranch}`);
        }
        printRunSpend(db, result.runId, budget);
        if (result.status === 'failed') printRunFailures(db, result.runId);
        if (result.status === 'cancelled') {
          console.log(`Run cancelled. Continue it again with: tf resume ${result.runId}`);
          process.exitCode = 130;
        } else if (result.status !== 'completed') {
          process.exitCode = 1;
        }
      } catch (err) {
        console.error(`\n✖ Could not resume ${targetRunId}: ${(err as Error).message}\n`);
        process.exitCode = 1;
      } finally {
        abort.dispose();
        db.close();
      }
    });

  // tf status / tf dash
  program
    .command('status')
    .alias('dash')
    .description(
      'Display rich visual TUI dashboard of repository state, agents, worktrees, and tasks',
    )
    .option('--stream', 'Live view of the agents running now: keys 1-9 pick the agent to watch, q quits', false)
    .action(async (options: { stream?: boolean }) => {
      const repoRoot = process.cwd();
      const config = loadConfig();
      if (options.stream) {
        const streamDb = new TaskForgeDatabase(config.execution.databasePath);
        try {
          await runDashStream(streamDb);
        } finally {
          streamDb.close();
        }
        return;
      }
      const gitService = new GitService(repoRoot);
      const gitStatus = await gitService.getStatus().catch(() => ({
        currentBranch: 'unknown',
        headCommit: 'unknown',
        isClean: true,
      }));
      const registry = new AgentRegistry(true, loadConfig().agents);
      const availabilityDb = new TaskForgeDatabase(getGlobalStateDatabasePath());
      AgentQuotaTracker.getInstance().configureStore(
        new AgentAvailabilityRepository(availabilityDb),
      );
      const agents = await AgentDetector.detect(registry.list());

      const db = new TaskForgeDatabase(config.execution.databasePath);
      const runRepo = new RunRepository(db);
      const runs = runRepo.listAll();
      const latestRun = runs[0];

      const telemetry = new TelemetryCollector(db);
      const runStats = latestRun ? telemetry.getRunSummary(latestRun.id) : undefined;
      const costReport = latestRun ? telemetry.getCostReport(latestRun.id) : undefined;

      const output = TuiDashboard.render({
        repoRoot,
        branch: gitStatus.currentBranch,
        headCommit: gitStatus.headCommit,
        isClean: gitStatus.isClean,
        agents,
        runStats,
        costReport,
      });

      console.log(output);
      db.close();
      availabilityDb.close();
    });

  // tf pr create [run-id]
  program
    .command('pr')
    .description('Pull request commands')
    .command('create [run]')
    .description('Create a pull request on GitHub with verified audit evidence summary')
    .option('-b, --base <branch>', 'Base target branch', 'main')
    .option('-d, --draft', 'Create PR as draft', false)
    .action(async (runId?: string, options?: { base?: string; draft?: boolean }) => {
      const repoRoot = process.cwd();
      const config = loadConfig();
      const db = new TaskForgeDatabase(config.execution.databasePath);
      const runRepo = new RunRepository(db);

      const targetRunId = runId ? resolveRunOrExit(db, runId) : runRepo.listAll()[0]?.id;
      if (!targetRunId) {
        console.error('\nNo run found to open a pull request for. Run `tf runs` to see them, or name one: tf pr create <number|last|id>.\n');
        db.close();
        process.exit(1);
      }

      const ghService = new GitHubWorkflowService(db, repoRoot);
      const deliveryService = new DeliveryService(repoRoot, new GitService(repoRoot), runRepo);
      console.log(`Creating Pull Request for run ${targetRunId}...`);
      const headBranch = await deliveryService.prepareDeliveryBranch(targetRunId);
      const result = await ghService.createPullRequest({
        runId: targetRunId,
        targetBranch: options?.base ?? 'main',
        draft: options?.draft ?? false,
        headBranch,
      });
      if (result.success && result.prUrl && deliveryService.getDelivery(targetRunId)) {
        deliveryService.markPrCreated(targetRunId, result.prUrl);
      }

      console.log(`\n${result.message}`);
      if (!result.success && !result.prUrl) {
        console.log('\n--- Generated PR Description Markdown ---');
        console.log(result.summary);
      }
      db.close();
    });

  // tf apply [run-id]
  program
    .command('apply [run]')
    .description('Apply a completed run\'s changes to its target branch')
    .option('-y, --yes', 'Apply without asking even if the changes were not fully verified', false)
    .action(async (runId?: string, options?: { yes?: boolean }) => {
      const repoRoot = process.cwd();
      const config = loadConfig();
      const db = new TaskForgeDatabase(config.execution.databasePath);
      const runRepo = new RunRepository(db);
      const gitService = new GitService(repoRoot);
      const deliveryService = new DeliveryService(repoRoot, gitService, runRepo);

      const targetRunId = runId ? resolveRunOrExit(db, runId) : deliveryService.findLatestReady()?.runId;
      if (!targetRunId) {
        console.error('\nNo run is ready to apply. `tf runs` shows which runs have changes waiting (they list an Apply line); or name one: tf apply <number|last|id>.\n');
        db.close();
        process.exit(1);
      }

      if (deliveryService.getDelivery(targetRunId)?.status === 'ready_to_apply') {
        const headline = printRunConfidence(db, targetRunId);
        const unchecked = headline === 'unverified' || headline === 'partly_verified';
        if (unchecked && !options?.yes) {
          if (process.stdin.isTTY && process.stdout.isTTY) {
            if (!(await confirmOnTerminal('Apply anyway? Type y to apply, anything else to stop: '))) {
              console.log(`\nNot applied. Review it with: tf inspect ${targetRunId}   ·   apply later with: tf apply ${targetRunId} --yes\n`);
              db.close();
              return;
            }
          } else {
            console.error('Warning: applying changes that were not fully verified (no terminal to ask; pass --yes to silence this).');
          }
        }
      }

      try {
        const result = await deliveryService.apply(targetRunId);
        if (result.alreadyApplied) {
          console.log(`\n✔ ${targetRunId} was already applied (commit ${result.commit.slice(0, 7)}).\n`);
        } else {
          console.log(`\n✔ Applied ${targetRunId} successfully (commit ${result.commit.slice(0, 7)}).\n`);
        }
      } catch (err) {
        console.error(`\n✖ Could not apply ${targetRunId}: ${(err as Error).message}\n`);
        process.exit(1);
      } finally {
        db.close();
      }
    });

  // tf fix [run]
  program
    .command('fix [run]')
    .description('Repair what blocked a run (a missing .env, a service that is down) and continue it')
    .option('--no-resume', 'Repair only; do not continue the run')
    .action(async (runRef?: string, options?: { resume?: boolean }) => {
      const repoRoot = process.cwd();
      const config = loadConfig();
      const db = new TaskForgeDatabase(config.execution.databasePath);
      const runRepo = new RunRepository(db);
      const deps = { taskRepo: new TaskRepository(db), eventRepo: new EventRepository(db) };

      const targetRunId = runRef
        ? resolveRunOrExit(db, runRef)
        : runRepo.listAll().find((r) => r.status === 'failed' || r.status === 'cancelled')?.id;
      if (!targetRunId) {
        console.error('\nNothing to fix: no failed run. `tf runs` lists them.\n');
        db.close();
        process.exit(1);
      }

      const plan = planRunRepair(deps, repoRoot, targetRunId);
      if (plan.fixes.length === 0) {
        console.log(`\nNothing TaskForge can repair on its own for ${targetRunId}.`);
        console.log(`\`tf inspect ${targetRunId}\` shows why it stopped; \`tf resume ${targetRunId}\` continues it once the cause is fixed.\n`);
        db.close();
        process.exitCode = 1;
        return;
      }

      console.log(`\n  ${colors.brand}✦ ${colors.bold}TaskForge Fix${colors.reset} ${colors.dim}(${targetRunId})${colors.reset}`);
      for (const description of plan.descriptions) console.log(`  ${colors.green}•${colors.reset} ${description}`);
      const repair = await repairRun(deps, repoRoot, targetRunId);
      db.close();
      for (const line of repair.applied?.applied ?? []) console.log(`  ${colors.green}✔${colors.reset} ${line}`);
      for (const line of repair.applied?.failed ?? []) console.log(`  ${colors.red}✖${colors.reset} ${line}`);
      if ((repair.applied?.failed.length ?? 0) > 0) {
        console.log(`\nNot continuing: fix the ✖ above, then run \`tf fix ${targetRunId}\` again.\n`);
        process.exitCode = 1;
        return;
      }
      if (options?.resume === false) {
        console.log(`\nRepaired. Continue with: tf resume ${targetRunId}\n`);
        return;
      }
      console.log('');
      // A fresh command so the configuration just written is the one that is loaded.
      await createCli().parseAsync(['resume', targetRunId], { from: 'user' });
    });

  // tf undo [run]
  program
    .command('undo [run]')
    .description('Undo an applied run with a revert commit (nothing is rewritten); defaults to the last applied run')
    .action(async (runRef?: string) => {
      const repoRoot = process.cwd();
      const config = loadConfig();
      const db = new TaskForgeDatabase(config.execution.databasePath);
      const runRepo = new RunRepository(db);
      const deliveryService = new DeliveryService(repoRoot, new GitService(repoRoot), runRepo, new EventRepository(db));

      const targetRunId = runRef ? resolveRunOrExit(db, runRef) : deliveryService.findLatestApplied()?.runId;
      if (!targetRunId) {
        console.error('\nNo applied run to undo. Use `tf runs` to see delivery status.\n');
        db.close();
        process.exit(1);
      }
      try {
        const result = await deliveryService.undo(targetRunId);
        console.log(`\n✔ Undid ${targetRunId}: its changes were reverted with commit ${result.revertCommit.slice(0, 7)}.`);
        console.log(`  Nothing was rewritten or lost. To bring the change back: git revert ${result.revertCommit.slice(0, 7)}\n`);
      } catch (err) {
        console.error(`\n✖ Could not undo ${targetRunId}: ${(err as Error).message}\n`);
        process.exitCode = 1;
      } finally {
        db.close();
      }
    });

  // tf issue <number>
  program
    .command('issue <number>')
    .description('Import a GitHub issue and orchestrate a team to solve it')
    .option('--fake', 'Force deterministic fake agent fallback', false)
    .action(async (issueNum: string, options?: { fake?: boolean }) => {
      const repoRoot = process.cwd();
      const config = loadConfig();
      const db = new TaskForgeDatabase(config.execution.databasePath);
      const ghService = new GitHubWorkflowService(db, repoRoot);

      console.log(`Importing GitHub Issue #${issueNum}...`);
      try {
        const issue = await ghService.importIssue(issueNum);
        console.log(`Imported Issue: "${issue.title}"`);

        const availabilityDb = new TaskForgeDatabase(getGlobalStateDatabasePath());
        const orchestrator = new RunOrchestrator({
          repoRoot,
          config,
          database: db,
          availabilityDatabase: availabilityDb,
          ...buildHeadlessPlannerAndRouter(repoRoot, config, { fake: options?.fake, db }),
        });

        const result = await orchestrator.run(issue.goalText, {
          fakeFallback: options?.fake ?? true,
          onProgress: (msg) => console.log(`[TaskForge] ${msg}`),
        });

        console.log(`\nIssue run finished with status: ${result.status}`);
        if (result.integrationBranch) {
          console.log(`Integrated changes into branch: ${result.integrationBranch}`);
        }
      } catch (err) {
        console.error(`\nCould not import the issue: ${(err as Error).message}`);
        console.error('Check that the GitHub CLI is signed in (`gh auth status`) and that you are inside the repository the issue belongs to.\n');
      } finally {
        db.close();
      }
    });

  // tf insights
  program
    .command('insights')
    .description("How TaskForge is doing in this project: completion rate, what stops work, cost (local history only)")
    .option('--since <days>', 'Look back this many days', '30')
    .option('--json', 'Output the report as JSON', false)
    .action((options: { since?: string; json?: boolean }) => {
      const config = loadConfig();
      const db = new TaskForgeDatabase(config.execution.databasePath);
      const days = Math.max(1, parseInt(options.since ?? '30', 10) || 30);
      const report = computeInsights(db, { sinceDays: days });
      db.close();
      if (options.json) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }
      console.log('');
      formatInsights(report).forEach((line, i) => console.log(i === 0 ? `${colors.bold}${line}${colors.reset}` : line));
      console.log('');
    });

  // tf cost [run-id]
  program
    .command('cost [run]')
    .description('View cost breakdown and token telemetry for a run')
    .action((runId?: string) => {
      const config = loadConfig();
      const db = new TaskForgeDatabase(config.execution.databasePath);
      const runRepo = new RunRepository(db);
      const targetRunId = runId ? resolveRunOrExit(db, runId) : runRepo.listAll()[0]?.id;

      if (!targetRunId) {
        console.log('No runs recorded yet.');
      } else {
        const telemetry = new TelemetryCollector(db);
        console.log(telemetry.formatCostReport(targetRunId));
      }
      db.close();
    });

  // tf inspect <run-id>
  program
    .command('inspect [run]')
    .description('Inspect detailed structured run state, tasks, assignments and interactions')
    .option('--json', 'Output full run report as JSON', false)
    .action((runId?: string, options?: { json?: boolean }) => {
      const config = loadConfig();
      const db = new TaskForgeDatabase(config.execution.databasePath);
      const runRepo = new RunRepository(db);
      const targetRunId = runId ? resolveRunOrExit(db, runId) : runRepo.listAll()[0]?.id;

      if (!targetRunId) {
        console.log(options?.json ? '{}' : 'No runs recorded yet.');
        db.close();
        return;
      }

      const run = runRepo.get(targetRunId);
      const goalRepo = new GoalRepository(db);
      const taskRepo = new TaskRepository(db);
      const assignmentRepo = new AssignmentRepository(db);
      const verificationRepo = new VerificationRepository(db);
      const interactionRepo = new InteractionRepository(db);
      const telemetry = new TelemetryCollector(db);

      const goal = run?.goalId ? goalRepo.get(run.goalId) : undefined;
      const tasks = taskRepo.listByRun(targetRunId);
      const assignments = tasks.flatMap((t) => assignmentRepo.listByTask(t.id));
      const interactions = interactionRepo.listAllRequests(targetRunId);
      const metrics = telemetry.getRunSummary(targetRunId);
      const cost = telemetry.getCostReport(targetRunId);

      if (options?.json) {
        console.log(
          JSON.stringify(
            {
              run,
              goal,
              tasks,
              assignments,
              interactions,
              metrics,
              cost,
            },
            null,
            2,
          ),
        );
      } else {
        console.log(`\n========================================`);
        console.log(` RUN INSPECTION: ${targetRunId}`);
        console.log(`========================================`);
        console.log(`Status:       ${run?.status.toUpperCase()}`);
        console.log(`Created:      ${run?.createdAt}`);
        console.log(`Completed:    ${run?.completedAt ?? 'in progress / active'}`);
        if (goal) {
          console.log(`Goal:         ${goal.description}`);
        }
        console.log(`\nTasks (${tasks.length}):`);
        for (const t of tasks) {
          const ver = verificationRepo.getLatestByTask(t.id);
          console.log(
            `  ● ${t.id}: ${t.title} [${t.status.toUpperCase()}] (verified: ${ver ? (ver.passed ? 'YES' : 'NO') : 'N/A'})`,
          );
        }
        printRunFailures(db, targetRunId);
        if (interactions.length > 0) {
          console.log(`\nInteractions (${interactions.length}):`);
          for (const i of interactions) {
            console.log(`  ● [${i.id}] ${i.type}: ${i.prompt} [${i.status.toUpperCase()}]`);
          }
        }
        if (cost) {
          console.log(
            `\nCost: $${cost.totalCostUsd.toFixed(4)} (${cost.totalInputTokens + cost.totalOutputTokens} tokens)`,
          );
        }
        if (metrics?.staffingBottlenecks) {
          const {
            staffingCappedCount,
            collaborationRejectedCount,
            collaborationDelayedCount,
            collaborationApprovedCount,
          } = metrics.staffingBottlenecks;
          if (
            staffingCappedCount > 0 ||
            collaborationRejectedCount > 0 ||
            collaborationDelayedCount > 0 ||
            collaborationApprovedCount > 0
          ) {
            console.log(`\nCollaboration & Staffing:`);
            if (staffingCappedCount > 0) {
              console.log(`  ⚠ Staffing capped: ${staffingCappedCount} time(s) (hit maxAgentsPerTask limit)`);
            }
            if (collaborationRejectedCount > 0) {
              console.log(`  ⚠ Collaboration rejected: ${collaborationRejectedCount} proposal(s) (hit maxAgentsPerTask limit)`);
            }
            if (collaborationDelayedCount > 0) {
              console.log(`  ⏳ Collaboration delayed: ${collaborationDelayedCount} proposal(s) (waiting for concurrency slot)`);
            }
            if (collaborationApprovedCount > 0) {
              console.log(`  ✓ Collaboration approved: ${collaborationApprovedCount} proposal(s)`);
            }
          }
        }
      }

      db.close();
    });

  program
    .command('index [query]')
    .description('Build/update the local offline BM25 repository index, or query relevant files')
    .option('-n, --limit <count>', 'Maximum results to return when querying', '8')
    .option('--no-tests', 'Exclude test files from query results')
    .option('--json', 'Output JSON')
    .action((query: string | undefined, opts: { limit?: string; tests?: boolean; json?: boolean }) => {
      const repoRoot = process.cwd();
      const indexer = new RepositoryIndexer(repoRoot);
      try {
        const stats = indexer.index();
        if (!query) {
          if (opts.json) {
            console.log(JSON.stringify(stats, null, 2));
            return;
          }
          console.log(
            `Indexed ${stats.indexedFiles} file(s) (${stats.updatedFiles} updated, ${stats.removedFiles} removed, ${stats.edgeCount} import edge(s), ${stats.testFiles} test file(s)) in ${stats.durationMs}ms.`,
          );
          return;
        }
        const limit = Math.max(1, parseInt(opts.limit ?? '8', 10) || 8);
        const hits = indexer.search(query, { limit, includeTests: opts.tests !== false });
        if (opts.json) {
          console.log(JSON.stringify({ stats, query, hits }, null, 2));
          return;
        }
        if (hits.length === 0) {
          console.log(`No indexed files matched "${query}" (${stats.indexedFiles} files indexed).`);
          return;
        }
        console.log(`Top ${hits.length} match(es) for "${query}" (${stats.indexedFiles} files indexed):`);
        for (const hit of hits) {
          const extras: string[] = [];
          if (hit.symbols.length > 0) extras.push(`symbols: ${hit.symbols.slice(0, 4).join(', ')}`);
          if (hit.imports.length > 0) extras.push(`imports: ${hit.imports.slice(0, 3).join(', ')}`);
          if (hit.relatedTests.length > 0) extras.push(`tests: ${hit.relatedTests.slice(0, 2).join(', ')}`);
          console.log(`  ${hit.path}${extras.length > 0 ? ` — ${extras.join(' · ')}` : ''}`);
        }
      } finally {
        indexer.close();
      }
    });

  // Wave J: Strictly-local Web Cockpit (`tf ui`)
  program
    .command('ui')
    .description('Launch the strictly-local Web Cockpit (127.0.0.1) with visual diff, Living Plan & Council viewer')
    .option('-p, --port <port>', 'Port on 127.0.0.1', '4310')
    .option('--no-open', 'Do not auto-open the browser')
    .action(async (opts: { port?: string; open?: boolean }) => {
      const repoRoot = process.cwd();
      const config = loadConfig();
      const db = new TaskForgeDatabase(config.execution.databasePath);
      const port = parseInt(opts.port ?? '4310', 10) || 4310;
      const server = new LocalWebCockpitServer({ repoRoot, db, port });
      const { url } = await server.start();
      console.log(`${colors.green}✔${colors.reset} TaskForge Local Cockpit running at ${colors.cyan}${url}${colors.reset} (Ctrl-C to stop)`);
      if (opts.open !== false) server.openInBrowser();

      await new Promise<void>((resolve) => {
        const stop = () => {
          void server.stop().finally(() => {
            db.close();
            resolve();
          });
        };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
    });

  // Wave L: Model Context Protocol (MCP) stdio server (`tf mcp serve`)
  const mcpCmd = program.command('mcp').description('Expose TaskForge to IDEs via Model Context Protocol (MCP)');
  mcpCmd
    .command('serve')
    .description('Start TaskForge MCP JSON-RPC 2.0 server over stdio')
    .action(async () => {
      const repoRoot = process.cwd();
      const client = new TaskForgeClient({ repoRoot });
      const mcp = new TaskForgeMcpServer({
        repoRoot,
        executeShellCommand: (cmd) => client.run(cmd),
      });
      await mcp.serveStdio();
      client.close();
    });

  // Wave L: Persistent Local Daemon & Recurring Automations (`tf daemon`, `tf schedule`)
  const daemonCmd = program.command('daemon').description('Manage the local persistent TaskForge daemon');
  daemonCmd
    .command('status')
    .description('Check whether the local TaskForge daemon is running')
    .action(() => {
      const ctrl = new LocalDaemonController(process.cwd());
      const st = ctrl.getStatus();
      if (!st.running || !st.state) {
        console.log('TaskForge daemon is not running.');
        return;
      }
      console.log(`TaskForge daemon running (PID ${st.state.pid}, started ${st.state.startedAt}${st.state.uiUrl ? `, UI ${st.state.uiUrl}` : ''}).`);
    });
  daemonCmd
    .command('stop')
    .description('Stop the local TaskForge daemon')
    .action(() => {
      const ctrl = new LocalDaemonController(process.cwd());
      console.log(ctrl.stopDaemon() ? 'Stopped TaskForge daemon.' : 'TaskForge daemon is not running.');
    });
  daemonCmd
    .command('start')
    .description('Start the local TaskForge daemon (polls scheduled automations and optionally serves Local Cockpit UI)')
    .option('--ui-port <port>', 'Also serve Local Cockpit UI on 127.0.0.1:<port>')
    .action(async (opts: { uiPort?: string }) => {
      const repoRoot = process.cwd();
      const ctrl = new LocalDaemonController(repoRoot);
      const client = new TaskForgeClient({ repoRoot });
      let uiServer: LocalWebCockpitServer | undefined;
      if (opts.uiPort) {
        uiServer = await client.startLocalUi(parseInt(opts.uiPort, 10) || 4310);
      }
      const state = ctrl.markStarted(uiServer?.url);
      console.log(`TaskForge daemon started (PID ${state.pid}${state.uiUrl ? ` · UI ${state.uiUrl}` : ''}). Press Ctrl-C to stop.`);
      ctrl.startPolling((cmd) => client.run(cmd));

      await new Promise<void>((resolve) => {
        const shutdown = () => {
          ctrl.stopDaemon();
          void (uiServer ? uiServer.stop() : Promise.resolve()).finally(() => {
            client.close();
            resolve();
          });
        };
        process.once('SIGINT', shutdown);
        process.once('SIGTERM', shutdown);
      });
    });

  const scheduleCmd = program.command('schedule').description('Manage recurring TaskForge automations');
  scheduleCmd
    .command('list')
    .description('List configured recurring automations')
    .action(() => {
      console.log(new ScheduleStore(process.cwd()).formatList());
    });
  scheduleCmd
    .command('add <interval> <command...>')
    .description('Schedule a recurring command (e.g. tf schedule add 6h "@codex audit security")')
    .action((interval: string, commandParts: string[]) => {
      const job = new ScheduleStore(process.cwd()).add(interval, commandParts.join(' '));
      console.log(`Scheduled ${job.id} (${job.schedule}): ${job.command}`);
    });
  scheduleCmd
    .command('remove <id>')
    .description('Remove a scheduled automation')
    .action((id: string) => {
      console.log(new ScheduleStore(process.cwd()).remove(id) ? `Removed ${id}.` : `Schedule ${id} not found.`);
    });
  scheduleCmd
    .command('run-now')
    .description('Execute all currently due scheduled automations once')
    .action(async () => {
      const repoRoot = process.cwd();
      const ctrl = new LocalDaemonController(repoRoot);
      const client = new TaskForgeClient({ repoRoot });
      const results = await ctrl.runDueSchedules((cmd) => client.run(cmd));
      client.close();
      if (results.length === 0) {
        console.log('No scheduled automations are currently due.');
        return;
      }
      for (const r of results) {
        console.log(`[${r.status.toUpperCase()}] ${r.id}: ${r.output.slice(0, 160)}`);
      }
    });

  return program;
}
