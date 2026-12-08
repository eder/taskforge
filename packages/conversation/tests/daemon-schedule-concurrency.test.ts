import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { transpileModule, ModuleKind, ScriptTarget } from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalDaemonController } from '../src/daemon-scheduler.js';
import { ScheduleClaimStore } from '../src/schedule-claims.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-schedule-concurrency-'));
  roots.push(root);
  return { root, daemon: new LocalDaemonController(root) };
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('daemon job claims', () => {
  it('starts a due job once across overlapping polls and controllers in one process', async () => {
    const { root, daemon } = fixture();
    daemon.schedules.add('10s', '/health', 0);
    const gate = deferred();
    let starts = 0;
    const execute = async () => { starts++; await gate.promise; return 'done'; };
    const first = daemon.runDueSchedules(execute, 11_000);
    expect(await daemon.runDueSchedules(execute, 12_000)).toEqual([]);
    expect(await new LocalDaemonController(root).runDueSchedules(execute, 13_000)).toEqual([]);
    expect(starts).toBe(1);
    gate.resolve();
    expect(await first).toHaveLength(1);
  });

  it('does not restart a stale due entry after another poll has already completed it', async () => {
    const { daemon } = fixture();
    daemon.schedules.add('10s', 'slow', 0);
    daemon.schedules.add('10s', 'fast', 0);
    const gate = deferred();
    const starts: string[] = [];
    const execute = async (command: string) => {
      starts.push(command);
      if (command === 'slow') await gate.promise;
      return 'done';
    };
    const first = daemon.runDueSchedules(execute, 11_000);
    await daemon.runDueSchedules(execute, 12_000);
    gate.resolve();
    await first;
    expect(starts).toEqual(['slow', 'fast']);
  });

  it('releases failed claims for the next scheduled execution', async () => {
    const { daemon } = fixture();
    daemon.schedules.add('10s', '/health', 0);
    const failed = await daemon.runDueSchedules(async () => { throw new Error('provider failed'); }, 11_000);
    expect(failed[0].status).toBe('error');
    const next = Date.parse(daemon.schedules.list()[0].nextRunAt);
    const retry = await daemon.runDueSchedules(async () => 'recovered', next + 1);
    expect(retry[0].status).toBe('ok');
  });

  it('rejects another live process and recovers a claim after its owner exits', () => {
    const { root } = fixture();
    // Transpile the actual small claim implementation, so this subprocess test
    // works even when `pnpm test` runs before a workspace build.
    const source = fs.readFileSync(fileURLToPath(new URL('../src/schedule-claims.ts', import.meta.url)), 'utf8');
    const modulePath = path.join(root, 'claims.mjs');
    fs.writeFileSync(modulePath, transpileModule(source, {
      compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 },
    }).outputText);
    const runner = path.join(root, 'claim-child.mjs');
    fs.writeFileSync(runner, [
      'import { ScheduleClaimStore } from "./claims.mjs";',
      'const release = new ScheduleClaimStore(process.argv[2]).tryAcquire("same-job");',
      'console.log(release ? "acquired" : "blocked");',
      '// Exit without releasing, to simulate a crashed owner.',
    ].join('\n'));
    const childClaim = () => execFileSync(process.execPath, [runner, root], { encoding: 'utf8' }).trim();
    const claims = new ScheduleClaimStore(root);
    const release = claims.tryAcquire('same-job');
    expect(release).toBeDefined();
    expect(childClaim()).toBe('blocked');
    release!();
    expect(childClaim()).toBe('acquired');
    const recovered = claims.tryAcquire('same-job');
    expect(recovered).toBeDefined();
    // An old release callback must not delete the new owner's claim.
    release!();
    expect(childClaim()).toBe('blocked');
    recovered!();
  });
});
