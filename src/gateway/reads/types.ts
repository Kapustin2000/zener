// src/gateway/reads/types.ts — the module's type surface (C1 placement rule,
// types-split P1, TASK harness-t-types-split-gateway-reads): every exported
// type/interface in src/gateway/reads/** that is imported by ANOTHER file is
// declared HERE; this file carries types only (no runtime declarations —
// zero runtime change).
//
// SHIM INVENTORY — files that moved types here keep a type-only re-export
// (`export type { X } from './types.ts'`) so importers inside and outside the
// module never change:
//   - queries.ts re-exports QueryDeps, ScopedReadDisclosure, DetailedEventRead,
//     RawEvent, TaskView, UsageVerdictItem, StopPaneKillInput, RetryOutcome,
//     AdmissionShape, VerificationOutcome, CensusReport.
//   - postgres-reader.ts re-exports StoreUnavailableReason.
// (store-reader.ts declares no cross-file-imported type and carries no shim;
// classes/functions stay in their logic files. Enforced by
// types-placement.test.ts.)
//
// Types for the read-side application seam (queries.ts: status/usage/census/
// stop/retry/verify). See that file for the logic. (store-reader.ts and
// postgres-reader.ts keep their own concerns — N7 store-selection readers;
// only their cross-file-imported types live here. plan-source.ts and its
// response types moved to zener-board.)

import type { HerdrExecutor } from '#src/runtime/herdr/herdr-gateway.ts';
import type { RuntimeGateway } from '#src/runtime/ports/runtime-gateway.ts';
import type { EventReader } from '#src/store/event-store/types.ts';
import type { TaskRecord } from '#src/orchestration/core/types.ts';
import type { ProductId } from '../registry/types.ts';
import type { CensusReport } from '#src/runtime/census/types.ts';
import type { UsageAggregate, BudgetGuardrailReport } from '#src/store/guard/types.ts';

// Re-exported so CLI callers (which may import only from src/gateway/**
// per the E9-T7 boundary test) can name the census report type without
// reaching into src/runtime/ directly.
export type { CensusReport };

// --- postgres-reader.ts: the fail-closed read error's named reasons -------------

// Reasons of StoreUnavailableError (the class itself — runtime — stays in
// postgres-reader.ts with the selection logic it belongs to).
export type StoreUnavailableReason = 'POSTGRES_READ_UNAVAILABLE' | 'POSTGRES_READ_INTEGRITY_FAILED';

// --- queries.ts: shared plumbing ------------------------------------------------

export interface QueryDeps {
  /** Explicit read-only store port for tests/embedders; production selects authority per read. */
  readonly eventReader?: Pick<EventReader, 'listSessions' | 'readCommitted'>;
  /** Legacy seam (tests); wins over `runtime` when passed. Removed in step 3. Defaults to the real adapter. */
  readonly executor?: HerdrExecutor;
  /** S-SDK-RUNTIME-GATEWAY: injectable RuntimeGateway, used by closeStoppedPane only (stopAgent). Defaults to `defaultRuntimeGateway`. */
  readonly runtime?: RuntimeGateway;
  readonly now?: () => Date;
}

// --- queries.ts: store reads -----------------------------------------------------

// S18-SCOPED-READ-DISCLOSE: what a product-scoped read withheld, and WHY.
// The excluded remainder of a scoped read is NOT homogeneous: some of it
// carries no product_id at all (product UNKNOWN — attributable to NO product,
// the named one included) and some belongs to a DIFFERENT named product.
// Returning the events without this disclosure let an operator read a 124-event
// slice of a 15,037-event store as if it were the whole record. The counts are
// computed in the SAME pass as the read, so they are consistent with what is
// returned by construction and no population is invented.
export interface ScopedReadDisclosure {
  /** The named Product the read was scoped to (never inferred, never defaulted). */
  readonly product_id: ProductId;
  /** Committed events in the same shards that carry NO product_id: product UNKNOWN. */
  readonly excluded_unknown: number;
  /** Committed events in the same shards that resolve to a DIFFERENT named Product. */
  readonly excluded_other_product: number;
}

export interface DetailedEventRead<T> {
  readonly events: T[];
  /** What the scope withheld and why; null when the read was not product-scoped. */
  readonly disclosure: ScopedReadDisclosure | null;
}

