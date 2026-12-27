// Types for the event-driven capacity loop, its runtime bridge and
// production service. See capacity-loop.ts, runtime-bridge.ts and
// capacity-service.ts for the logic.
//
// --- C1 types-split shim inventory (task harness-t-types-split-orchestration-control-capacity) ---
// Ruling C1 (docs/state/CURRENT-STATE.md §"Ruled 2026-09-23"): an exported
// type imported by another file moves to the module's types.ts; exported
// types nobody else imports may stay; Error classes stay with the code that
// throws them. Each type that MOVED here keeps an `export type` shim at its
// origin so importers OUTSIDE src/orchestration/control/capacity/ do not
// change:
//   capacity-loop.ts    → PaneClassification, TerminalEvidence, PaneObservation, ReleasedPane, CapacityLoopOptions, CapacityFailureStage, CapacityPassFailure, CapacityRunResult
//   runtime-bridge.ts   → RuntimeBridgeOptions
//   capacity-service.ts → CapacityServiceOptions, CapacityService
//
// refill-wiring.ts and terminal-refill.ts (and their CanonicalRefill*/
// TerminalRefill*/TerminalEvidenceEvent/EvidenceKind types) were removed
// 2026-09-25 (dead code;).

import type { ReadyQueue } from '../admission/ready-queue.ts';
import type { QueuedTask } from '../admission/types.ts';
import type { HerdrExecutor } from '#src/gateway/composition/runtime.ts';
import type { RuntimeGateway } from '#src/runtime/ports/runtime-gateway.ts';
import type { Recorder } from '#src/orchestration/core/recorder.ts';

// --- capacity-loop -------------------------------------------------------------

export type PaneClassification = 'IDLE' | 'COMPLETE' | 'FAILED' | 'STALE';
export interface TerminalEvidence { readonly outcome: 'COMPLETE' | 'FAILED'; readonly reason?: string; readonly provenance?: string; }
export interface PaneObservation {
  readonly paneId: string;
  readonly tabId?: string;
  readonly runId?: string;
  readonly taskId?: string;
  readonly state: string;
  readonly terminal?: TerminalEvidence;
  readonly observedAt?: number;
  readonly lastActivityAt?: number;
}
export interface ReleasedPane {
  readonly paneId: string;
  readonly runId?: string;
  readonly taskId?: string;
  readonly classification: 'COMPLETE' | 'FAILED';
  readonly evidence: TerminalEvidence;
}
export interface CapacityLoopOptions {
  readonly queue: ReadyQueue;
  readonly observe: () => Promise<readonly PaneObservation[]> | readonly PaneObservation[];
  readonly closePane: (pane: PaneObservation) => Promise<void> | void;
  readonly releaseClaim: (pane: PaneObservation, result: ReleasedPane) => Promise<void> | void;
  readonly dispatch: (task: QueuedTask) => Promise<void> | void;
  readonly now?: () => number;
  readonly staleAfterMs?: number;
  readonly totalCap?: number;
  readonly glmCap?: number;
  /**
   * Failure sink for per-stage fault capture (S19-LIFECYCLE-REMEDIATION R1.1/R1.2).
   * The loop stays evidence-free: it only hands the captured failure to this
   * callback. A sink throw or rejection is swallowed — telemetry never aborts a pass.
   * The sink may be async (it records to the Store); the pass awaits it.
   */
  readonly onFailure?: (failure: CapacityPassFailure) => void | Promise<void>;
}

/** The stage of a capacity pass whose fault was captured. */
export type CapacityFailureStage = 'observe' | 'close' | 'release' | 'mark' | 'dispatch';

/**
 * One captured per-stage fault inside a single capacity pass. In-memory,
 * forward-truthful evidence of what THIS pass saw — never a verdict, never a
 * completion, and never backfilled (D-S14-R1). `code` carries a refusal code
 * (e.g. ERR_CLAIM_NOT_OPEN | ERR_CLAIM_PANE_LIVE | PANE_UNAVAILABLE |
 * precondition) verbatim when the failing stage carried one.
 */
export interface CapacityPassFailure {
  readonly stage: CapacityFailureStage;
  readonly paneId?: string;
  readonly taskId?: string;
  readonly runId?: string;
  readonly code?: string;
  readonly message: string;
}
export interface CapacityRunResult {
  readonly classifications: readonly { pane: PaneObservation; classification: PaneClassification }[];
  readonly released: readonly ReleasedPane[];
  readonly dispatched: readonly string[];
  /**
   * Additive fault capture (R1.1): per-stage failures seen by this pass.
   * Empty on every success path — the happy path is byte-identical to the
   * pre-remediation shape apart from this always-present empty list.
   */
  readonly failures: readonly CapacityPassFailure[];
}

// --- runtime-bridge --------------------------------------------------------------

export interface RuntimeBridgeOptions {
  readonly queue: ReadyQueue;
  readonly recorder?: Recorder;
  readonly protectedTabIds?: readonly string[];
  /** Runtime boundary. When omitted, the production Herdr adapter is used. */
  readonly runtime?: RuntimeGateway;
  /** @deprecated Compatibility input; use `runtime` for executor injection. */
  readonly executor?: HerdrExecutor;
  /** @deprecated Compatibility input for callers that need Store metadata. */
  readonly listPanes?: () => Promise<unknown[]>;
  readonly closePane?: (pane: PaneObservation) => Promise<void> | void;
  readonly releaseClaim?: (pane: PaneObservation, result: ReleasedPane) => Promise<void> | void;
  /** The runtime's existing launch/admission action. */
  readonly dispatch: (task: QueuedTask) => Promise<void> | void;
  readonly capacity?: Omit<CapacityLoopOptions, 'queue' | 'observe' | 'closePane' | 'releaseClaim' | 'dispatch'>;
}

// --- capacity-service ------------------------------------------------------------

export interface CapacityServiceOptions extends Omit<RuntimeBridgeOptions, 'queue'> {
  readonly queue: ReadyQueue;
  /** Existing production admission/launch action. Never replaced by a spy. */
  readonly dispatch: (task: QueuedTask) => Promise<void> | void;
  readonly totalCap?: number;
  readonly glmCap?: number;
}

export interface CapacityService {
  /** Run one observation-driven capacity pass. No timer or polling is installed. */
  readonly start: () => Promise<CapacityRunResult>;
  /** Signal a new runtime observation (terminal evidence, pane transition, etc.). */
  readonly wake: () => Promise<CapacityRunResult>;
  readonly process: () => Promise<CapacityRunResult>;
  /** Bind the scheduler's existing launch action after composition. */
  readonly setDispatch: (dispatch: (task: QueuedTask) => Promise<void> | void) => void;
  readonly lastResult: CapacityRunResult;
}
