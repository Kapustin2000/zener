// Module-local type surface for src/gateway/ (C1 placement rule, types-split
// P1, TASK harness-t-types-split-src-gateway): every exported type/interface
// in src/gateway/*.ts that is imported by ANOTHER file is declared HERE; this
// file carries types only (no runtime declarations — zero runtime change).
//
// SHIM INVENTORY — files that moved types here keep a type-only re-export
// (`export type { X } from './types.ts'`) so importers inside and outside the
// module never change:
//   - contract.ts re-exports RunRequest, TaskRequest, ConcurrencyEvidence,
//     OccupancyEvidence, LivenessView, FailureEvidence, SchedulerRunView,
//     TaskOutcome, RefusalCode, RefusalEvidence, RunOutcome, Clock,
//     EvidenceReaderPort, IdGenerator, ProductRegistry, HarnessService,
//     QueryRunsRequest, QueryRunsOutcome, RunView, CancelOptions,
//     CancelOutcome.
// (contract.ts declares no other exports — the whole Epic 9 seam contract
// surface lives here. Enforced by review, no placement ratchet in this
// module.)
//
// harness/app/contract.ts — DTOs for the Epic 9 application seam.
// DECIDED contract §3 (incl. the B5
// AMENDMENT recorded there by the orchestrator, 2026-09-18).
//
// B1: this file is PLAIN DATA. No Recorder, TaskRecord, StoredEvent,
// SchedulerResult, CreatedTab, or pane-id type from the inner layers may
// appear here. Everything crossing the seam is JSON-serializable data.
// B3: no exit codes here — the CLI maps outcomes to exit codes.
//
// `Product` is the one exception to "no inner-layer type": it is itself
// plain, JSON-serializable data (id/repositoryPath/remote/stateRoot/status/
// policy), needed only for the `ProductRegistry` port signature below.

import type { Product } from './registry/types.ts';
import type { EventReader } from '../store/event-store/types.ts';

// --- requests ---------------------------------------------------------------

export interface RunRequest {
  /** Idempotency key; generated inside the seam when absent. */
  readonly runId?: string;
  /** Explicit parent run identity for truthful lineage; never inferred. */
  readonly parentRunId?: string;
  readonly parentSession: string;
  /** Explicit Product attribution; the seam never defaults or infers this. */
  readonly productId?: string;
  readonly workspace: string;
  /** Filesystem working directory for launches (distinct from `workspace`). */
  readonly cwd?: string;
  readonly tasks: readonly TaskRequest[];
  /** Agent definition file for tasks that do not name their own (`TaskRequest.agentFile`). */
  readonly defaultAgentFile?: string;
  /** RAW operator text; validated inside the seam (never clamped). */
  readonly maxConcurrency?: string;
  readonly mode: 'scheduled' | 'launch_only';
  /**
   * Which CLI surface the request came from. The observable wiring differs
   * historically between `run` (spawn) and `wave` (pane output source,
   * provider-backpressure gate, recorder correlation); the seam preserves
   * today's behaviour per surface until Epic 10 unifies it. Extension to §3,
   * disclosed to the orchestrator.
   */
  readonly surface?: 'spawn' | 'wave';
  /** Launch-only: the launch-liveness observation budget (ms), pre-validated by the CLI. */
  readonly livenessWindowMs?: number;
  /**
   * Event-driven runtime capacity refill. DEFAULT ON since the owner ruled
   * D-S12-004 as Branch A; pass `false` for the explicit compatibility opt-out.
   * Absent means enabled. See `local-harness.ts` (`req.autoRefill !== false`).
   */
  readonly autoRefill?: boolean;
  /** Optional root for per-task append-only protocol files. */
  readonly protocolDir?: string;
}

