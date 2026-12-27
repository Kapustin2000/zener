// the only event kinds the census/reconciliation folds read (pane-census.ts + reconcile.ts).
// Everything else (the bulk of ~170k rows) is dropped at read time instead of held in memory.
export const CENSUS_EVENT_TYPES: ReadonlySet<string> = new Set([
  'pane_lifecycle', 'run_end', 'child_completed', 'child_failed', 'child_killed', 'integrity_condition',
  'child_admitted', 'child_started', 'orchestrator_scope_claimed', 'lineage_link',
]);

// `agents leaf-report *` only ever folds these kinds (src/communication/delivery/leaf-report.ts
// line ~164 + assertLeafAdmission's child_admitted lookup).
export const LEAF_REPORT_EVENT_TYPES: ReadonlySet<string> = new Set(['leaf_report', 'leaf_report_ack', 'child_admitted']);
