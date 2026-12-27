// Types for the admission control-plane modules: the dedicated admission
// contract (admission-repository.ts), the dispatcher envelope adapter
// (dispatcher-admission.ts), the control queue/dispatcher seam
// (dispatcher.ts), and the dependency-aware READY queue (ready-queue.ts).
// See those files for the logic.
//
// Shim inventory: scoped-ownership.ts re-exports OrchestratorClaim from this file
// for importers outside the admission module.
//
// ready-batch.ts, batch-admit.ts and batch-launch.ts (and their
// ReadyBatchPolicy/ReadyBatchInput/BatchAdmission*/BatchLaunch* types) were
// removed 2026-09-25 (dead code;).
// ReadyBatchTask stays: it is still used by src/orchestration/control/capacity/types.ts.

import type { StoredEvent } from '#src/store/guard/types.ts';
import type { TaskNode } from '#src/orchestration/schedule/types.ts';

// --- scoped-ownership.ts ---------------------------------------------------------

export interface OrchestratorClaim {
  runId: string; scope: string[]; laneCap: number | null;
  /** Provider-lane cap for this run: DEFAULT_PROVIDER_LANE_CAP (7) unless the OWNER amended it (1..18). */
  providerLaneCap: number;
}

// --- ready-queue.ts --------------------------------------------------------------

export type ReadyTaskState = 'READY' | 'IN_PROGRESS' | 'BLOCKED' | 'WAITING_REVIEW' | 'DONE' | 'FAILED';

export interface ReadyTask {
  readonly taskId: string;
  readonly dependencies?: readonly string[];
  readonly provider?: string;
  readonly model?: string;
  readonly [key: string]: unknown;
}

export interface QueuedTask extends ReadyTask {
  readonly state: ReadyTaskState;
  readonly blockedBy?: readonly string[];
}

// --- ReadyBatchTask (formerly ready-batch.ts, removed 2026-09-25) ------------------
// Retained: still consumed by src/orchestration/control/capacity/types.ts.

/** A task shape accepted by the selector; TaskNode is the normal caller. */
export type ReadyBatchTask = Pick<TaskNode,
  'task_id' | 'dependencies' | 'owned_paths' | 'required_provider' | 'required_model' | 'status'> &
  Partial<Pick<TaskNode, 'contract_dependencies'>>;

// --- admission-repository.ts -----------------------------------------------------------

export interface ConcurrencyEvidence {
  /** Operator-supplied value; null = not supplied (default applied). */
  requested: number | null;
  /** Enforced cap: an integer in 1..18. */
  effective: number;
  /** Slots in use at decision time (cross-path census). */
  occupied: number;
  /** effective - occupied, floored at 0. */
  free: number;
  /** How `effective` was derived: operator flag, safe default, or legacy option. */
  source: 'explicit' | 'default' | 'legacy';
}

export interface OccupiedSlot {
  task_id: string | null;
  run_id: string | null;
  tab_id: string | null;
  pane_id: string | null;
  role: string | null;
  owned_paths: string[];
  evidence_event_ids: string[];
}

export interface OccupancyCensus {
  /**
   * Slots ACTUALLY HELD. Reconciled: live-backed + unbacked (C3). Unreconciled
   * (caller passed no livePaneIds): the raw open set — pre-hotfix meaning
   * preserved verbatim; the CALLER decides whether to reconcile.
   */
  slots: OccupiedSlot[];
  count: number;
  /**
   * C3 three-way classification of open Store claims against the LIVE runtime
   * (US014-T46, owner decision D-MVP-008). Meaningful only when the caller
   * reconciled (passed livePaneIds); otherwise empty.
   *
   * backed: claims whose recorded pane the runtime confirms LIVE — these, plus
   *   unbacked, occupy a launch slot.
   * stale: claims whose pane is ABSENT from the runtime — stale historical
   *   records, NOT occupying, but reported and never silently dropped (a
   *   vanished pane is itself evidence).
   * unbacked: claims with NO pane id to check against the runtime — counted
   *   OCCUPYING (fail-closed): an unidentifiable claim must never be the
   *   reason a cap is exceeded. Retired only through the recorded recovery
   *   path (`integrity_condition{occupancy_claim_released}`).
   */
  backed: OccupiedSlot[];
  stale: OccupiedSlot[];
  unbacked: OccupiedSlot[];
  stale_count: number;
  unbacked_count: number;
}

/** Plain occupancy evidence (camelCase DTO; the STORE payload boundary is snake_case — see below). */
export interface OccupancyEvidence {
  backed: number;
  stale: number;
  unbacked: number;
  liveRuntimePanes: number;
}

export interface ProviderBackpressure {
  provider: string;
  detail: string;
  newest_at: string;
  evidence_event_ids: string[];
}

export interface OwnedPathConflict {
  holders: Array<{ task_id: string | null; path: string }>;
}

/** Refusal codes the admission contract emits. Subset of the frozen scheduler ReasonCode set. */
export type AdmissionRefusalCode = 'PATH_CONFLICT' | 'PROVIDER_CAPACITY' | 'CONSERVATIVE_DEFAULT'
  | 'PANE_UNAVAILABLE' | 'LANE_CAP_REACHED' | 'POWER_GUARD_ON_BATTERY_LOW';

