// harness/app/contract.ts — DTOs for the Epic 9 application seam.
// DECIDED contract §3 (incl. the B5
// AMENDMENT recorded there by the orchestrator, 2026-09-18).
//
// B1: this file is PLAIN DATA. No Recorder, TaskRecord, StoredEvent,
// SchedulerResult, CreatedTab, or pane-id type from the inner layers may
// appear here. Everything crossing the seam is JSON-serializable data.
// B3: no exit codes here — the CLI maps outcomes to exit codes.
//
// C1 types-split: the whole Epic 9
// contract type surface moved to ./types.ts; the type-only re-export below
// keeps every importer (intra-module files and the out-of-module
// packages/cli/harness.ts import-type qualifier) unchanged — zero runtime
// change. See SHIM INVENTORY in ./types.ts.

export type {
  RunRequest, TaskRequest, ConcurrencyEvidence, OccupancyEvidence,
  LivenessView, FailureEvidence, SchedulerRunView, TaskOutcome,
  RefusalCode, RefusalEvidence, RunOutcome, Clock, EvidenceReaderPort,
  IdGenerator, ProductRegistry, HarnessService, QueryRunsRequest,
  QueryRunsOutcome, RunView, CancelOptions, CancelOutcome,
} from './types.ts';
