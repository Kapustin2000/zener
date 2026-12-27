// src/gateway/maintenance/types.ts — module-local types for the
// maintenance seam's completion-evidence resolution, plus the maintenance.ts
// and reconcile.ts command outcomes and reconciliation reports.
//
// Shim inventory (kept for import compatibility):
// - maintenance.ts: RawStoreEvent
// - release-failed-pane.ts: ReleaseFailedPaneResult

import type { HerdrExecutor, PaneInfo } from '../composition/runtime.ts';
import type { RuntimeGateway } from '#src/runtime/ports/runtime-gateway.ts';
import type { LaunchUsageInput, LaunchUsageResult } from '#src/store/guard/types.ts';
import type { OccupiedSlot } from '#src/orchestration/schedule/admission/census.ts';

/**
 * A durable leaf-report, resolved from the Store, that `complete` accepted as
 * evidence for one task attempt. Every field is copied from Store bytes.
 */
export interface LeafReportCompletionEvidence {
  readonly kind: 'leaf_report';
  readonly report_id: string;
  /** event_id of the originating `leaf_report` Store event. */
  readonly event_id: string;
  /** When the child filed the report (the report's own created_at). */
  readonly observed_at: string;
}

export type CompletionEvidenceResolution =
  | { readonly kind: 'none' }
  | { readonly kind: 'leaf_report'; readonly evidence: LeafReportCompletionEvidence }
  | { readonly kind: 'refused'; readonly code: string; readonly detail: string };

// --- claim release (void-leaf-admission / reclaim-record) --------------------

/** Which census gap a release closes: an un-ended leaf claim, or an ended run's unrecorded reclaim. */
export type ClaimReleaseMode = 'void_leaf' | 'reclaim_absent';

export interface ClaimReleaseInput {
  /** The claim's run, exactly as the census names it (`finding.run_id`). */
  readonly runId: string;
  /** The claimed pane, exactly as the census names it (`finding.pane_id`). */
  readonly paneId: string;
  /** A recorded `decision_recorded` id authorising the release. */
  readonly decisionId: string;
  /** Authenticated principal that authorised an orphan release (`--as owner`); recorded in the event payload. */
  readonly actor?: string;
  /** Refuse when the run or the pane has Store evidence newer than this many hours. */
  readonly quietHours: number;
  /** The caller's own run; a caller never releases its own claim. */
  readonly callerRunId?: string;
}

export type ClaimReleaseRefusal =
  | 'no_claim'             // the Store census view has no claim on this pane by this run
  | 'already_released'     // the claim is already reclaimed or voided
  | 'orchestrator_run'     // void_leaf only: orchestrator claims go through void-admission
  | 'run_ended'            // void_leaf only: an ended run's claim is a reclaim gap, not a void
  | 'run_not_ended'        // reclaim_absent only: an un-ended claim needs a decision-backed void
  | 'self_release'
  | 'decision_unknown'
  | 'recent_evidence'      // the run or pane has evidence inside the quiet window
  | 'pane_list_unreadable'
  | 'pane_list_empty'      // an empty runtime census proves nothing absent
  | 'pane_live';

export type ClaimReleaseOutcome =
  | { readonly kind: 'refused'; readonly reason: ClaimReleaseRefusal; readonly message: string }
  | {
      readonly kind: 'completed';
      readonly state: 'voided' | 'reclaimed';
      readonly runId: string;
      readonly paneId: string;
      readonly tabId: string | null;
      readonly taskId: string | null;
      /** The Store session the release was appended to (the claim's own session). */
      readonly sessionId: string;
    };

// --- maintenance.ts ------------------------------------------------------------

export interface RawStoreEvent {
  [field: string]: unknown;
  session_id: string;
  session_seq: number;
  recorded_at: string;
  event_type: string;
  payload: Record<string, unknown>;
}

