import { describe, expect, it } from 'vitest';
import { getDefaultConfig } from '@taskforge/shared';
import { ConcurrencyManager } from '../src/concurrency-manager.js';

function manager(globalLimit = 3, claudeLimit = 1) {
  const config = getDefaultConfig();
  config.execution.maxParallelTasks = globalLimit;
  config.agents = {
    claude: { enabled: true, maxParallel: claudeLimit },
    codex: { enabled: true, maxParallel: 2 },
    agy: { enabled: true, maxParallel: 1 },
  };
  return new ConcurrencyManager(config);
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('concurrency reservation invariants', () => {
  it('serializes simultaneous immediate requests before either caller resumes', async () => {
    const cm = manager(1);
    const firstStarted = deferred();
    const finishFirst = deferred();
    const started: string[] = [];
    const execute = async (id: string) => {
      await cm.waitForSlot('claude', id, undefined, `asgn-${id}`);
      started.push(id);
      expect(cm.getActiveCount()).toBe(1);
      if (id === 'A') {
        firstStarted.resolve();
        await finishFirst.promise;
      }
      cm.release(`asgn-${id}`);
    };
    const first = execute('A');
    const second = execute('B');
    await firstStarted.promise;
    expect(started).toEqual(['A']);
    expect(cm.getWaitingCount()).toBe(1);
    finishFirst.resolve();
    await Promise.all([first, second]);
    expect(started).toEqual(['A', 'B']);
    expect(cm.getActiveCount()).toBe(0);
  });

  it('does not release another run of a provider during stale task cleanup', async () => {
    const cm = manager();
    cm.acquire('TASK-A', 'claude');
    await cm.waitForSlot('claude', 'TASK-A', undefined, 'asgn-A');
    cm.release('asgn-A', 'claude', 'TASK-A');
    await cm.waitForSlot('claude', 'TASK-B', undefined, 'asgn-B');
    // Mirrors the outer scheduler finally after task A finishes verification.
    cm.release('TASK-A', 'claude');
    cm.release('asgn-A', 'claude', 'TASK-A');
    expect(cm.getAgentActiveCount('claude')).toBe(1);
    expect(cm.canSchedule('claude')).toBe(false);
    cm.release('asgn-B');
    expect(cm.getActiveCount()).toBe(0);
  });

  it('counts unfinished provisioning and team assignments together without counting a lead twice', () => {
    const cm = manager();
    cm.acquire('TASK-A', 'claude');
    cm.acquire('TASK-B', 'agy');
    cm.acquire('asgn-A1', 'claude', 'TASK-A');
    cm.acquire('asgn-A2', 'codex', 'TASK-A');
    expect(cm.getActiveCount()).toBe(3);
    expect(cm.getActiveTaskCount()).toBe(1);
    expect(cm.getActiveAssignmentCount()).toBe(2);
    expect(cm.canSchedule('codex')).toBe(false);
  });

  it('rejects an impossible same-provider team instead of exceeding its limit or waiting forever', async () => {
    const cm = manager();
    const team = ['a', 'b'].map((assignmentId) => ({
      taskId: 'TASK-A',
      assignmentId,
      agentId: 'claude',
    }));
    expect(cm.canScheduleTeam(team)).toBe(false);
    await expect(cm.waitForTeamSlots(team)).rejects.toThrow(
      'exceeds configured concurrency limits',
    );
    expect(cm.getActiveCount()).toBe(0);
    expect(cm.getWaitingCount()).toBe(0);
  });

  it('counts each member separately even when one consumes an existing task reservation', async () => {
    const cm = manager(3, 2);
    cm.acquire('TASK-A', 'claude');
    const team = ['a', 'b'].map((assignmentId) => ({
      taskId: 'TASK-A',
      assignmentId,
      agentId: 'claude',
    }));
    await cm.waitForTeamSlots(team);
    await cm.waitForTeamSlots(team); // Existing leases are idempotent.
    expect(cm.getActiveCount()).toBe(2);
    expect(cm.getAgentActiveCount('claude')).toBe(2);
    cm.releaseTeam(team);
    cm.release('TASK-A', 'claude');
    expect(cm.getActiveCount()).toBe(0);
  });

  it('does not reserve a free slot for an already aborted request', async () => {
    const cm = manager();
    const controller = new AbortController();
    controller.abort();
    await expect(cm.waitForSlot('claude', 'TASK-A', controller.signal, 'a')).rejects.toThrow(
      'Aborted',
    );
    await expect(
      cm.waitForTeamSlots(
        [{ taskId: 'TASK-A', assignmentId: 'a', agentId: 'claude' }],
        controller.signal,
      ),
    ).rejects.toThrow('Aborted');
    expect(cm.getActiveCount()).toBe(0);
  });
});