export interface TaskRequest {
  readonly taskId: string;
  readonly ownerException?: { readonly messageId: string; readonly taskId: string };
  readonly taskCardPath: string;
  /** Required; no defaulting, no inheritance. */
  readonly provider: string;
  /** Required. */
  readonly model: string;
  readonly thinking?: string;
  readonly dependsOn?: readonly string[];
  readonly ownedPaths?: readonly string[];
  readonly verifyCommand?: readonly string[];
  /** Extension (disclosed): preserved graph metadata, defaulted to task_id / 'reversible'. */
  readonly featureId?: string;
  readonly reversibility?: 'reversible' | 'experimental' | 'hard_to_reverse';
  /** Extension (disclosed): launch-only registration provenance (advisory only). */
  readonly hierarchy?: {
    readonly agentId?: string;
    readonly snapshotId?: string;
    readonly snapshotHash?: string;
  };
  /** Extension (disclosed): the resolved route's is_default_leaf flag (launch-only evidence). */
  readonly isDefaultLeaf?: boolean;
  /**
   * composition-v2 Phase 2 spawn-v2 (owner decision A). When set:
   *   - `taskCardPath` carries the TASK CARD (U) file path (composition-v2 Phase 4C: this field
   *     is the task card itself, not a legacy brief — the `briefPath` name it carried before that
   *     checkpoint is gone).
   *   - `systemPromptPath` carries the SYSTEM part (S = harness preamble +
   *     agent definition body) file path.
   * Both files are already written (by the CLI adapter, via
   * `writeSpawnArtifacts`) before this request crosses the seam — the seam
   * itself does no artifact I/O, it only threads the path through to
   * `--append-system-prompt` and switches the first message to `@<taskCardPath>`
   * instead of the legacy `Read <taskCardPath> in full` pointer (buildPinnedArgv,
   * herdr-tab.ts). Undefined (the default) is the legacy pointer-prompt path,
   * byte-identical to before this field existed.
   */
  readonly systemPromptPath?: string;
  /**
   * sha256(S) / sha256(U) hex strings. Recorded additively on ADMISSION as
   * `system_sha256_chunks`/`task_sha256_chunks` (4x16-hex chunks, same
   * chunking as `hierarchy_snapshot_hash_chunks` — a bare >=32-char hex run
   * is redacted as a secret-shaped value by src/store/guard/redaction.ts, so
   * the raw 64-char hash cannot reach the Store directly). Present iff
   * `systemPromptPath` is.
   */
  readonly systemPromptHash?: string;
  readonly taskCardHash?: string;
  /** Resolved agent definition's name, recorded on ADMISSION for evidence (not used for routing). */
  readonly agentName?: string;
  /** This task's own agent definition file (typically an AGENT.md file). */
  readonly agentFile?: string;
  /**
   * Z2 spawn evidence, recorded on ADMISSION as `spawn_evidence` (additive; absent for legacy
   * launches). `module` is the cwd relative to the product repositoryPath, `cwdRealpath` the
   * resolved leaf cwd, `agentSourcePath` the agent definition file, `agentId` its
   * agent identity (frontmatter `agent_id`), `definitionHash` its sha256
   * (recorded as 4x16-hex chunks), `parentRun` the orchestrator run that spawned it.
   */
  readonly spawnEvidence?: SpawnEvidence;
}

export interface SpawnEvidence {
  readonly module?: string;
  readonly cwdRealpath?: string;
  readonly agentSourcePath?: string;
  readonly agentId?: string;
  readonly definitionHash?: string;
  readonly parentRun?: string;
}

// --- plain evidence shapes ----------------------------------------------------

export interface ConcurrencyEvidence {
  readonly requested: number | null;
  readonly effective: number;
  readonly occupied: number;
  readonly free: number;
  readonly source: string;
}

export interface OccupancyEvidence {
  readonly backed: number;
  readonly stale: number;
  readonly unbacked: number;
  readonly liveRuntimePanes: number;
}

/** Plain view of the launch-liveness handshake outcome (US014-T48). */
export type LivenessView =
  | {
      readonly kind: 'protocol';
      readonly message_kind: 'admission' | 'progress' | 'completion';
      readonly task_id: string | null;
      readonly line: string;
      readonly observed_output_bytes: number;
    }
  | { readonly kind: 'unobserved' }
  | {
      readonly kind: 'provider_failure';
      readonly failure: { readonly cause: string; readonly provider_code: string | null; readonly line: string };
      readonly observed_output_bytes: number;
      readonly exit_code: number | null;
      readonly agent_status: string | null;
    }
  | { readonly kind: 'pane_gone'; readonly observed_output_bytes: number }
  | {
      readonly kind: 'unresolved';
      readonly zero_output: boolean;
      readonly observed_output_bytes: number;
      readonly suspected_provider_failure: { readonly cause: string; readonly provider_code: string | null; readonly line: string } | null;
    };

/** Named failure attached to a task outcome or to the run itself. */
export interface FailureEvidence {
  readonly reason:
    | 'launch_failed'
    | 'provider_failure'
    | 'pane_gone'
    | 'liveness_unresolved'
    | 'transition_refused'
    | 'admission_lock_timeout'
    | 'scheduler_failure';
  readonly detail: string;
  readonly cause?: string | null;
  readonly providerCode?: string | null;
  readonly stage?: string;
  readonly exitCode?: number | null;
  readonly agentStatus?: string | null;
  readonly zeroOutput?: boolean;
}

/** Plain view of the scheduler result. `result` is the JSON-safe result blob. */
export interface SchedulerRunView {
  readonly outcome: string;
  readonly completed: readonly string[];
  readonly failed: readonly string[];
  readonly storeWriteFailures: number;
  readonly result: Record<string, unknown>;
}

export interface TaskOutcome {
  readonly taskId: string;
  /** The child-level run id as recorded (e.g. `sched-<task>` or the launch run id). */
  readonly runId: string;
  readonly sessionId: string;
  readonly tabId?: string;
  readonly paneId?: string;
  readonly argv?: readonly string[];
  readonly concurrency?: ConcurrencyEvidence;
  readonly occupancy?: OccupancyEvidence | null;
  readonly liveness?: LivenessView;
  readonly failure?: FailureEvidence;
  readonly scheduler?: SchedulerRunView;
  readonly storeWriteFailures?: number;
}

// --- outcomes -----------------------------------------------------------------

