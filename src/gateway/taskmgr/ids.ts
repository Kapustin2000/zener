// Tiny clock/id helpers shared by create-entity.ts and transition-task.ts. Byte-identical to
// the `now`/`id` helpers in the old harness/application/taskmgr/repository.ts.
export function now(): string {
  return new Date().toISOString();
}

export function newTaskmgrEventId(): string {
  return `taskmgr-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}