export interface RawEvent {
  session_id: string;               // derived from the shard FILENAME, not the line
  session_seq: number;              // coerced to -1 when the line lacks a number
  recorded_at: string;              // coerced to '' when the line lacks a string
  event_type: string;               // coerced to '' when the line lacks a string
  task_id?: string;
  run_id?: string;
  payload: Record<string, unknown>; // coerced to {} when the line lacks an object
  // US014-T6: the reader previously whitelisted the fields above and silently
  // dropped the rest, so consumers saw a lossy Store (census run attribution
  // reads event.correlation?.run_id, which never survived). These named
  // passthroughs document the previously-dropped schema fields; their types
  // describe what the Store WRITES, but the reader does not validate, repair,
  // or interpret — whatever JSON value is on the line is returned verbatim.
  event_id?: unknown;
  schema_version?: unknown;
  agent_id?: unknown;
  host_id?: unknown;
  source_at?: unknown;               // present only when the source supplied one
  correlation?: Record<string, unknown>;
  delivery?: Record<string, unknown>;
  redaction?: Record<string, unknown>;
  // Anything else on the line (future schema fields included) also survives —
  // the reader must never again need a whitelist edit to stop dropping fields.
  [field: string]: unknown;
}

export interface TaskView {
  task_id: string;
  record: TaskRecord;
  /**
   * The run_end fold (zb-t02 ghost rows): the Store's own terminal verdict for
   * this exact run (`run_end.outcome`, e.g. 'voided'), surfaced when the view's
   * record snapshot is still non-terminal. Null when no run_end evidence
   * governs the run, when the run_end names no outcome, or when the record has
   * already reached a terminal state — terminal-source precedence: a real
   * terminal record wins, a void pass can never follow one (both void writers
   * refuse an already-ended run).
   */
  run_outcome: string | null;
  last_event_at: string;
  last_event_type: string;
}

// --- queries.ts: usage --------------------------------------------------------

export interface UsageVerdictItem {
  readonly aggregate: UsageAggregate;
  readonly guardrails: BudgetGuardrailReport;
}

// --- queries.ts: stop ---------------------------------------------------------

export interface StopPaneKillInput {
  readonly taskId: string;
  /** The run whose record/evidence produced the pane (may differ from record.run_id). */
  readonly runId: string;
  readonly record: TaskRecord;
  readonly tabId: string;
  readonly paneId: string | null;
  /** Orchestrator/user tabs that closeTab must refuse. */
  readonly protectedTabIds: readonly string[];
  /** Pane event ids when the pane came from pane_lifecycle evidence, not the record. */
  readonly evidencePaneEventIds?: readonly string[];
}

// --- queries.ts: retry ---------------------------------------------------------

export type RetryOutcome =
  | { readonly kind: 'no_record'; readonly message: string }
  | { readonly kind: 'not_failed'; readonly message: string; readonly state: string }
  | { readonly kind: 'no_failure_class'; readonly message: string }
  | { readonly kind: 'non_retryable'; readonly message: string; readonly failureClass: string }
  | { readonly kind: 'not_allowlisted'; readonly message: string; readonly failureClass: string }
  | { readonly kind: 'transition_refused'; readonly message: string }
  | { readonly kind: 'invalid_record'; readonly message: string }
  | {
      readonly kind: 'completed';
      readonly taskId: string;
      readonly runId: string;
      readonly attempt: number;
      readonly provider: string;
      readonly model: string;
      readonly priorRunId: string;
      readonly failureClass: string;
    };

// --- queries.ts: verify -----------------------------------------------------------

// Fields of the launch contract that the child must echo exactly. session_id
// is deliberately excluded (environment-assigned; the child's live session
// differs from the launch shard id by design).
export interface AdmissionShape {
  task_id: string;
  run_id: string;
  session_id: string;
  provider: string;
  model: string;
  thinking: string;
}

// completed|failed -> verified through the state machine; the verified record
// snapshot is persisted on child_completed. The refused outcome carries the
// transition's named reason (the CLI maps it to exit 3).
export type VerificationOutcome =
  | { readonly kind: 'verified'; readonly taskId: string; readonly state: string }
  | { readonly kind: 'transition_refused'; readonly message: string };

// plan-source.ts response shapes (PlanPredicate/PlanPredicates/PlanBlockedEntry/
// PlanCandidate/PlanView/RegistryProjection/RegistryAbsence/PlanResponse) moved
// to zener-board's plan-source.ts: plan-source.ts itself
// moved there (its only consumers moved with it), and these types
// have no other consumer in src/.
