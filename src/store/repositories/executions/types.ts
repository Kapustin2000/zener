// Shim inventory (C1 types-split, TASK harness-t-types-split-store-repositories-executions):
// this module's shared types file. A type that used to be declared in a sibling file and is
// still imported by a file OUTSIDE this module keeps a re-export shim in the original file, so
// external importers never change:
//   - ExecutionSnapshot — moved from upsert.ts; shim kept in upsert.ts
//     (`export type { ExecutionSnapshot } from './types.ts';`; importer:
//     src/gateway/executions/projector.ts).
// Exported types with no importer in another file (ExecutionSummary / ExecutionsFilter in
// list.ts) stay in their declaring file per the same ruling.

// Schema-less table map for the executions repository. Same rationale as
// src/store/repositories/taskmgr/types.ts and src/store/repositories/agents/types.ts: the
// generated `DB` type's keys are already bare (single "public" datasource schema group — see
// kysely-types.ts), so this just narrows to the one table this domain touches;
// `executionsTrx()` in schema.ts is the one cast site that re-scopes it to a runtime schema via
// `.withSchema()`.
import type { DB } from '#src/store/generated/kysely-types.ts';

export type ExecutionsDB = {
  agent_executions: DB['agent_executions'];
};

// Moved verbatim from upsert.ts by the C1 types-split (see shim inventory above); upsert.ts and
// src/gateway/executions/projector.ts (via the shim) both import it from here.
export type ExecutionSnapshot = {
  runId: string;
  taskId: string | null;
  agentId: string | null;
  modelId: string;
  role: string;
  admission: string | null;
  state: string;
  attempt: number;
  startedAt: string;
  endedAt: string | null;
  outcome: string | null;
  reason: string | null;
  paneId: string | null;
  tabId: string | null;
  completionReason: string | null;
  evidenceSource: string | null;
  unverifiedReason: string | null;
  failureReason: string | null;
  failureCode: string | null;
  failureCause: string | null;
  killReason: string | null;
  killSemantics: string | null;
  sourceEventId: string;
  sourceSessionSeq: number | null;
  recordedAt: string;
};
