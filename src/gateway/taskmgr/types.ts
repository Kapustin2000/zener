// Shim inventory: hierarchy-status.ts re-exports HierarchyKind; task-dependencies.ts re-exports
// TaskDependencyFields; create-entity.ts re-exports EntityFields; content.ts re-exports
// ContentKind, EntityContent; projector.ts re-exports ProjectorCatchUpResult; transition-entity.ts
// re-exports EntityTransitionFields; execution-truth-link.ts re-exports ExecutionTerminalOutcome,
// TaskmgrTruthLinkInput, TaskmgrTruthLinkResult; create-guard.ts re-exports TaskCreateGuardInput,
// TaskCreateGuardDiagnostic, TaskCreateGuardResult, TaskCreateGuardOptions; transition-task.ts
// re-exports TransitionFields, TransitionResult.

export type HierarchyKind = 'project' | 'prd' | 'epic' | 'story';

export type TaskDependencyFields = {
  taskId: string;
  dependsOnTaskId?: string;
  kind?: string;
};

export type EntityFields = Record<string, string | undefined> & { content?: EntityContent };

export type ContentKind = 'prd' | 'epic' | 'story' | 'task';
export type EntityContent = Record<string, string>;

export type ProjectorCatchUpResult = {
  applied: number;
  skipped: number;
  /** Future-kind events named in `poisoned` but deliberately left without a ledger marker (re-examined every call). */
  unmarked: number;
  /** Events whose apply failed and were isolated into a named per-event poison state. */
  poisoned: Array<{ eventId: string; message: string }>;
  lastEventId: string | null;
};

export type EntityTransitionFields = {
  'project-id'?: string; 'prd-id'?: string; 'epic-id'?: string; 'story-id'?: string;
  to?: string; actor?: string; detail?: string;
};

export type ExecutionTerminalOutcome =
  | { kind: 'verified' }
  | { kind: 'failed'; attempt: number; failureClass: string }
  | { kind: 'killed' };

export type TaskmgrTruthLinkInput = {
  taskId: string;
  runId: string;
  actor: string;
  outcome: ExecutionTerminalOutcome;
};

export type TaskmgrTruthLinkResult =
  | { skipped: true; reason: 'NOT_TASKMGR_SOURCED' | 'ALREADY_LINKED_FOR_RUN' }
  | { skipped: false; reasonCode: string; toStatus: string };

export interface TaskCreateGuardInput {
  readonly actor: string | undefined;
  readonly taskId: string | undefined;
}

export interface TaskCreateGuardDiagnostic {
  readonly operation: 'task.create';
  readonly decision: 'allow' | 'refuse';
  readonly reason_code: 'ALLOWED' | 'ACTOR_REQUIRED' | 'ORCHESTRATOR_ACTOR_INVALID' | 'ORCHESTRATOR_TASK_ID_REQUIRED' | 'RUN_CREATE_LIMIT_REACHED';
  readonly actor?: string;
  readonly run_id?: string;
  readonly task_id?: string;
  readonly create_count?: number;
  readonly max_creates?: number;
}

export interface TaskCreateGuardResult {
  readonly allowed: boolean;
  readonly diagnostic: TaskCreateGuardDiagnostic;
}

export interface TaskCreateGuardOptions {
  readonly maxCreatesPerRun?: number;
}

export type TransitionFields = {
  'task-id'?: string;
  to?: string;
  from?: string;
  actor?: string;
  'source-event-id'?: string;
  detail?: string;
};

export type TransitionResult = { event_id: string; task: Record<string, unknown> | undefined };