export type MaxConcurrencyRefusalCode =
  | 'ERR_MAX_CONCURRENCY_EMPTY'      // flag supplied with an empty value
  | 'ERR_MAX_CONCURRENCY_NOT_NUMBER' // not a decimal integer ("four", "4x", 4.5)
  | 'ERR_MAX_CONCURRENCY_RANGE';     // integer outside 1..18 (0, 19, negatives)

export interface MaxConcurrencyParse {
  ok: true;
  value: number;
  defaulted: boolean;
}
export interface MaxConcurrencyRefusal {
  ok: false;
  code: MaxConcurrencyRefusalCode;
  detail: string;
}

export interface EffectiveCapResolution {
  ok: true;
  /** What the operator explicitly asked; null = defaulted (nothing supplied). */
  requested: number | null;
  effective: number;
  source: 'explicit' | 'default' | 'legacy';
}
export interface EffectiveCapRefusal {
  ok: false;
  code: MaxConcurrencyRefusalCode;
  detail: string;
}

export interface AdmissionGateInput {
  requested: number | null;
  effective: number;
  occupied: number;
  source: 'explicit' | 'default' | 'legacy';
  providerBlock?: ProviderBackpressure | null;
  /** Occupied holders whose recorded paths overlap the candidate's paths. */
  pathHolders?: ReadonlyArray<{ task_id: string | null; path: string }> | null;
  /** W42 power guard (src/runtime/power/power-guard.ts). Checked first. */
  powerBlock?: { percent: number; detail: string } | null;
}

export type AdmissionGateVerdict =
  | { admitted: true; concurrency: ConcurrencyEvidence }
  | {
      admitted: false;
      code: AdmissionRefusalCode;
      detail: string;
      concurrency: ConcurrencyEvidence;
    };

export interface ReservationRoute {
  provider: string;
  model: string;
  thinking: string;
  is_default_leaf?: boolean;
}

/** Store-payload occupancy: the snake_case byte-identity boundary. */
export interface ReservationOccupancy {
  backed: number;
  stale: number;
  unbacked: number;
  live_runtime_panes: number;
}

export interface AdmissionReservationPayload {
  /** Census alias keys live here: task_id, run_id, tab_id, pane_id. */
  record: Record<string, unknown>;
  /** The path-lock key (ruling 1A): declared owned paths, [] claims nothing. */
  owned_paths: string[];
  /** Historical events only; new payloads never write this. */
  brief_path?: string;
  brief_pointer?: string;
  route: ReservationRoute;
  /** Requested-vs-effective evidence (C6). */
  concurrency: ConcurrencyEvidence;
  /**
   * Absent when the runtime was unreadable — occupancy is UNKNOWN, never a
   * fabricated or zero-filled count (fail-closed; inventory invariant 2).
   */
  occupancy?: ReservationOccupancy;
}

export interface AdmissionReservationAppend {
  session_id: string;
  task_id: string;
  run_id: string;
  payload: AdmissionReservationPayload;
}

export interface AdmissionLockOptions {
  /** Bounded wait budget; default 5000 ms (ADMISSION_LOCK_TIMEOUT_MS). */
  timeoutMs?: number;
  /** Retry sleep while contended; default 5 ms (ADMISSION_LOCK_RETRY_MS). */
  delayMs?: number;
}

/**
 * THE dedicated admission contract for a Store backend. ASYNC (design decision
 * R-A0): the critical section is an async function and `withAdmissionLock`
 * holds the lock until its promise settles — an implementation that releases
 * on the first microtask (`fn => fn()`) is NOT a lock. The read and the
 * reservation are typed `T | Promise<T>` while the Store bottoms are still
 * synchronous; callers always await them. The 5 s lock budget stays
 * load-bearing (inventory §3.4).
 */
export interface AdmissionRepository {
  /**
   * C1 — tolerant committed-corpus read: every committed line of every
   * session shard, per-line parse, truncated/unparsable tails tolerated
   * silently (the committed prefix stays authoritative), unreadable files
   * skipped, a missing sessions directory meaning "nothing has ever been
   * admitted" ([]). NOT the quarantine-conditions read — admission never
   * invents conditions.
   */
  readEventsForAdmission(): readonly StoredEvent[] | Promise<readonly StoredEvent[]>;
  /**
   * C7 — cross-process admission critical section: exclusive-create lock
   * naming the holder pid/host/started_at, takeover only from a DEAD holder,
   * bounded wait, then a named fail-closed refusal
   * (ERR_ADMISSION_LOCK_TIMEOUT) — operational, never unbounded, never
   * silent. An unreadable lock file is treated as a LIVE holder. The census
   * read AND the reserve (below) run inside ONE such critical section
   * (inventory invariant 1).
   */
  withAdmissionLock<T>(fn: () => Promise<T>, opts?: AdmissionLockOptions): Promise<T>;
  /**
   * C8 — the atomic half of the reserve: append the child_admitted
   * reservation evidence INSIDE the lock (the slot claim). Today this is the
   * single-writer append through the recorder; on a transactional backend
   * it is the single-transaction event+projection+enqueue boundary — never a
   * second, independent writer.
   */
  appendAdmissionReservation(reservation: AdmissionReservationAppend): void | Promise<void>;
}