export interface MaintenanceDeps {
  /** Legacy seam (tests); wins over `runtime` when passed. Removed in step 3. Defaults to the real adapter. */
  readonly executor?: HerdrExecutor;
  /** Legacy seam (tests); wins over `runtime` when passed. Removed in step 3. Defaults to the real `herdr pane list`. */
  readonly listPanes?: () => Promise<PaneInfo[]>;
  /** S-SDK-RUNTIME-GATEWAY: injectable RuntimeGateway (listAgents, stopAgent). Defaults to `defaultRuntimeGateway`. */
  readonly runtime?: RuntimeGateway;
  readonly now?: () => Date;
  /**
   * The caller's workspace cwd (cli ctx.cwd) for the completion usage probe.
   * The pane-evidenced cwd does not survive the store — redaction runs BEFORE
   * persistence and every persisted tab_created cwd in the recorded corpus is
   * the redacted placeholder — so the caller's cwd is the only usable path.
   * It is caller-asserted, and a WRONG cwd fails CLOSED: the producer records
   * a proven UNKNOWN, never a wrong bind.
   */
  readonly cwd?: string;
  /**
   * Injectable launch-usage producer (tests); defaults to the REAL wiring
   * (IA-005: a missing injection must never silently disable recording).
   */
  readonly recordLaunchUsage?: (input: LaunchUsageInput) => Promise<LaunchUsageResult>;
}

export type VoidAdmissionOutcome =
  | { readonly kind: 'no_claim'; readonly message: string }
  | { readonly kind: 'already_ended'; readonly message: string }
  | { readonly kind: 'self_void'; readonly message: string }
  | { readonly kind: 'decision_unknown'; readonly message: string }
  | { readonly kind: 'pane_list_unreadable'; readonly message: string }
  | { readonly kind: 'pane_live'; readonly message: string }
  | { readonly kind: 'completed'; readonly runId: string; readonly paneId: string };

/** One plain candidate view; the CLI renders the evidence line. */
export interface CloseCandidate {
  readonly task_id: string;
  readonly run_id: string;
  readonly state: string;
  readonly tab_id: string | null;
  readonly pane_id: string | null;
  readonly updated_at: string;
}

export type CloseOutcome =
  | { readonly kind: 'no_match'; readonly taskOnly: boolean; readonly taskId?: string; readonly selectors: string }
  | {
      readonly kind: 'ambiguous';
      readonly taskOnly: boolean;
      readonly candidateCount: number;
      readonly runCount: number;
      readonly taskId?: string;
      readonly selectors: string;
      readonly candidates: readonly CloseCandidate[];
    }
  | { readonly kind: 'refused_state'; readonly message: string }
  | { readonly kind: 'refused_protected'; readonly message: string }
  | { readonly kind: 'refused_evidence'; readonly message: string }
  | { readonly kind: 'operational_failure'; readonly message: string }
  | { readonly kind: 'transition_refused'; readonly message: string }
  | { readonly kind: 'completed'; readonly taskId: string; readonly runId: string; readonly tabId: string | null; readonly state: string };

export type OrchestratorEndOutcome =
  | { readonly kind: 'recorded'; readonly eventId: string; readonly recordedAt: string; readonly runId: string; readonly paneId?: string }
  | { readonly kind: 'no_start'; readonly message: string }
  | { readonly kind: 'already_ended'; readonly message: string }
  | { readonly kind: 'rejected'; readonly message: string };

export type RecordIntegrityOutcome =
  | {
      readonly kind: 'recorded';
      readonly eventId: string;
      readonly recordedAt: string;
      readonly condition: string;
      readonly runId: string;
    }
  | { readonly kind: 'rejected'; readonly message: string };

export type RecordDecisionOutcome =
  | {
      readonly kind: 'recorded';
      readonly eventId: string;
      readonly recordedAt: string;
      readonly decisionId: string;
      readonly runId: string;
    }
  | { readonly kind: 'rejected'; readonly message: string };

export type ReleaseFailedPaneResult =
  | { kind: 'released' | 'already_released'; runId: string; paneId: string }
  | { kind: 'refused'; reason: string };

export type CompleteTaskOutcome =
  | { readonly kind: 'no_record'; readonly message: string }
  | { readonly kind: 'no_such_run'; readonly message: string }
  | { readonly kind: 'already_completed'; readonly taskId: string; readonly runId: string }
  | { readonly kind: 'refused_state'; readonly message: string }
  | { readonly kind: 'transition_refused'; readonly message: string }
  | { readonly kind: 'blocked'; readonly taskId: string; readonly runId: string; readonly leafReportId: string }
  | {
    readonly kind: 'completed'; readonly taskId: string; readonly runId: string;
    /** Set only for the launch-only fallback; never for evidenced completions. */
    readonly completionReason?: string;
    /** The checked `leaf-report:<id>` reference the completion rests on. */
    readonly completionEvidence?: string;
  };

// --- reconcile.ts ----------------------------------------------------------------

export type { OccupiedSlot };

