// src/gateway/composition/types.ts — the module's type surface (C1 placement
// rule, types-split P1, TASK harness-t-types-split-gateway-composition): every
// exported type/interface in src/gateway/composition/** that is imported by
// ANOTHER file is declared HERE; this file carries types only (no runtime
// declarations — zero runtime change).
//
// SHIM INVENTORY — files that moved types here keep a type-only re-export
// (`export type { X } from './types.ts'`) so importers inside and outside the
// module never change:
//   - runtime.ts re-exports PaneInfo, PaneReadOptions.
// (local-harness.ts, production.ts,
// run-ledger.ts and workspace-preflight.ts declare no cross-file-imported
// type and carry no shim; classes/functions/values stay in their logic
// files. runtime.ts also remains the intentional pass-through seam for types
// owned OUTSIDE this module — HerdrExecutor, IntercomMessage, IntercomSource
// — per its own header comment; those are re-exports, not placements.
// Enforced by types-placement.test.ts.)
//
// Types for the composition seam: the local-harness application seam. See
// local-harness.ts for the logic. (runtime.ts keeps the
// external-type re-export seam itself — HerdrExecutor, IntercomMessage,
// IntercomSource — while its own legacy interface declarations PaneInfo and
// PaneReadOptions moved HERE behind shims, types-split P1 part 2/2.)
//
// local-harness-client.ts and supervisor-session.ts (and their
// LocalHarnessClient*/Session*/SESSION_* types) were removed 2026-09-25
// (dead code;).

import type { Clock, EvidenceReaderPort, IdGenerator, OccupancyEvidence } from '../contract.ts';
import type { StoredEvent } from '#src/store/guard/types.ts';
import type { HerdrExecutor } from '#src/runtime/herdr/herdr-gateway.ts';
import type { AgentReadOptions, RuntimeGateway } from '#src/runtime/ports/runtime-gateway.ts';
import type { IntercomSource } from '#src/orchestration/schedule/ports.ts';
import type { Env } from '#src/store/adapters/postgres-connection.ts';

// --- runtime.ts: legacy CLI injection seam shapes (moved from runtime.ts,
// --- types-split P1 part 2/2; re-exported back through the runtime.ts shim) --

export interface PaneInfo { id?: string; pane_id?: string; [key: string]: unknown }
export interface PaneReadOptions { lines?: number; source?: string; timeoutMs?: number }

// --- local-harness.ts (row 16, part 2/2) ------------------------------------------

export interface RuntimeAdapter {
  /** Injectable Herdr executor (tests); defaults to the real adapter. */
  readonly executor?: HerdrExecutor;
  /** Injectable live pane list; defaults to the real `herdr pane list`. */
  readonly listPanes?: () => Promise<LegacyPaneInfo[]>;
  /** Injectable pane output reader; defaults to real reads ONLY on the bare CLI path. */
  readonly readPane?: (paneId: string, opts?: AgentReadOptions) => Promise<string>;
}

/** Legacy raw-shaped input retained at the composition boundary for embedders. */
export interface LegacyPaneInfo { readonly id?: string; readonly [field: string]: unknown }

export interface LocalHarnessDeps {
  /**
   * Connection env for the cross-process admission lock (`pg_advisory_lock`
   * on a fixed key, src/orchestration/schedule/admission/lock.ts) — the ONE
   * remaining real use of a process-wide identity here after store-root
   * removal; everything else reads/writes through
   * the composed Postgres store (schema-scoped, no root needed).
   */
  readonly dbEnv?: Env;
  /** Filesystem working directory for launches (distinct from RunRequest.workspace). */
  readonly cwd: string;
  readonly runtime?: RuntimeAdapter;
  /**
   * Runtime port explicitly supplied by an embedder for BOTH launches and
   * reads. When set, `resolvedReadPane()` uses it directly (`readPane`
   * still wins when both are given) — meaning it also opts a caller into
   * real pane reads even without a `runtime.readPane` override.
   */
  readonly runtimeGateway?: RuntimeGateway;
  /**
   * TASK 1.1 (sdk-ports): the LAUNCH-ONLY fallback gateway, filled by the
   * composition root (`createProductionLocalHarness`) from `runtime` when
   * no explicit `runtimeGateway` was given. Deliberately a SEPARATE field
   * from `runtimeGateway` — using it for reads too would silently turn on
   * pane reading for every legacy `runtime.executor`-only caller, which
   * previously read as "no pane reader available" (see
   * `resolvedReadPane`'s "materialisation without a pane reader" contract).
   * No default is constructed inside this module for either field.
   */
  readonly defaultRuntimeGateway?: RuntimeGateway;
  /** Injectable transport, as today. */
  readonly intercom?: IntercomSource;
  /** Wave path only: pane output source factory wired when no intercom transport exists. */
  readonly paneOutputSource?: (paneId: string) => IntercomSource;
  /** Application clock port; CLI composition supplies the command clock. */
  readonly clock?: Clock;
  /** @deprecated Use `clock`; retained for older embedders during this additive migration. */
  readonly now?: () => Date;
  /** Read-only evidence source; composition defaults to the committed JSONL reader. */
  /** @deprecated Use `evidenceReaderPort`; retained for queryRuns embedders during migration. */
  readonly evidenceReader?: () => readonly StoredEvent[];
  /** Narrow, read-only application port for committed event evidence. */
  readonly evidenceReaderPort?: EvidenceReaderPort;
  /**
   * injectable `IdGenerator` port (ADR); composition
   * defaults to `defaultIdGenerator` (byte-identical `makeRunId` behaviour).
   * No silent fallback inside the service — the resolution happens once, in
   * the `idGenerator` accessor below, exactly like `now`.
   */
  readonly idGenerator?: IdGenerator;
  /** Store-write-failure and operational report sink (rendering stays in the CLI). */
  readonly stderr?: (s: string) => void;
  /**
   * item A2 (composition-v2 Phase 2, scheduled path): injectable leaf-agent
   * resolver for the scheduled surface (mirrors launch-only's spawn-v2
   * composition, done by the CLI before it calls startRun). Defaults to the
   * real file reader `readAgentFile` (test/embedder seam).
   */
  readonly resolveLeafAgent?: (agentFile: string) => Promise<import('../spawn/types.ts').AgentDefinition>;
  /**
   * (execution <-> taskmgr truth link): injectable taskmgr terminal-outcome sync
   * (test/embedder seam). Defaults to the real DB-backed `syncTaskmgrExecutionTruth`.
   */
  readonly taskmgrTruthLink?: (
    input: import('../taskmgr/execution-truth-link.ts').TaskmgrTruthLinkInput,
  ) => Promise<import('../taskmgr/execution-truth-link.ts').TaskmgrTruthLinkResult>;
}

// --- maintenance: recorded occupancy-claim release (US014-T46, D-MVP-008) ----

export type ReleaseOutcome =
  | {
      readonly kind: 'completed';
      readonly released: string;
      readonly classification: 'STALE' | 'UNBACKED';
      readonly occupancy: OccupancyEvidence;
    }
  | {
      readonly kind: 'refused';
      readonly code: 'PANE_UNAVAILABLE' | 'ERR_CLAIM_NOT_OPEN' | 'ERR_CLAIM_PANE_LIVE';
      /** The operator-facing message WITHOUT the command prefix (CLI renders). */
      readonly message: string;
    };
