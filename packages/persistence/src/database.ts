import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';

const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire('node:sqlite');

// Define explicit typings for node:sqlite DatabaseSync
export interface StatementSync {
  all(...params: unknown[]): Record<string, unknown>[];
  get(...params: unknown[]): Record<string, unknown> | undefined;
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
}

export interface IDatabaseSync {
  exec(sql: string): void;
  prepare(sql: string): StatementSync;
  close(): void;
}

export interface DatabaseHealthReport {
  status: 'healthy' | 'unhealthy';
  path: string;
  journalMode?: string;
  integrityOk: boolean;
  latencyMs: number;
  tables: number;
  totalRuns: number;
  totalTasks: number;
  error?: string;
}

interface Migration {
  version: number;
  up(db: TaskForgeDatabase): void;
}

const MIGRATIONS: Migration[] = [
  {
    // Baseline: brings every pre-versioning database to the current shape.
    version: 1,
    up(db) {
      // verification_results.task_id used to be a strict FK; verification of a run has no task.
      const legacy = db
        .prepare("SELECT sql FROM sqlite_master WHERE name = 'verification_results'")
        .get() as { sql?: string } | undefined;
      if (legacy?.sql?.includes('FOREIGN KEY(task_id) REFERENCES tasks(id)')) {
        db.exec(`
          CREATE TABLE verification_results_new (
            id TEXT PRIMARY KEY,
            run_id TEXT NOT NULL,
            task_id TEXT,
            passed INTEGER NOT NULL,
            checks_json TEXT,
            failure_reason TEXT,
            created_at TEXT NOT NULL,
            FOREIGN KEY(run_id) REFERENCES runs(id) ON DELETE CASCADE
          );
          INSERT INTO verification_results_new SELECT id, run_id, task_id, passed, checks_json, failure_reason, created_at FROM verification_results;
          DROP TABLE verification_results;
          ALTER TABLE verification_results_new RENAME TO verification_results;
        `);
      }

      const columns: Array<[table: string, column: string, definition: string]> = [
        ['assignments', 'completion_reason', 'TEXT'],
        ['cost_tracking', 'assignment_id', 'TEXT'],
        ['cost_tracking', 'role', 'TEXT'],
        ['cost_tracking', 'cached_input_tokens', 'INTEGER NOT NULL DEFAULT 0'],
        ['cost_tracking', 'total_tokens', 'INTEGER NOT NULL DEFAULT 0'],
        ['cost_tracking', 'usage_source', "TEXT NOT NULL DEFAULT 'provider_reported'"],
        ['cost_tracking', 'planned_estimated_tokens', 'INTEGER NOT NULL DEFAULT 0'],
      ];
      for (const [table, column, definition] of columns) {
        if (!db.hasColumn(table, column)) {
          db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
        }
      }
    },
  },
  {
    version: 2,
    up(db) {
      // Reserve readable task ids before asynchronous planning/negotiation
      // writes task rows. Reservations survive failures so audit ids are not reused.
      db.exec(`
        CREATE TABLE IF NOT EXISTS task_id_reservations (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          FOREIGN KEY(run_id) REFERENCES runs(id) ON DELETE CASCADE
        );
      `);
    },
  },
];

export class TaskForgeDatabase {
  private db: IDatabaseSync;
  private transactionDepth = 0;
  public readonly dbPath: string;

  constructor(dbPath: string = ':memory:') {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      const dir = path.dirname(path.resolve(dbPath));
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    }

    this.db = new DatabaseSync(dbPath);

