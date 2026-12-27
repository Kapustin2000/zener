// Module-local types for src/communication/intercom/ (pi-hooks Lane 3 onward).
//
// SHIM INVENTORY (C1 placement rule, types-split coverage 2026-10-01): the
// types listed here are re-exported from their origin files via
// `export type { … } from './types.ts'` shims, so importers inside and
// outside the module never change:
//   - intercom.ts: Admission, AdmissionVerdict
//   - pane-output-source.ts: LaunchLivenessOutcome, PaneProviderFailure

// PaneProviderFailure's cause vocabulary is owned by the provider-failure
// classifier in pane-output-source.ts (the PROVIDER_FAILURE_CAUSES runtime
// const stays there — types.ts stays runtime-free); this is a type-only
// import, erased at runtime.
import type { ProviderFailureCause } from './pane-output-source.ts';

/**
 * One `PROVIDER_FAILURE` line as the harness-report pi extension wrote it
 * from pi's `after_provider_response` hook (the real HTTP status, not prose).
 * Raw report only: classification into a ProviderFailureCause lives with the
 * rest of that vocabulary in pane-output-source.ts.
 */
export interface ProviderFailureReport {
  task_id: string;
  run_id: string;
  /** HTTP status code pi received from the provider. */
  status: number;
  /** The provider's `retry-after` header value, or null when absent. */
  retry_after: string | null;
}

export type HookProgressPhase = 'turn_start' | 'turn_end';

export interface HookProgressReport {
  task_id: string;
  run_id: string;
  phase: HookProgressPhase;
  turn_index: number;
  tool_count: number;
  tool_errors: number;
  tools: string[];
}

/**
 * The classified pane-death evidence (US014-T48): the named cause, the
 * provider's own code where the line carries one, and the one bounded
 * evidence line. Declared here (types-split coverage 2026-10-01) because
 * LaunchLivenessOutcome below carries it across the intercom boundary.
 */
export interface PaneProviderFailure {
  cause: ProviderFailureCause;
  /** The provider's own code where the line carries one (e.g. `1302`, `429`, `401`). */
  provider_code: string | null;
  /** The matching output line, one-line and bounded — this is evidence text. */
  line: string;
}

export type HookTerminalKind = 'agent_end' | 'session_shutdown';

export interface HookTerminalReport {
  task_id: string;
  run_id: string;
  kind: HookTerminalKind;
  reason: string;
}

// Shared public contracts used across the intercom boundary.
export interface Admission {
  task_id: string; run_id: string; session_id: string; provider: string; model: string; thinking: string;
}

export interface PiIntercomSender {
  send(to: string, options: { text: string; messageId?: string }): Promise<{
    id: string; delivered: boolean; delivery?: string; outcomeKnown?: boolean; retryable?: boolean; reason?: string;
  }>;
}

/** Verdict of verifyAdmission() — ANY pinned-field mismatch fails the launch. */
export type AdmissionVerdict =
  | { ok: true }
  | { ok: false; field: string; expected: string; actual: string };

export type LaunchLivenessOutcome =
  | { kind: 'protocol'; message_kind: 'admission' | 'progress' | 'completion'; task_id: string | null; line: string; observed_output_bytes: number }
  | { kind: 'provider_failure'; failure: PaneProviderFailure; observed_output_bytes: number }
  | { kind: 'pane_gone'; observed_output_bytes: number }
  | { kind: 'unresolved'; zero_output: boolean; observed_output_bytes: number; suspected_provider_failure: PaneProviderFailure | null };
