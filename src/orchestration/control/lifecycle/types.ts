// Types for the lifecycle idempotency policy (lifecycle-idempotency.ts).

// --- lifecycle-idempotency ---------------------------------------------------

export type LifecycleAction = 'complete' | 'verify' | 'close';
export type LifecycleDecisionKind = 'first' | 'noop' | 'refusal';

/** The durable facts needed to distinguish a repeat from a retry. */
export interface RecordedLifecycleState {
  readonly taskId: string;
  /** Monotonically increasing attempt number (starting at 1). */
  readonly attempt: number;
  readonly status: 'pending' | 'running' | 'failed' | 'completed' | 'verified' | 'pane_reclaimable';
  /** Attempt number on which each action was successfully applied. */
  readonly applied?: Partial<Record<LifecycleAction, number>>;
  /** Attempts that genuinely failed and may be retried. */
  readonly failedAttempts?: readonly number[];
}

export interface LifecycleDecision {
  readonly kind: LifecycleDecisionKind;
  readonly action: LifecycleAction;
  readonly taskId: string;
  readonly attempt: number;
  readonly reason: string;
  /** False for both no-ops and refusals: neither emits evidence. */
  readonly emitEvidence: boolean;
}

// --- lifecycle-consumer: input shape -------------------------------------------

export interface LifecycleEvent {
  message_id: string; schema_version: 1;
  /** Explicit provenance: queue events are never allowed to masquerade as JSONL input. */
  transport?: 'queue' | 'jsonl';
  kind: 'COMPLETE' | 'VERIFY' | 'CLOSE' | 'RECLAIM' | 'REFILL' | 'FAILED';
  run_id: string; task_id: string; pane_id?: string; tab_id?: string; action_id?: string; result_id?: string;
  idempotency_key: string; enqueued_at: string; attempt: number; payload?: Record<string, unknown>;
}

export const ARTIFACT_KINDS = [
  'curl_transcript', 'cli_transcript', 'browser_screenshot', 'browser_video',
  'before_output', 'after_output', 'failure_reproduction', 'test_output',
  'diff_or_measurement', 'critic_report', 'unknown_note',
] as const;

export const WORK_TYPES = ['backend', 'frontend', 'refactor', 'bugfix', 'tests', 'docs/design'] as const;
export type WorkType = typeof WORK_TYPES[number];

export interface AcceptanceCheck {
  name: string;
  status: 'pass' | 'fail' | 'unknown';
  reason?: string;
  artifact_id?: string;
}

export interface AcceptanceEvidenceCheckResult {
  status: 'PASS' | 'FAIL' | 'UNKNOWN';
  lifecycle_action: 'VERIFY' | 'REJECT' | 'ESCALATE';
  package_id: string | null;
  work_type: WorkType;
  checks: readonly AcceptanceCheck[];
}
export interface LifecycleOutcome { message_id:string; kind:'first'|'noop'|'refusal'|'dead_letter'; action:'complete'|'verify'|'close'|'refill'; evidenceEmitted:number; reconciled?:readonly string[]; /** Structural acceptance-evidence result when an acceptancePolicy gate ran (COMPLETE only). */ evidence?: AcceptanceEvidenceCheckResult; }
