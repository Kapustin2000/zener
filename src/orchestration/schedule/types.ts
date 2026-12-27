// harness/scheduler/types.ts — OWNED BY S1, frozen in
// VERBATIM from the contract's "Frozen interfaces" block. Do not change shape.

// --- C1 types-split shim inventory (task harness-t-types-split-orchestration-schedule) ---
// Ruling C1 (docs/state/CURRENT-STATE.md): an exported type imported by
// another file moves to the module's types.ts; port files keep their own
// types; Error classes stay with the code that throws them; exported types
// nobody else imports may stay. Each type that MOVED here keeps an `export
// type` shim at its origin so importers OUTSIDE src/orchestration/schedule/
// do not change:
//   loop.ts               → PlannerFn, PlannerGate, StoreWriteFailureCounter, SchedulerResult
//   admission/lock.ts     → AdmissionLockOptions
//   admission/gates.ts    → ProviderBackpressure, OwnedPathConflict, AdmissionGateInput, AdmissionGateVerdict
//   admission/cap.ts      → MaxConcurrencyParse, MaxConcurrencyRefusal, EffectiveCapResolution, EffectiveCapRefusal
//   admission/census.ts   → OccupiedSlot, OccupancyCensus
//   planning/decisions.ts → PLANNER_TICK_SCOPE (runtime shim), DecisionTickPayload
import type { ActiveTaskState, BlockedEntry, CandidateRecord } from './planning/decisions.ts';

// PROBE_UNAVAILABLE (TASK 5.3): distinct from
// PROVIDER_CAPACITY, which stays reserved for the planner's own
// routeQuotaExhausted predicate (SCHEDULER-CONTRACT RULING 2). A probe
// record is a DIFFERENT evidence source (a real attempt's own probe-and-
// record result, src/orchestration/dispatch/token-bank/probe-record.ts) and is never folded
// into PROVIDER_CAPACITY's classification, mirroring the existing precedent
// that LANE_CAP_REACHED stays distinct from PROVIDER_CAPACITY for the same
// reason (see src/orchestration/schedule/admission/gates.ts).
export type ReasonCode = 'DEP_WAIT'|'CONTRACT_WAIT'|'PATH_CONFLICT'|'PROVIDER_CAPACITY'
  |'PANE_UNAVAILABLE'|'POLICY_GATE'|'CONSERVATIVE_DEFAULT'|'GLOBAL_CEILING'|'SCOPE_CAP'|'ERR_NOT_OWNER'|'ERR_TASK_OUT_OF_SCOPE'|'ERR_PARENT_RUN_REQUIRED'|'ERR_PARENT_RUN_NOT_LIVE_ORCHESTRATOR'|'LAUNCH_FAILED'|'CYCLE_REJECTED'
  |'LANE_CAP_REACHED'|'PROBE_UNAVAILABLE'|'POWER_GUARD_ON_BATTERY_LOW';

export type NodeStatus = 'ready'|'blocked'|'running'|'done'|'failed'|'awaiting_orchestrator_decision';

export interface TaskNode {
  task_id: string; feature_id: string;
  dependencies: readonly string[];
  contract_dependencies?: readonly string[];   // CONTRACT_WAIT edges
  owned_paths: readonly string[];
  /** Task card file as recorded in taskmgr; a wave hands it to the leaf. */
  task_card_path?: string;
  /** Optional declared verifier argv; absence is verifier_not_run. */
  check_command?: readonly string[];
  required_provider: string; required_model: string; required_thinking: 'low'|'medium'|'high';
  estimated_cost?: number;
  parallel_group?: string;
  reversibility: 'reversible'|'irreversible';
  status: NodeStatus;
  blocker?: { code: ReasonCode; detail: string };
  run_id?: string; session_id?: string;
}

export interface Decision { task_id: string; admitted: boolean; code?: ReasonCode; detail?: string }

