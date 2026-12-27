// Dependency-aware READY queue. Pure control-plane state; no runtime or Store I/O.
import type { ReadyTaskState, ReadyTask, QueuedTask } from './types.ts';

export class ReadyQueue {
  private readonly tasks = new Map<string, QueuedTask>();

  seed(task: ReadyTask, state: ReadyTaskState = 'READY'): QueuedTask {
    if (this.tasks.has(task.taskId)) throw new Error(`task already exists: ${task.taskId}`);
    const queued = { ...task, dependencies: [...(task.dependencies ?? [])], state } as QueuedTask;
    this.tasks.set(task.taskId, queued);
    this.refreshDependents();
    return queued;
  }

  add(task: ReadyTask, state: ReadyTaskState = 'READY'): QueuedTask { return this.seed(task, state); }

  get(taskId: string): QueuedTask | undefined { return this.tasks.get(taskId); }

  all(): QueuedTask[] { return [...this.tasks.values()]; }

  ready(): QueuedTask[] {
    this.refreshDependents();
    return this.all().filter((task) => task.state === 'READY');
  }

  readyTasks(): QueuedTask[] { return this.ready(); }

  transition(taskId: string, state: ReadyTaskState): QueuedTask {
    const current = this.tasks.get(taskId);
    if (!current) throw new Error(`unknown task: ${taskId}`);
    const next = { ...current, state, blockedBy: undefined } as QueuedTask;
    this.tasks.set(taskId, next);
    this.refreshDependents();
    return next;
  }

  markInProgress(taskId: string): QueuedTask { return this.transition(taskId, 'IN_PROGRESS'); }
  markDone(taskId: string): QueuedTask { return this.transition(taskId, 'DONE'); }
  markFailed(taskId: string): QueuedTask { return this.transition(taskId, 'FAILED'); }
  markWaitingReview(taskId: string): QueuedTask { return this.transition(taskId, 'WAITING_REVIEW'); }
  markBlocked(taskId: string): QueuedTask { return this.transition(taskId, 'BLOCKED'); }

  private refreshDependents(): void {
    for (const task of this.tasks.values()) {
      if (task.state !== 'READY') continue;
      const dependencies = task.dependencies ?? [];
      const failed = dependencies.filter((id) => {
        const dep = this.tasks.get(id);
        return dep?.state === 'FAILED' || dep?.state === 'BLOCKED';
      });
      if (failed.length > 0) {
        this.tasks.set(task.taskId, { ...task, state: 'BLOCKED', blockedBy: failed });
      }
    }
  }
}

export function createReadyQueue(tasks: readonly ReadyTask[] = []): ReadyQueue {
  const queue = new ReadyQueue();
  for (const task of tasks) queue.seed(task);
  return queue;
}
