import { PassThrough } from 'node:stream';
import type { TaskForgeConfig } from '@taskforge/shared';
import { TaskForgeDatabase } from '@taskforge/persistence';
import { AgenticShell, type AgenticShellOptions } from './v2/agentic-shell.js';
import type { AgentMode, CoordinatorModelClient, CoordinatorTurnOutcome } from './v2/types.js';
import type { AgentSession, AgentSessionEventEnvelope } from './v2/agent-session.js';
import type { AgentSessionSnapshot, AgentSessionSummary } from './v2/session-store.js';
import { addProjectMemoryEntry, loadProjectMemory, type ProjectMemoryEntry } from './project-memory.js';
import { LocalWebCockpitServer } from './local-web-cockpit.js';

export interface TaskForgeClientOptions {
  repoRoot?: string;
  config?: TaskForgeConfig;
  database?: TaskForgeDatabase;
  modelClient?: CoordinatorModelClient;
  autoApprove?: boolean;
  freshSession?: boolean;
  sessionId?: string;
  mode?: AgentMode;
  onEvent?: (event: AgentSessionEventEnvelope) => void;
}

/**
 * Programmatic TypeScript SDK (`@taskforge/conversation`) powered by the TaskForge v2
 * AgenticShell kernel, allowing scripts, CI pipelines, MCP servers, and local web cockpits
 * to drive TaskForge cleanly in a few lines of TypeScript.
 */
export class TaskForgeClient {
  public readonly shell: AgenticShell;
  /** Primary headless API. No terminal/ANSI parsing is required. */
  public readonly session: AgentSession;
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
      sessionId: options.sessionId,
      mode: options.mode,
      onEvent: options.onEvent,
      output: new PassThrough(),
    };
    this.shell = new AgenticShell(shellOpts);
    this.session = this.shell.getAgentSession();
  }

  /** Sends any natural-language goal, `!cmd` shell shortcut, or v2 `/command`. */
  public async run(input: string, abortSignal?: AbortSignal): Promise<string> {
    return this.shell.handleInput(input, abortSignal);
  }

  /** Structured turn outcome including approval requests and usage events. */
  public send(input: string, abortSignal?: AbortSignal): Promise<CoordinatorTurnOutcome> {
    return this.session.send(input, { abortSignal });
  }

  public approve(decision: 'allow' | 'allow_session' | 'deny', abortSignal?: AbortSignal): Promise<CoordinatorTurnOutcome> {
    return this.session.approve(decision, { abortSignal });
  }

  public setMode(mode: AgentMode): void { this.session.setMode(mode); }
  public resume(id: string): AgentSessionSnapshot { return this.session.resume(id); }
  public fork(title?: string): AgentSessionSnapshot { return this.session.fork(title); }
  public newSession(title?: string): AgentSessionSnapshot { return this.session.newSession(title); }
  public listSessions(): AgentSessionSummary[] { return this.session.listSessions(); }
  public getSession(): AgentSessionSnapshot { return this.session.getSnapshot(); }
  public subscribe(listener: (event: AgentSessionEventEnvelope) => void): () => void {
    return this.session.subscribe(listener);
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
      session: this.session,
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
