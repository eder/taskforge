import { PassThrough } from 'node:stream';
import type { TaskForgeConfig } from '@taskforge/shared';
import { TaskForgeDatabase } from '@taskforge/persistence';
import { AgenticShell, type AgenticShellOptions } from './v2/agentic-shell.js';
import type { CoordinatorModelClient } from './v2/types.js';
import { loadLivingPlan, type LivingPlan } from './living-plan.js';
import { addProjectMemoryEntry, loadProjectMemory, type ProjectMemoryEntry } from './project-memory.js';
import { LocalWebCockpitServer } from './local-web-cockpit.js';

export interface TaskForgeClientOptions {
  repoRoot?: string;
  config?: TaskForgeConfig;
  database?: TaskForgeDatabase;
  modelClient?: CoordinatorModelClient;
  autoApprove?: boolean;
  freshSession?: boolean;
}

/**
 * Programmatic TypeScript SDK (`@taskforge/conversation`) powered by the TaskForge v2
 * AgenticShell kernel, allowing scripts, CI pipelines, MCP servers, and local web cockpits
 * to drive TaskForge cleanly in a few lines of TypeScript.
 */
export class TaskForgeClient {
  public readonly shell: AgenticShell;
  public readonly repoRoot: string;

  constructor(options: TaskForgeClientOptions = {}) {
    this.repoRoot = options.repoRoot ?? process.cwd();
    const shellOpts: AgenticShellOptions = {
      repoRoot: this.repoRoot,
      config: options.config,
      database: options.database,
      modelClient: options.modelClient,
      autoApprove: options.autoApprove,
      freshSession: options.freshSession,
      output: new PassThrough(),
    };
    this.shell = new AgenticShell(shellOpts);
  }

  /** Sends any natural-language goal, `!cmd` shell shortcut, or v2 `/command`. */
  public async run(input: string, abortSignal?: AbortSignal): Promise<string> {
    return this.shell.handleInput(input, abortSignal);
  }

  /** Inspects the workspace Living Plan (`.taskforge/plan.md`) if present. */
  public getBlueprint(): LivingPlan | undefined {
    return loadLivingPlan(this.repoRoot);
  }

  /** Reads or appends durable cross-agent project memory (`.taskforge/memory.md`). */
  public getMemory(): ProjectMemoryEntry[] {
    return loadProjectMemory(this.repoRoot);
  }

  public remember(fact: string, category: ProjectMemoryEntry['category'] = 'decision'): void {
    addProjectMemoryEntry(this.repoRoot, fact, category);
  }

  /** Safely reverts the latest applied TaskForge run. */
  public async undo(): Promise<string> {
    return this.shell.handleInput('/undo');
  }

  /** Starts the strictly-local Web Cockpit (`127.0.0.1`) attached to this workspace. */
  public async startLocalUi(port?: number): Promise<LocalWebCockpitServer> {
    const server = new LocalWebCockpitServer({
      repoRoot: this.repoRoot,
      db: this.shell.getDatabase(),
      port,
      onAction: async (action) => {
        if (action === 'undo') {
          const msg = await this.undo();
          return { ok: true, message: msg };
        }
        return { ok: false, message: `Unknown action ${action}` };
      },
    });
    await server.start();
    return server;
  }

  public close(): void {
    this.shell.close();
  }
}
