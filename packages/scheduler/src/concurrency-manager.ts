import { randomUUID } from 'node:crypto';
import { TaskForgeConfig } from '@taskforge/shared';

export interface ActiveAssignmentInfo {
  agentId: string;
  taskId: string;
}

export interface TeamMemberReservation {
  taskId: string;
  assignmentId: string;
  agentId: string;
}

export interface ConcurrencyWaiter {
  id: string;
  priority: number;
  sequence: number;
  taskId?: string;
  check: () => boolean;
}

export class ConcurrencyManager {
  // A task reserves one slot while it is being provisioned. Its first matching
  // assignment consumes that reservation; it is never counted in both maps.
  private activeTasks = new Map<string, string>();
  private activeAssignments = new Map<string, ActiveAssignmentInfo>();
  private waiters: ConcurrencyWaiter[] = [];
  private waiterSequence = 0;

  constructor(private config: TaskForgeConfig) {}

  canSchedule(agentId: string): boolean {
    return (
      this.getActiveCount() < this.config.execution.maxParallelTasks &&
      this.getAgentActiveCount(agentId) < this.agentLimit(agentId)
    );
  }

  private agentLimit(agentId: string): number {
    return this.config.agents[agentId]?.maxParallel ?? 1;
  }

  private matchingAssignment(id: string, agentId: string, taskId: string): boolean {
    const existing = this.activeAssignments.get(id);
    if (!existing) return false;
    if (existing.agentId !== agentId || existing.taskId !== taskId) {
      throw new Error(`Concurrency reservation ${id} already belongs to another assignment`);
    }
    return true;
  }

  canScheduleTeam(members: TeamMemberReservation[]): boolean {
    const tasks = new Map(this.activeTasks);
    const assignments = new Map(this.activeAssignments);
    for (const member of members) {
      const existing = assignments.get(member.assignmentId);
      if (existing) {
        if (existing.agentId !== member.agentId || existing.taskId !== member.taskId) return false;
        continue;
      }
      if (tasks.get(member.taskId) === member.agentId) tasks.delete(member.taskId);
      assignments.set(member.assignmentId, { agentId: member.agentId, taskId: member.taskId });
    }
    if (tasks.size + assignments.size > this.config.execution.maxParallelTasks) return false;

    const counts = new Map<string, number>();
    for (const agentId of tasks.values()) counts.set(agentId, (counts.get(agentId) ?? 0) + 1);
    for (const { agentId } of assignments.values())
      counts.set(agentId, (counts.get(agentId) ?? 0) + 1);
    return [...counts].every(([agentId, count]) => count <= this.agentLimit(agentId));
  }

  reserveTeam(members: TeamMemberReservation[]): void {
    if (!this.canScheduleTeam(members))
      throw new Error('Insufficient concurrency capacity for team');
    // No await between the capacity check and acquisition: the whole team is
    // reserved before another caller or waiter can observe available capacity.
    for (const member of members) this.acquire(member.assignmentId, member.agentId, member.taskId);
  }

  releaseTeam(members: TeamMemberReservation[]): void {
    for (const member of members) this.release(member.assignmentId);
  }

  async waitForTeamSlots(
    members: TeamMemberReservation[],
    abortSignal?: AbortSignal,
    priority: number = 0,
    taskId?: string,
  ): Promise<void> {
    const unique = new Map<string, TeamMemberReservation>();
    const perAgent = new Map<string, number>();
    for (const member of members) {
      const existing = unique.get(member.assignmentId);
      if (existing) {
        if (existing.agentId !== member.agentId || existing.taskId !== member.taskId) {
          throw new Error(`Conflicting team reservation ${member.assignmentId}`);
        }
        continue;
      }
      unique.set(member.assignmentId, member);
      perAgent.set(member.agentId, (perAgent.get(member.agentId) ?? 0) + 1);
    }
    if (
      unique.size > this.config.execution.maxParallelTasks ||
      [...perAgent].some(([agentId, count]) => count > this.agentLimit(agentId))
    ) {
      throw new Error(
        'Team exceeds configured concurrency limits; schedule its assignments separately',
      );
    }
    await this.waitUntilReserved(
      () => {
        if (!this.canScheduleTeam(members)) return false;
        this.reserveTeam(members);
        return true;
      },
      abortSignal,
      priority,
      taskId ?? members[0]?.taskId,
      'Aborted while waiting for team concurrency slots',
    );
  }

