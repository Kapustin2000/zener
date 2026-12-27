// src/gateway/admission/types.ts — the module's type surface (C1 placement
// rule, types-split coverage): every exported type/interface in
// src/gateway/admission/** that is imported by ANOTHER file is declared HERE;
// this file carries types only (no runtime declarations — zero runtime change).
//
// SHIM INVENTORY — the moved type remains available from its origin file via a
// type-only re-export shim so importers inside and outside the module never
// change:
//   - orchestrator-admission.ts re-exports OrchestratorAdmissionOutcome.


// Unreachable over real sha256 output; fail-closed rather than admit hashless.
export type OrchestratorAdmissionOutcome =
  | { readonly kind: 'hash_unchunkable' }
  // A runtime read failure OR an unusable pane record (IA-004): fail-closed,
  // never degraded into an empty live-pane set.
  | { readonly kind: 'runtime_unreadable'; readonly detail: string }
  // A live orchestrator already holds a pane; `conflicts` are pre-formatted
  // one-line descriptions (`describeConflict`), ready for the CLI to print.
  | { readonly kind: 'refused_live'; readonly conflicts: readonly string[] }
  | { readonly kind: 'pane_not_materialized'; readonly runId: string; readonly paneId: string; readonly tabId: string }
  | { readonly kind: 'pane_unverified'; readonly runId: string; readonly paneId: string; readonly detail: string }
  | { readonly kind: 'launch_failed'; readonly runId: string; readonly detail: string }
  | {
      readonly kind: 'admitted';
      readonly taskId: string;
      readonly runId: string;
      readonly provider: string;
      readonly model: string;
      readonly thinking: string;
      readonly engineVersion?: string;
      readonly tabId: string;
      readonly paneId: string;
      readonly argv: readonly string[];
    };
