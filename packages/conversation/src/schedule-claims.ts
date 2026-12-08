import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import type { IDatabaseSync } from '@taskforge/persistence';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');

/** Local process claims: one live executor per job, without holding a DB lock while it runs. */
export class ScheduleClaimStore {
  private static readonly liveTokens = new Set<string>();
  private readonly databasePath: string;

  constructor(repoRoot: string) {
    this.databasePath = path.join(repoRoot, '.taskforge', 'schedule-claims.db');
  }

  private transaction<T>(action: (db: IDatabaseSync) => T): T {
    fs.mkdirSync(path.dirname(this.databasePath), { recursive: true });
    const db: IDatabaseSync = new DatabaseSync(this.databasePath);
    try {
      db.exec('PRAGMA busy_timeout = 5000;');
      db.exec('BEGIN IMMEDIATE;');
      try {
        db.exec(`CREATE TABLE IF NOT EXISTS schedule_claims (
          job_id TEXT PRIMARY KEY,
          owner_pid INTEGER NOT NULL,
          owner_token TEXT NOT NULL
        );`);
        const result = action(db);
        db.exec('COMMIT;');
        return result;
      } catch (error) {
        db.exec('ROLLBACK;');
        throw error;
      }
    } finally {
      db.close();
    }
  }

  /**
   * A dead owner's unfinished job may be retried. This is not exactly-once
   * execution: commands should tolerate replay after a process crashes.
   */
  public tryAcquire(jobId: string): (() => void) | undefined {
    const token = randomUUID();
    const acquired = this.transaction((db) => {
      const owner = db.prepare('SELECT owner_pid, owner_token FROM schedule_claims WHERE job_id = ?').get(jobId);
      if (owner) {
        if (Number(owner.owner_pid) === process.pid) {
          if (ScheduleClaimStore.liveTokens.has(String(owner.owner_token))) return false;
        } else {
          try {
            process.kill(Number(owner.owner_pid), 0);
            return false;
          } catch (error) {
            // EPERM and unknown errors do not prove that the owner is dead.
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return false;
          }
        }
      }
      db.prepare(`INSERT INTO schedule_claims (job_id, owner_pid, owner_token) VALUES (?, ?, ?)
        ON CONFLICT(job_id) DO UPDATE SET owner_pid = excluded.owner_pid, owner_token = excluded.owner_token`
      ).run(jobId, process.pid, token);
      return true;
    });
    if (!acquired) return undefined;
    ScheduleClaimStore.liveTokens.add(token);
    return () => {
      try {
        this.transaction((db) => {
          db.prepare('DELETE FROM schedule_claims WHERE job_id = ? AND owner_token = ?').run(jobId, token);
        });
      } finally {
        // Even if a transient DB failure prevents deletion, this process no
        // longer owns a running executor and can reclaim its abandoned row.
        ScheduleClaimStore.liveTokens.delete(token);
      }
    };
  }
}