    this.initPragmas();
    this.retryWhileBusy(() => this.initSchema());
  }

  /**
   * SQLite does not always invoke the busy handler when switching journal
   * mode or creating the schema while another process does the same on a
   * fresh database, so lock errors are retried explicitly (synchronously).
   */
  private retryWhileBusy<T>(operation: () => T, attempts = 100, delayMs = 100): T {
    for (let attempt = 1; ; attempt++) {
      try {
        return operation();
      } catch (error) {
        const message = (error as Error).message ?? '';
        const busy = /database is locked|SQLITE_BUSY|database table is locked/i.test(message);
        if (!busy || attempt >= attempts) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
      }
    }
  }

  private initPragmas(): void {
    // busy_timeout must come first: switching to WAL (and creating the schema)
    // takes a lock, so two TaskForge processes starting at once on a fresh
    // database would otherwise fail immediately with "database is locked".
    this.db.exec('PRAGMA busy_timeout = 15000;');
    this.retryWhileBusy(() => this.db.exec('PRAGMA journal_mode = WAL;'));
    this.db.exec('PRAGMA foreign_keys = ON;');
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS session_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        goal_id TEXT,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        completed_at TEXT,
        metadata_json TEXT
      );

      CREATE TABLE IF NOT EXISTS goals (
        id TEXT PRIMARY KEY,
        description TEXT NOT NULL,
        repository TEXT NOT NULL,
        constraints_json TEXT,
        acceptance_criteria_json TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS constraints (
        id TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL,
        type TEXT NOT NULL,
        value TEXT NOT NULL,
        enforced_at TEXT,
        FOREIGN KEY(goal_id) REFERENCES goals(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        goal_id TEXT,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        type TEXT NOT NULL,
        status TEXT NOT NULL,
        contract_json TEXT,
        execution_strategy_json TEXT,
        acceptance_criteria_json TEXT,
        rework_count INTEGER DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(run_id) REFERENCES runs(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS task_dependencies (
        task_id TEXT NOT NULL,
        depends_on_task_id TEXT NOT NULL,
        PRIMARY KEY (task_id, depends_on_task_id),
        FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE,
        FOREIGN KEY(depends_on_task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS task_contracts (
        task_id TEXT PRIMARY KEY,
        objective TEXT NOT NULL,
        allowed_scope_json TEXT,
        forbidden_changes_json TEXT,
        acceptance_criteria_json TEXT,
        dependencies_json TEXT,
        FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS assignments (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        role TEXT NOT NULL,
        objective TEXT NOT NULL,
        status TEXT NOT NULL,
        branch_name TEXT,
        worktree_path TEXT,
        completion_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE,
        FOREIGN KEY(run_id) REFERENCES runs(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS executions (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        assignment_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        pid INTEGER,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        exit_code INTEGER,
        status TEXT NOT NULL,
        log_path TEXT,
        error_message TEXT,
        FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE,
        FOREIGN KEY(assignment_id) REFERENCES assignments(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS agent_messages (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        from_assignment_id TEXT NOT NULL,
        to_assignment_id TEXT,
        type TEXT NOT NULL,
        body TEXT NOT NULL,
        artifact_refs_json TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS routing_decisions (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        strategy TEXT NOT NULL,
        complexity TEXT NOT NULL,
        risk TEXT NOT NULL,
        uncertainty TEXT NOT NULL,
        team_size INTEGER NOT NULL,
        roles_json TEXT NOT NULL,
        reason TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS preflight_results (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        decision TEXT NOT NULL,
        understanding TEXT NOT NULL,
        concerns_json TEXT,
        missing_context_json TEXT,
        suggested_dependencies_json TEXT,
        collaboration_json TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS reviews (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        assignment_id TEXT NOT NULL,
        reviewer_agent_id TEXT NOT NULL,
        approved INTEGER NOT NULL,
        findings_json TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS verification_results (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        task_id TEXT,
        passed INTEGER NOT NULL,
        checks_json TEXT,
        failure_reason TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY(run_id) REFERENCES runs(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        assignment_id TEXT NOT NULL,
        path TEXT NOT NULL,
        branch TEXT NOT NULL,
        is_clean INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        deleted_at TEXT,
        FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS plugins (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        version TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        capabilities_json TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        task_id TEXT,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        timestamp TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS metrics (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        task_id TEXT,
        metric_name TEXT NOT NULL,
        metric_value REAL NOT NULL,
        dimensions_json TEXT,
        timestamp TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cost_tracking (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        model_name TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        estimated_cost_usd REAL NOT NULL DEFAULT 0.0,
        created_at TEXT NOT NULL,
        FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS run_metrics (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        total_duration_ms INTEGER NOT NULL DEFAULT 0,
        total_cost_usd REAL NOT NULL DEFAULT 0.0,
        tasks_count INTEGER NOT NULL DEFAULT 0,
        tasks_completed INTEGER NOT NULL DEFAULT 0,
        tasks_failed INTEGER NOT NULL DEFAULT 0,
        rework_count INTEGER NOT NULL DEFAULT 0,
        escalations_count INTEGER NOT NULL DEFAULT 0,
        first_pass_rate REAL NOT NULL DEFAULT 0.0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_availability (
        agent_id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        reason TEXT,
        recorded_at INTEGER NOT NULL,
        reset_at INTEGER,
        source TEXT NOT NULL DEFAULT 'runtime'
      );

      CREATE TABLE IF NOT EXISTS interaction_requests (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        task_id TEXT,
        assignment_id TEXT,
        agent_id TEXT NOT NULL,
        type TEXT NOT NULL,
        prompt TEXT NOT NULL,
        category TEXT,
        resource TEXT,
        status TEXT NOT NULL,
        priority TEXT NOT NULL,
        timeout_ms INTEGER,
        scope TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );

      CREATE TABLE IF NOT EXISTS interaction_responses (
        id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL,
        decision TEXT NOT NULL,
        payload TEXT,
        source TEXT NOT NULL,
        scope TEXT NOT NULL,
        responder_id TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY(request_id) REFERENCES interaction_requests(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_run_id ON tasks(run_id);
      CREATE INDEX IF NOT EXISTS idx_assignments_task_id ON assignments(task_id);
      CREATE INDEX IF NOT EXISTS idx_events_run_id ON events(run_id);
      CREATE INDEX IF NOT EXISTS idx_executions_task_id ON executions(task_id);
      CREATE INDEX IF NOT EXISTS idx_cost_run_id ON cost_tracking(run_id);
      CREATE INDEX IF NOT EXISTS idx_run_metrics_run_id ON run_metrics(run_id);
      CREATE INDEX IF NOT EXISTS idx_interaction_req_run ON interaction_requests(run_id);
      CREATE INDEX IF NOT EXISTS idx_interaction_req_task ON interaction_requests(task_id);
      CREATE INDEX IF NOT EXISTS idx_interaction_req_status ON interaction_requests(status);
      CREATE INDEX IF NOT EXISTS idx_interaction_resp_req ON interaction_responses(request_id);
    `);

    this.migrate();
  }

  /**
   * Applies pending schema migrations in order, atomically, tracked by
   * `PRAGMA user_version`. Databases created before versioning report 0 and
   * run every migration, so each one must be idempotent.
   *
   * To change the schema, append a migration; never edit one that has shipped.
   */
  private migrate(): void {
    const latest = MIGRATIONS[MIGRATIONS.length - 1]!.version;
    // foreign_keys cannot be toggled inside a transaction, and table rebuilds need it off.
    this.db.exec('PRAGMA foreign_keys = OFF;');
    try {
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        // Read inside the write lock: another process may have migrated meanwhile.
        const current = Number(this.db.prepare('PRAGMA user_version;').get()?.user_version ?? 0);
        if (current > latest) {
          throw new Error(
            `Database schema version ${current} was created by a newer TaskForge (this build supports up to ${latest}). Upgrade TaskForge instead of opening it with this version.`,
          );
        }
        for (const migration of MIGRATIONS) {
          if (migration.version > current) migration.up(this);
        }
        if (current < latest) this.db.exec(`PRAGMA user_version = ${latest};`);
        this.db.exec('COMMIT;');
      } catch (error) {
        this.db.exec('ROLLBACK;');
        throw error;
      }
    } finally {
      this.db.exec('PRAGMA foreign_keys = ON;');
    }
  }

  public hasColumn(table: string, column: string): boolean {
    return this.db
      .prepare(`PRAGMA table_info(${table});`)
      .all()
      .some((row) => row.name === column);
  }

  public exec(sql: string): void {
    this.db.exec(sql);
  }

  /** A synchronous write transaction. Nested repository operations use savepoints. */
  public transaction<T>(operation: () => T): T {
    const depth = this.transactionDepth;
    const savepoint = `taskforge_tx_${depth}`;
    this.db.exec(depth === 0 ? 'BEGIN IMMEDIATE;' : `SAVEPOINT ${savepoint};`);
    this.transactionDepth++;
    try {
      const result = operation();
      if (result && typeof (result as { then?: unknown }).then === 'function') {
        throw new Error('Database transactions must be synchronous');
      }
      this.db.exec(depth === 0 ? 'COMMIT;' : `RELEASE SAVEPOINT ${savepoint};`);
      return result;
    } catch (error) {
      if (depth === 0) this.db.exec('ROLLBACK;');
      else this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint};`);
      throw error;
    } finally {
      this.transactionDepth--;
    }
  }

  public prepare(sql: string): StatementSync {
    return this.db.prepare(sql);
  }

  public healthCheck(): DatabaseHealthReport {
    const start = performance.now();
    try {
      const integrityRow = this.db.prepare('PRAGMA integrity_check;').get() as
        Record<string, unknown> | undefined;
      const integrityValue = integrityRow ? Object.values(integrityRow)[0] : undefined;
      const integrityOk = integrityValue === 'ok';

      const jmRow = this.db.prepare('PRAGMA journal_mode;').get() as
        Record<string, unknown> | undefined;
      const journalMode = jmRow ? String(Object.values(jmRow)[0]).toUpperCase() : undefined;

      const tablesRow = this.db
        .prepare("SELECT count(*) as cnt FROM sqlite_master WHERE type='table';")
        .get() as { cnt?: number } | undefined;
      const tables = Number(tablesRow?.cnt ?? 0);

      const runsRow = this.db.prepare('SELECT count(*) as cnt FROM runs;').get() as
        { cnt?: number } | undefined;
      const totalRuns = Number(runsRow?.cnt ?? 0);

      const tasksRow = this.db.prepare('SELECT count(*) as cnt FROM tasks;').get() as
        { cnt?: number } | undefined;
      const totalTasks = Number(tasksRow?.cnt ?? 0);

      const latencyMs = Math.round((performance.now() - start) * 100) / 100;

      return {
        status: integrityOk ? 'healthy' : 'unhealthy',
        path: this.dbPath,
        journalMode,
        integrityOk,
        latencyMs,
        tables,
        totalRuns,
        totalTasks,
      };
    } catch (err) {
      const latencyMs = Math.round((performance.now() - start) * 100) / 100;
      return {
        status: 'unhealthy',
        path: this.dbPath,
        integrityOk: false,
        latencyMs,
        tables: 0,
        totalRuns: 0,
        totalTasks: 0,
        error: (err as Error).message,
      };
    }
  }

  public close(): void {
    this.db.close();
  }
}
