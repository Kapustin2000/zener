// Shim inventory: task.ts re-exports TaskState, TaskEvent, TaskRecord,
// TaskRecordInput, TransitionResult; recorder.ts re-exports CorrelationInput,
// CorrelationRecord, HierarchyReference, RecorderOptions.
// Types for the task record + pure lifecycle state machine (task.ts), plus
// the orchestration Recorder's options (recorder.ts). See those files for
// the logic.

// --- task.ts -----------------------------------------------------------------

export type TaskState =
  | 'admitted' | 'started' | 'running' | 'completed'
  | 'failed' | 'retryable' | 'contact_unknown'
  | 'verified' | 'pane_reclaimable';

export type TaskEvent =
  | 'started'          // admitted -> started
  | 'running'          // started -> running
  | 'completed'        // running -> completed; admitted -> completed requires explicit evidence
  | 'failed'           // admitted|started|running -> failed
  | 'malformed_output' // started|running -> failed (malformed result: task-level failure)
  | 'retry'            // failed -> retryable
  | 'contact_lost'     // running -> contact_unknown, reason must be silent_alive
  | 'verified'         // completed|failed -> verified
  | 'pane_reclaimable' // verified -> pane_reclaimable
  ;

export interface TaskRecord {
  task_id: string;
  run_id: string;
  session_id: string;
  agent_id: string;
  parent_session_id: string;
  provider: string;
  model: string;
  thinking: string;
  /** Historical-events only (ruling 7): new records never populate this. */
  brief_path?: string;
  tab_id: string | null;
  pane_id: string | null;
  state: TaskState;
  attempt: number;
  created_at: string; // ISO8601
  updated_at: string; // ISO8601
}

export interface TaskRecordInput {
  task_id: string;
  run_id: string;
  session_id: string;
  agent_id: string;
  parent_session_id: string;
  provider: string;
  model: string;
  thinking: string;
  /** Historical-events only (ruling 7): new records never populate this. */
  brief_path?: string;
  tab_id?: string | null;
  pane_id?: string | null;
  attempt?: number;
  created_at?: string;
}

export type TransitionResult =
  | { ok: true; record: TaskRecord; code?: never; error?: never }
  | { ok: false; record?: never; code: string; error: string };

// --- recorder.ts ---------------------------------------------------------------

// Inlined from the deleted src/evidence/correlation/ids.ts:
// input to recorder.ts's correlation()/correlationFromSchema(), and the fully
// materialized record they build.
export interface CorrelationInput {
  parent_session_id?: string;
  child_session_id?: string;
  sender_id?: string;
  recipient_id?: string;
  run_id?: string;
  task_id?: string;
  source_event_id?: string | null;
  delivery_attempt_id?: string | null;
  action_id?: string | null;
  result_id?: string | null;
  refs?: readonly string[];
}

// `source_event_id` is `string | null` and is NEVER auto-filled: Pi supplies no
// stable source event ID, so a null must round-trip as null and must never be
// used as a dedupe key.
export interface CorrelationRecord {
  parent_session_id: string | null;
  child_session_id: string | null;
  sender_id: string | null;
  recipient_id: string | null;
  run_id: string | null;
  task_id: string | null;
  source_event_id: string | null; // exactly what the source supplied, else null
  delivery_attempt_id: string | null;
  // Provenance keys are omitted when absent; historical null values remain
  // readable as UNKNOWN through schema validation and trace helpers.
  action_id?: string;
  result_id?: string;
  refs: string[]; // event_id references
}

export interface HierarchyReference {
  hierarchy_agent_id?: string;
  hierarchy_snapshot_id?: string;
  hierarchy_snapshot_hash?: string;
}

export interface RecorderOptions {
  agent_id: string;
  host_id: string;
  run_id?: string;
  /** Product attribution for new events; omitted for historical-compatible writers. */
  productId?: string;
  /** Project identity for new events; distinct from product attribution. */
  projectId?: string;
  /** Optional owner-assigned hierarchy identities; absent remains UNKNOWN. */
  prdId?: string;
  epicId?: string;
  storyId?: string;
  hierarchy?: HierarchyReference;
  correlation?: CorrelationInput; // base parent/child correlation stamped on every event
  now?: () => string;             // injectable clock (tests/replay)
}
