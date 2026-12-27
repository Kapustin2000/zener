// src/gateway/executions/types.ts — the module's type surface (C1 placement rule,
//, TASK harness-t-types-split-src-gateway-executions):
// every exported type/interface in src/gateway/executions/** that is imported by
// ANOTHER file is declared HERE; this file carries types only (no runtime
// declarations — zero runtime change).
//
// SHIM INVENTORY — files that moved types here keep a type-only re-export
// (`export type { X } from './types.ts'`) so importers inside and outside the
// module never change:
//   - projector.ts re-exports ExecutionsProjectorFailure
//     (kept for importers of the projector module).
//
// ExecutionsProjectorResult stays in projector.ts: it has no cross-file
// importer, so ruling C1 lets it stay with the code that builds it.

export type ExecutionsProjectorFailure = {
  eventId: string;
  runId: string;
  eventType: string;
  /** Postgres SQLSTATE, when the failure came from a DB constraint (e.g. '23514' check_violation, '23503' foreign_key_violation, '23502' not_null_violation). */
  code: string | null;
  /** The violated constraint's name, when Postgres reported one. */
  constraint: string | null;
  message: string;
};