/** Admission/policy refusal codes (route refusal never crosses the seam). */
export type RefusalCode =
  | 'CONSERVATIVE_DEFAULT'
  | 'PROVIDER_CAPACITY'
  | 'PATH_CONFLICT'
  | 'PANE_UNAVAILABLE'
  | 'PRODUCT_REQUIRED'
  | 'POWER_GUARD_ON_BATTERY_LOW';

export interface RefusalEvidence {
  readonly code: string;
  /** Bounded, one-line rationale (evidence-shaped inside the seam). */
  readonly detail: string;
  /** The composed occupancy truth line (requested/effective/occupied/free [+ stale/unbacked | unknown]). */
  readonly evidenceLine: string;
  readonly concurrency: ConcurrencyEvidence;
  readonly occupancy: OccupancyEvidence | null;
  /** True when the refusal was persisted as a `decision_recorded` event. */
  readonly decisionRecorded: boolean;
}

export type RunOutcome =
  | { readonly kind: 'completed'; readonly runId: string; readonly tasks: readonly TaskOutcome[] }
  | {
      readonly kind: 'failed';
      readonly runId: string;
      readonly tasks: readonly TaskOutcome[];
      readonly failure?: FailureEvidence;
    }
  | { readonly kind: 'refused'; readonly reason: RefusalCode; readonly evidence: RefusalEvidence }
  | { readonly kind: 'invalid'; readonly reason: string };

// --- ports (ADR) ---------------

/** Application time source. Composition owns the production implementation. */
export interface Clock {
  now(): Date;
}

/** Read-only event evidence needed by LocalHarness run views and recovery. */
export type EvidenceReaderPort = Pick<EventReader, 'listSessions' | 'readCommitted'>;

/**
 * the second port migrated behind `HarnessService`,
 * after the S25 pilot's `queryRuns`/`evidenceReader`. Separate from `Clock`
 * (`LocalHarnessDeps.now`, already injected pre-ADR) so deterministic tests
 * never infer identity from wall time, per the ADR's own port signatures.
 * `nextEventId` is declared to match the ADR's exact port shape; this lane
 * wires only `nextRunId` (the migrated call site never generates event ids
 * directly — Recorder owns that), so `nextEventId` is present but
 * not yet exercised by any composition. A future lane may wire it without
 * changing this signature.
 */
export interface IdGenerator {
  nextRunId(now: Date): string;
  nextEventId(): string;
}

/**
 * S-SDK-PRODUCT-REGISTRY: a read-facing port over the domain Product registry
 * (`src/gateway/registry/product-registry.ts`) and its Postgres
 * loader (`registry-bootstrap.ts`). Deliberately NOT the state-shaped domain
 * object (`{ products: Record<id, Product> }`) — that shape is what this
 * port exists to avoid exposing as a service API (ADR, see
 *).
 * `getProduct` returns `Product | undefined` (a named absence, not a refusal
 * object) because this port is a plain lookup, not the domain's validating
 * `registerProduct`/`updateProductStatus` mutation surface — those stay on
 * the domain type. Composition owns the production adapter (wraps the
 * already-loaded domain registry) and constructs it nowhere yet; a later
 * lane wires it into `packages/cli/harness.ts`'s `ctx.productRegistry`.
 */
export interface ProductRegistry {
  getProduct(productId: string): Product | undefined;
  listProducts(): readonly Product[];
}

// --- service ------------------------------------------------------------------

export interface HarnessService {
  startRun(req: RunRequest): Promise<RunOutcome>;
  getRun(runId: string): Promise<RunView | { readonly kind: 'absent'; readonly runId: string }>;
  cancelRun(runId: string, opts: CancelOptions): Promise<CancelOutcome>;
  queryRuns(req: QueryRunsRequest): Promise<QueryRunsOutcome>;
}

export interface QueryRunsRequest {
  readonly productId?: string;
  readonly runId?: string;
  readonly pageSize?: number;
  readonly cursor?: string;
}

export interface QueryRunsOutcome {
  readonly kind: 'completed';
  readonly runs: readonly RunView[];
  readonly nextCursor: string | null;
}

/** Plain read model over a recorded run (`getRun`). */
export interface RunView {
  readonly runId: string;
  readonly tasks: readonly {
    readonly taskId: string | null;
    readonly runId: string | null;
    readonly sessionId: string | null;
    readonly lastKind: string;
    readonly lastRecordedAt: string;
  }[];
  readonly eventCount: number;
  readonly firstRecordedAt: string | null;
  readonly lastRecordedAt: string | null;
}

export interface CancelOptions {
  /** Restrict recovery to ONE task id. */
  readonly taskId?: string;
  /** Tab ids the close must refuse (orchestrator/user-owned). */
  readonly protectedTabs?: readonly string[];
}

export type CancelOutcome =
  | {
      readonly kind: 'completed';
      readonly runId: string;
      readonly recovered: readonly string[];
      readonly failedClose: readonly { readonly taskId: string; readonly error: string }[];
    }
  | { readonly kind: 'invalid'; readonly reason: string }
  | {
      readonly kind: 'failed';
      readonly reason: 'task_has_record' | 'no_targets';
      readonly detail: string;
    };