  acquire(id: string, agentId: string, taskId?: string): void {
    if (!taskId || id === taskId) {
      const existing = this.activeTasks.get(id);
      if (existing !== undefined) {
        if (existing !== agentId)
          throw new Error(`Concurrency reservation ${id} belongs to another agent`);
        return;
      }
      if (!this.canSchedule(agentId))
        throw new Error(`No concurrency slot available for ${agentId}`);
      this.activeTasks.set(id, agentId);
      return;
    }

    if (this.matchingAssignment(id, agentId, taskId)) return;
    if (!this.canScheduleTeam([{ assignmentId: id, agentId, taskId }])) {
      throw new Error(`No concurrency slot available for ${agentId}`);
    }
    if (this.activeTasks.get(taskId) === agentId) this.activeTasks.delete(taskId);
    this.activeAssignments.set(id, { agentId, taskId });
  }

  release(id: string, _agentId?: string, _taskId?: string): void {
    // The reservation itself owns the capacity. Stale/repeated cleanup must
    // never decrement another assignment's provider count.
    const released = this.activeAssignments.delete(id) || this.activeTasks.delete(id);
    if (released) this.notifyWaiters();
  }

  async waitForSlot(
    agentId: string,
    taskId?: string,
    abortSignal?: AbortSignal,
    assignmentId?: string,
    priority: number = 0,
  ): Promise<void> {
    await this.waitUntilReserved(
      () => {
        if (assignmentId && taskId) {
          if (!this.canScheduleTeam([{ assignmentId, agentId, taskId }])) return false;
          this.acquire(assignmentId, agentId, taskId);
          return true;
        }
        const id = assignmentId ?? taskId;
        if (id && this.activeTasks.get(id) === agentId) return true;
        if (!this.canSchedule(agentId)) return false;
        // Calls with an identity reserve synchronously, including the fast
        // path. Legacy calls without an identity only wait for availability.
        if (id) this.acquire(id, agentId);
        return true;
      },
      abortSignal,
      priority,
      taskId,
      'Aborted while waiting for concurrency slot',
    );
  }

  private async waitUntilReserved(
    reserve: () => boolean,
    abortSignal: AbortSignal | undefined,
    priority: number,
    taskId: string | undefined,
    abortMessage: string,
  ): Promise<void> {
    if (abortSignal?.aborted) throw new Error(abortMessage);
    if (reserve()) return;

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const waiterId = randomUUID();
      const onAbort = () => {
        if (settled) return;
        settled = true;
        this.removeWaiter(waiterId);
        reject(new Error(abortMessage));
      };
      const check = () => {
        if (settled) return true;
        try {
          if (!reserve()) return false;
          settled = true;
          abortSignal?.removeEventListener('abort', onAbort);
          resolve();
        } catch (error) {
          settled = true;
          abortSignal?.removeEventListener('abort', onAbort);
          reject(error);
        }
        return true;
      };
      abortSignal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.push({ id: waiterId, priority, sequence: ++this.waiterSequence, taskId, check });
    });
  }

  private removeWaiter(waiterId: string): void {
    const index = this.waiters.findIndex((waiter) => waiter.id === waiterId);
    if (index !== -1) this.waiters.splice(index, 1);
  }

  private notifyWaiters(): void {
    this.waiters.sort((a, b) => b.priority - a.priority || a.sequence - b.sequence);
    for (let i = 0; i < this.waiters.length; i++) {
      if (this.waiters[i].check()) {
        this.waiters.splice(i, 1);
        i--;
      }
    }
  }

  getWaitingCount(): number {
    return this.waiters.length;
  }

  getWaiters(): Array<{ id: string; priority: number; sequence: number; taskId?: string }> {
    return this.waiters.map(({ id, priority, sequence, taskId }) => ({
      id,
      priority,
      sequence,
      taskId,
    }));
  }

  getActiveCount(): number {
    return this.activeTasks.size + this.activeAssignments.size;
  }

  getActiveAssignmentCount(): number {
    return this.activeAssignments.size;
  }

  getActiveTaskCount(): number {
    return this.activeTasks.size;
  }

  getAgentActiveCount(agentId: string): number {
    return (
      [...this.activeTasks.values()].filter((id) => id === agentId).length +
      [...this.activeAssignments.values()].filter((assignment) => assignment.agentId === agentId)
        .length
    );
  }
}
