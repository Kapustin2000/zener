// harness/core/task.ts — task record + pure lifecycle state machine.
// Erasable-types only.
//
// State machine (EXACT; no extra states, no invented transitions):
//   admitted -> started -> running -> completed
//   admitted -> started -> failed
//   admitted -> failed
//   failed -> retryable
//   running -> contact_unknown   (ONLY via silent-alive signal)
//   completed|failed -> verified
//   verified -> pane_reclaimable
//
// Illegal transitions are REJECTED BY NAME, never silently allowed.
// Malformed output maps to `failed` (+ then `retryable`), NEVER `contact_unknown`.

import type { TaskState, TaskEvent, TaskRecord, TaskRecordInput, TransitionResult } from './types.ts';
export type { TaskState, TaskEvent, TaskRecord, TaskRecordInput, TransitionResult } from './types.ts';

// --- Typed identities --------------------------------------------------------
// Inlined from the deleted src/evidence/correlation/ids.ts:
// task.ts is the sole consumer of these id constructors. Branded string ids
// are cheap type safety; zero runtime cost after strip-types.
declare const brandAgent: unique symbol;
declare const brandSession: unique symbol;
declare const brandRun: unique symbol;
declare const brandTask: unique symbol;
declare const brandHost: unique symbol;

export type AgentId = string & { [brandAgent]: true };
export type SessionId = string & { [brandSession]: true };
export type RunId = string & { [brandRun]: true };
export type TaskId = string & { [brandTask]: true };
export type HostId = string & { [brandHost]: true };

// Ids are opaque tokens: non-empty, no whitespace, no control chars, bounded length.
const ID_MAX = 256;
const ID_RE = /^[^\s\x00-\x1f\x7f]+$/;

function makeId<T>(value: string, what: string): T {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${what}: must be a non-empty string`);
  }
  if (value.length > ID_MAX) {
    throw new TypeError(`${what}: exceeds ${ID_MAX} characters`);
  }
  if (!ID_RE.test(value)) {
    throw new TypeError(`${what}: must contain no whitespace or control characters`);
  }
  return value as T;
}

export function agentId(value: string): AgentId { return makeId<AgentId>(value, 'agent_id'); }
export function sessionId(value: string): SessionId { return makeId<SessionId>(value, 'session_id'); }
export function runId(value: string): RunId { return makeId<RunId>(value, 'run_id'); }
export function taskId(value: string): TaskId { return makeId<TaskId>(value, 'task_id'); }
export function hostId(value: string): HostId { return makeId<HostId>(value, 'host_id'); }

export const TASK_STATES: readonly TaskState[] = [
  'admitted', 'started', 'running', 'completed',
  'failed', 'retryable', 'contact_unknown',
  'verified', 'pane_reclaimable',
];

export class TaskTransitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TaskTransitionError';
  }
}

function assertIso(value: string, field: string): void {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(value)) {
    throw new TaskTransitionError(`${field}: must be ISO8601 string`);
  }
}

export function makeTaskRecord(input: TaskRecordInput): TaskRecord {
  const created = input.created_at ?? new Date().toISOString();
  assertIso(created, 'created_at');
  return {
    task_id: taskId(input.task_id),
    run_id: runId(input.run_id),
    session_id: sessionId(input.session_id),
    agent_id: agentId(input.agent_id),
    parent_session_id: sessionId(input.parent_session_id),
    provider: input.provider,
    model: input.model,
    thinking: input.thinking,
    brief_path: input.brief_path,
    tab_id: input.tab_id ?? null,
    pane_id: input.pane_id ?? null,
    state: 'admitted',
    attempt: input.attempt ?? 1,
    created_at: created,
    updated_at: created,
  };
}

// Legal transitions: from-state x event -> to-state.
const TRANSITIONS: Readonly<Record<TaskState, Partial<Record<TaskEvent, TaskState>>>> = {
  admitted:         { started: 'started', failed: 'failed', completed: 'completed' },
  started:          { running: 'running', failed: 'failed', malformed_output: 'failed' },
  running:          { completed: 'completed', failed: 'failed', malformed_output: 'failed', contact_lost: 'contact_unknown' },
  completed:        { verified: 'verified' },
  failed:           { retry: 'retryable', verified: 'verified' },
  retryable:        {}, // re-admission for a new attempt creates a NEW record (attempt+1)
  contact_unknown:  {}, // terminal pending human decision; no automatic transition
  verified:         { pane_reclaimable: 'pane_reclaimable' },
  pane_reclaimable: {},
};

// PURE: returns a NEW record or an explicit named error. Never mutates.
export function transition(record: TaskRecord, event: TaskEvent, opts?: {
  at?: string;                    // override updated_at (tests/replay)
  contact_reason?: string;        // required for 'contact_lost': must be 'silent_alive'
  completion_reason?: string;      // required for admitted -> completed
}): TransitionResult {
  if (!TASK_STATES.includes(record.state)) {
    return { ok: false, code: 'ERR_UNKNOWN_STATE', error: `ERR_UNKNOWN_STATE: unknown state ${JSON.stringify(record.state)}` };
  }
  if (opts?.at !== undefined) assertIso(opts.at, 'at');

  if (event === 'contact_lost' && opts?.contact_reason !== 'silent_alive') {
    return {
      ok: false,
      code: 'ERR_CONTACT_LOST_REQUIRES_SILENT_ALIVE',
      error: 'ERR_CONTACT_LOST_REQUIRES_SILENT_ALIVE: contact_unknown is reachable ONLY via a silent-alive signal (process alive AND silent); malformed output must use failed',
    };
  }

  if (record.state === 'admitted' && event === 'completed' && opts?.completion_reason !== 'COMPLETED_WITHOUT_OBSERVED_START') {
    return {
      ok: false,
      code: 'ERR_COMPLETION_REQUIRES_EXPLICIT_EVIDENCE',
      error: 'ERR_COMPLETION_REQUIRES_EXPLICIT_EVIDENCE: admitted -> completed requires COMPLETED_WITHOUT_OBSERVED_START',
    };
  }

  const to = TRANSITIONS[record.state][event];
  if (to === undefined) {
    return {
      ok: false,
      code: 'ERR_ILLEGAL_TRANSITION',
      error: `ERR_ILLEGAL_TRANSITION: ${record.state} -[${event}]-> is not a legal transition`,
    };
  }
  return {
    ok: true,
    record: {
      ...record,
      state: to,
      updated_at: opts?.at ?? new Date().toISOString(),
    },
  };
}

// Explicit helper: a malformed result is a TASK-level failure mapped to `failed`,
// and the failed record is immediately retry-eligible. It must NEVER produce
// contact_unknown (see transition(): 'malformed_output' only targets 'failed').
export function malformedOutput(record: TaskRecord, opts?: { at?: string }): TransitionResult {
  return transition(record, 'malformed_output', opts);
}