/**
 * The four — and ONLY four — reconciliation classifications.
 *
 * - `live`      a persisted non-terminal claim whose pane appears in the census.
 * - `absent`    the census was READ SUCCESSFULLY and the pane is not in it.
 *               Absent means "PROVEN not there"; it is never produced from a
 *               failed read.
 * - `unmanaged` a live pane with no persisted open claim: runtime state nobody
 *               admitted. Reported per pane, never per attempt.
 * - `unknown`   the census could not be read (fail-closed). Everything is
 *               UNKNOWN; nothing is absent. Also used for an OPEN claim that
 *               carries no pane_id at all: with no pane to check, liveness
 *               cannot be proven either way (same fail-closed rule the
 *               scheduler census applies to `unbacked` claims).
 */
export type ReconciliationClassification =
  | 'live' | 'absent' | 'unmanaged' | 'unknown';

export interface AttemptReconciliation {
  readonly classification: ReconciliationClassification;
  /** Claim identity as persisted; null where the events never recorded one. */
  readonly task_id: string | null;
  readonly run_id: string | null;
  readonly pane_id: string | null;
  readonly tab_id: string | null;
  /**
   * Evidence that produced the classification. Always present, always
   * plain data. For `absent`: the full live pane-id set at census time.
   * For `unknown`: the census error text.
   */
  readonly evidence: {
    readonly reason:
      | 'pane_in_census'
      | 'census_read_ok_pane_absent'
      | 'claim_has_no_pane_id'
      | 'census_unreadable';
    readonly census_error: string | null;
    /** The complete live pane-id set when the census read succeeded; null otherwise. */
    readonly live_pane_ids: readonly string[] | null;
    readonly event_ids: readonly string[];
  };
}

export interface UnmanagedPane {
  readonly pane_id: string;
  /** Why this pane has no open persisted claim. */
  readonly evidence:
    | 'no_persisted_claim'
    | 'all_persisted_claims_for_pane_are_terminal';
}

export interface UnterminatedReport {
  /** An admitted claim with no terminal event and no recorded run_end. */
  readonly counts: Readonly<{
    UNTERMINATED_LIVE: number;
    UNTERMINATED_ABANDONED: number;
  }>;
  readonly total: number;
}

export interface ReconciliationReport {
  /**
   * False exactly when the census reader threw — every attempt is then
   * `unknown` and `unmanaged_panes` is empty (we cannot even name the live
   * panes, so we name nothing and invent nothing).
   */
  readonly census_ok: boolean;
  readonly census_error: string | null;
  /** One entry per non-terminal (open) occupancy claim in the persisted events. */
  readonly attempts: readonly AttemptReconciliation[];
  /** Live panes nobody currently claims. Empty when the census failed. */
  readonly unmanaged_panes: readonly UnmanagedPane[];
  /** Convenience counters (never a substitute for the entries above). */
  readonly counts: Readonly<Record<ReconciliationClassification, number>>;
  /** Operator-facing terminal-coverage summary, derived from these attempts. */
  readonly unterminated: UnterminatedReport;
}

/**
 * A genuinely completed run NEVER appears in this report: its recorded
 * terminal event closed the claim before the restart, and a recorded release
 * (`pane_reclaimed` / `occupancy_claim_released`) closes it too. Absence from
 * `runs` is the proof a run was not interrupted.
 */
export type RestartRunClassification =
  | 'interrupted'
  | 'interrupted_no_pane_evidence'
  | 'unknown';

export interface RestartRunReconciliation {
  readonly classification: RestartRunClassification;
  readonly task_id: string | null;
  readonly run_id: string | null;
  readonly pane_id: string | null;
  readonly tab_id: string | null;
  readonly evidence: {
    readonly reason:
      | 'pane_materialisation_recorded'
      | 'no_pane_materialisation_event'
      | 'claim_has_no_pane_id';
    /** event_ids of the recorded tab_created/pane_assigned events for this claim. */
    readonly materialisation_event_ids: readonly string[];
    /** Every recorded event id in the claim's own evidence chain. */
    readonly claim_event_ids: readonly string[];
  };
}

export interface RestartReconciliationReport {
  /** Constant: this report is derived from recorded events and nothing else. */
  readonly source: 'recorded_events_only';
  /** One entry per OPEN occupancy claim (claim with no recorded end). */
  readonly runs: readonly RestartRunReconciliation[];
  readonly counts: Readonly<Record<RestartRunClassification, number>>;
}