// --- US014-T42: explicit max_concurrency ------------------------------------
// Owner-approved (ORCH-20260917T110658565Z): the concurrency cap is an EXPLICIT
// input validated fail-closed, never an implicit constant and never clamped
// silently. Owner policy alignment (2026-09-29): default raised 7 -> 10 to
// match the explicit policy limit, while the zai-coding-cn (GLM) lane remains capped at 7
// concurrent slots (LANE_CAP_REACHED when exceeded — deliberately NOT
// PROVIDER_CAPACITY, which means the provider pushed back, not that we chose
// not to use the lane). See
// for the recorded
// evidence. NOTE: the repo's former .codex/config.toml carried a Codex
// child-thread limit of 4 — a different limit on a different system that was
// never the basis for these numbers. That file was deleted 2026-09-21 (owner
// ruling, mailbox 459f9a2b); the disclaimer is kept so the 7 is not later
// mistaken for a descendant of it.
export const MAX_CONCURRENCY_DEFAULT = 10;
export const MAX_CONCURRENCY_MIN = 1;
export const MAX_CONCURRENCY_MAX = 18;
/** Provider-lane cap (default 7, owner-amendable): single source in control/admission/lane-cap.ts. */
export { MAX_PROVIDER_LANE_CONCURRENCY, CAPPED_PROVIDER_LANE } from '../control/admission/lane-cap.ts';

/** Named fail-closed refusal codes for invalid max_concurrency input. */
export type MaxConcurrencyRefusalCode =
  | 'ERR_MAX_CONCURRENCY_EMPTY'      // flag supplied with an empty value
  | 'ERR_MAX_CONCURRENCY_NOT_NUMBER' // not a decimal integer ("four", "4x", 4.5)
  | 'ERR_MAX_CONCURRENCY_RANGE';     // integer outside 1..18 (0, 19, negatives)

/**
 * Requested-vs-effective concurrency evidence, recorded into Store
 * planner/admission payloads so a reader can see what the operator asked for,
 * what is actually enforced, and how many slots were occupied at decision
 * time (census/lifecycle visibility; UI data only).
 */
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

export interface Plan {
  ready: readonly string[];
  blocked: readonly { task_id: string; code: ReasonCode; detail: string }[];
  runnable_now: readonly string[];
  parallel_groups: readonly (readonly string[])[];
  max_safe_concurrency: number;
  required_serial_order: readonly string[];
  decisions: readonly Decision[];      // one per node, ALWAYS
  cap: number;
}

// --- types-split P1 (C1): moved from src/orchestration/schedule/loop.ts -----
// (PlannerFn/PlannerGate are the injectable-planner contract; planner.ts owns
// the canonical implementation, the loop depends on the contract shape only,
// so tests can supply deterministic plans.)

export type PlannerFn = (
  nodes: readonly TaskNode[],
  /** task_ids actually running at tick time; the loop feeds its authoritative running set. */
  running?: readonly string[],
  /** configured scheduler cap, when supplied */
  cap?: number,
  /** US014-T42: admission predicates. Capacity classification stays ONLY in
   * the planner (SCHEDULER-CONTRACT RULING 2) — the loop never classifies
   * capacity itself; it only forwards the predicate. */
  gate?: PlannerGate,
) => Plan;

export interface PlannerGate {
  /** true => this node's provider route is unavailable / quota-exhausted. */
  providerUnavailable?: (node: TaskNode) => boolean;
}

// --- moved from src/orchestration/schedule/loop.ts (options/result surface) -

export interface StoreWriteFailureCounter {
  count: number;
}

export interface SchedulerResult {
  completed: readonly string[];
  failed: readonly string[];
  /**
   * VERIFY-HOOK: tasks whose terminal outcome was NOT positively verified —
   * the verifier said no, or never ran (launch failures). Distinguishable
   * from ordinary failures via the child_completed/child_failed event
   * payloads: scope:'unverified' + unverified_reason names the fact.
   */
  unverified: readonly string[];
  outcome: 'all_terminal' | 'deadlocked';
  plans: number;             // how many plan() invocations ran (re-plan count + 1)
  launches: number;
  store_write_failures: number;
}

// --- moved from src/orchestration/schedule/admission/lock.ts ----------------

export interface AdmissionLockOptions {
  timeoutMs?: number; // default 5000
  delayMs?: number;   // retry sleep; default 5
}

// --- moved from src/orchestration/schedule/admission/gates.ts ---------------

export interface ProviderBackpressure {
  provider: string;
  detail: string;
  newest_at: string;
  evidence_event_ids: string[];
}

export interface OwnedPathConflict {
  holders: Array<{ task_id: string | null; path: string }>;
}

export interface AdmissionGateInput {
  requested: number | null;
  effective: number;
  occupied: number;
  source: 'explicit' | 'default' | 'legacy';
  providerBlock?: ProviderBackpressure | null;
  /** Occupied holders whose recorded paths overlap the candidate's paths. */
  pathHolders?: ReadonlyArray<{ task_id: string | null; path: string }> | null;
  /**
   * TASK 5.3 (token-bank probe-and-record): true when the candidate's
   * provider is marked unavailable by the latest probe-record observation
   * (src/orchestration/dispatch/token-bank/probe-record-events.ts's
   * providerProbeUnavailableFromEvents). Distinct evidence source from
   * `providerBlock` (pane-death backpressure) — never merged into
   * PROVIDER_CAPACITY, which stays reserved for the planner's own
   * routeQuotaExhausted predicate.
   */
  probeBlocked?: boolean;
  /** W42 power guard: Observer-recorded battery state < 30% on battery (src/runtime/power/power-guard.ts). Checked first. */
  powerBlock?: { percent: number; detail: string } | null;
}

export type AdmissionGateVerdict =
  | { admitted: true; concurrency: ConcurrencyEvidence }
  | {
      admitted: false;
      code: ReasonCode;
      detail: string;
      concurrency: ConcurrencyEvidence;
    };

// --- moved from src/orchestration/schedule/admission/cap.ts -----------------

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

// --- moved from src/orchestration/schedule/admission/census.ts --------------

export interface OccupiedSlot {
  task_id: string | null;
  run_id: string | null;
  tab_id: string | null;
  pane_id: string | null;
  role: string | null;
  /** Provider of the admitted child (child_admitted record.provider / route.provider); null when unrecorded. nc-zen-01. */
  provider?: string | null;
  owned_paths: string[];
  evidence_event_ids: string[];
}

export interface OccupancyCensus {
  /**
   * Slots ACTUALLY HELD. Reconciled: live-backed + unbacked (see below).
   * Unreconciled (caller passed no livePaneIds): the raw open set — preserved
   * verbatim pre-hotfix meaning; the CALLER decides whether to reconcile.
   */
  slots: OccupiedSlot[];
  count: number;
  /**
   * US014-T46 (owner decision D-MVP-008, deadlock :125) — the three-way
   * classification of open Store claims against the LIVE runtime. Meaningful
   * only when the caller reconciled (passed livePaneIds); otherwise empty.
   *
   * backed: claims whose recorded pane the runtime confirms LIVE. These — and
   *   only these, plus unbacked — occupy a launch slot.
   * stale: claims whose pane is ABSENT from the runtime. These are stale
   *   historical records, not running agents, so they must NOT consume a
   *   launch slot — but they are reported, never silently dropped, because a
   *   vanished pane is itself evidence.
   * unbacked: claims with NO pane id to check against the runtime. Counted
   *   OCCUPYING (fail-closed): an unidentifiable claim must never be the
   *   reason a cap is exceeded. Reported separately so the operator can
   *   retire it through the recorded recovery path.
   */
  backed: OccupiedSlot[];
  stale: OccupiedSlot[];
  unbacked: OccupiedSlot[];
  stale_count: number;
  unbacked_count: number;
}

// --- moved from src/orchestration/schedule/planning/decisions.ts ------------
// PLANNER_TICK_SCOPE is a runtime const (the payload's scope discriminator;
// C1: `as const` tables + derived types go to types.ts). decisions.ts
// re-exports it (runtime shim) and imports it for its own use — one
// definition; types.ts imports nothing at runtime from planning/, so there is
// no runtime cycle.

export const PLANNER_TICK_SCOPE = 'planner_decision_tick';

export interface DecisionTickPayload {
  scope: typeof PLANNER_TICK_SCOPE;
  decided_at: string;
  cap: number;
  max_safe_concurrency: number;
  /** tasks actually running at tick time. */
  actual_concurrency: number;
  running: string[];
  runnable_now: string[];
  ready: string[];
  blocked: BlockedEntry[];
  deferred: BlockedEntry[]; // gate-passed but cap-deferred (CONSERVATIVE_DEFAULT)
  candidates: CandidateRecord[];
  active: ActiveTaskState[];
}
