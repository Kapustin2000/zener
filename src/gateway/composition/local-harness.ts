// harness/app/local-harness.ts — the Epic 9 application seam (local wiring).
// DECIDED contract §3 (incl. the B5
// AMENDMENT). This module OWNS Recorder lifecycle, the admission path (via
// harness/app/admission.ts), the runtime adapter, and the `runScheduler`
// invocation. CLI commands become thin adapters: parse flags → build
// RunRequest → call the seam → render → map the outcome to an exit code
// (exit codes NEVER enter this module, B3).
//
// B4: `runScheduler` is called UNCHANGED. B6: classes only where identity /
// lifecycle / resource ownership justify them — the service and the
// Recorder-owning ledger. Planner, graph, cap parsing, and admission policy
// stay functions (the policy lives in harness/app/admission.ts).

import { randomUUID } from 'node:crypto';
import type { StoredEvent } from '#src/store/guard/types.ts';
import {
  makeTabLabel, buildPinnedArgv,
} from '#src/runtime/herdr/herdr-tab.ts';
import type { HerdrExecutor } from '#src/runtime/herdr/herdr-gateway.ts';
import type { AgentReadOptions, RuntimeGateway } from '#src/runtime/ports/runtime-gateway.ts';
// S-SDK-RUNTIME-GATEWAY: the
// launch site (createTab+runPinned, ~L719/753) calls the port's
// prepareAgent/startAgent, kept as TWO SEPARATE calls — this module records
// tab_created/pane_assigned between them and classifies a later launch
// failure's stage by whether an allocation was ever made (the exact case
// the two-phase port shape exists for). closeRecordedTab call sites gain a
// `runtime` option alongside their existing legacy `executor`. The
// recovery-path close (cancelRun, ~L1241) goes through
// `RuntimeGateway.stopAgent(target.pane_id)` too — `recoveryTargets` only
// ever admits a target with a non-empty `pane_id`, so no raw herdr-tab
// `closeTab` import remains in this file at all.
// TASK 1.1 (sdk-ports): this module no longer imports ANY concrete runtime
// implementation. `runtimeGateway` is a required construction-time port;
// the default `HerdrRuntimeGateway` now lives ONLY in composition/
// production.ts (`createProductionLocalHarness` / `buildRuntimeGateway`),
// which every production caller (cli/, tests that exercised the real
// translation layer) goes through instead of `createLocalHarness` directly.
// Design B1 stage 3: the launch-only path (admission / materialisation /
// reporting) is extracted here; the facade retains delegation.
import { runLaunchOnly } from '../application/launch/launch-only.ts';
import { parseMaxConcurrency, resolveEffectiveCap } from '#src/orchestration/schedule/admission/cap.ts';
// Design B1 stage 2: the scheduled wave path (scheduled() body, taskToNode,
// scheduler view shaping) is extracted here; the facade retains delegation.
import { runScheduledWave } from '../application/schedule/run-wave.ts';
import type {
  RunRequest, TaskRequest, RunOutcome, TaskOutcome, FailureEvidence,
  RefusalCode, RefusalEvidence, LivenessView, SchedulerRunView,
  HarnessService, RunView, CancelOptions, CancelOutcome, OccupancyEvidence,
  QueryRunsRequest, QueryRunsOutcome, Clock, IdGenerator,
} from '../contract.ts';
// Design B1 stage 4: the runs read model + run+pane recovery (getRun,
// queryRuns/runViewFromEvents, cancelRun) and the recorded occupancy-claim
// release are extracted here; the facade retains delegation / re-export.
import {
  cancelRun as runsCancelRun, getRun as runsGetRun,
  queryRuns as runsQueryRuns, readEvidenceEventsOf,
  type RunsContext,
} from '../application/supervision/runs.ts';
import { releaseOccupancyClaim } from '../application/recovery/occupancy.ts';
export { releaseOccupancyClaim };

import type { RuntimeAdapter, LegacyPaneInfo, LocalHarnessDeps, ReleaseOutcome } from './types.ts';
import { RunLedger } from './run-ledger.ts';

export { buildPinnedArgv, parseMaxConcurrency, resolveEffectiveCap, makeTabLabel };
export type { OccupancyEvidence } from '../contract.ts';

// --- construction-time resources (deps own them; commands never carry them) --

/** Run id format shared with the historical CLI (`R<timestamp><rand>`). */
export function makeRunId(d: Date): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `R${d.toISOString().replace(/[-:.]/g, '')}${rand}`;
}

// Retained facade export (stage 1): the read seam still re-exports
// readStoreEvents for its existing importers.
export { readStoreEvents } from '#src/store/evidence-read.ts';

// the production `IdGenerator` adapter.
// `nextRunId`
// preserves the EXACT pre-ADR format/behaviour (`makeRunId`, unchanged); this
// is the additive default composition wires when no fake is injected.
// `nextEventId` is a real, collision-resistant generator (not yet called by
// any composed path — see the contract's port doc comment).
export const defaultIdGenerator: IdGenerator = {
  nextRunId: (now: Date): string => makeRunId(now),
  nextEventId: (): string => randomUUID(),
};

// B6 (as amended by design B1 stage 5): the service — identity + lifecycle
// owner for every run it starts — is now a closure-built factory (no class
// remains in this file); every member below was a `private` method and is a
// local binding of the same body, so behavior is unchanged.
export function createLocalHarness(deps: LocalHarnessDeps): HarnessService {

  const clock = (): Clock => {
    // `now` is a compatibility bridge for existing embedders; all service
    // behavior reads the typed Clock port from this point onward.
    return deps.clock ?? { now: deps.now ?? (() => new Date()) };
  };

  const now = (): (() => Date) => clock().now;

  // second port migration (after the S25 `queryRuns`
  // pilot). Both `startRun` surfaces (`scheduled`, `launchOnly`) now generate
  // their run id through this accessor instead of calling `makeRunId`
  // directly, so a real caller of `startRun` — `cli/commands/run.ts` and
  // `cli/commands/wave.ts`, both unchanged by this lane — runs behind the
  // `IdGenerator` port exactly as `queryRuns` already runs behind the
  // evidence-reader port.
  const idGenerator = (): IdGenerator => deps.idGenerator ?? defaultIdGenerator;

  const report = (operation: string, error: unknown): void => {
    deps.stderr?.(`store write failure during ${operation}: ${error instanceof Error ? error.message : String(error)}`);
  };

  /** Everything the extracted runs/recovery members used to reach through `this`. */
  const runsContext = (): RunsContext => ({
    now: now(),
    readEvidenceEvents: () => readEvidenceEventsOf(deps),
    launchGateway: () => launchGateway(),
    deps,
  });

  /**
   * Resolve the live pane reader alongside the executor used for launches.
   * Older embedders and command tests inject one HerdrExecutor for the whole
   * runtime boundary; keep that adapter behavior coherent when they have not
   * separately supplied the newer listPanes seam. The response is validated
   * just like herdr-cli.paneList, so a bad or unreadable runtime still fails
   * admission closed.
   */
  const resolvedListPanes = (): (() => Promise<LegacyPaneInfo[]>) => {
    const explicit = deps.runtime?.listPanes;
    if (explicit !== undefined) return explicit;
    return async () => (await launchGateway().listAgents()).map((agent) => ({
      id: agent.agentId,
      pane_id: agent.agentId,
      tab_id: agent.runtimeRef,
      agent_status: agent.status,
      task_id: agent.taskId,
      run_id: agent.runId,
      terminal: agent.terminal,
      observed_at: agent.observedAt,
      last_activity_at: agent.lastActivityAt,
      command: agent.command,
      cwd: agent.cwd,
      workspace_id: agent.workspaceId,
      agent: agent.runtimeName,
    }));
  }

  /**
   * One gateway for this application operation. Required — no implicit
   * default lives here (TASK 1.1); production callers go through
   * `createProductionLocalHarness` (composition/production.ts), which
   * fills this from `deps.runtime` before construction.
   */
  const launchGateway = (): RuntimeGateway => {
    const gateway = deps.runtimeGateway ?? deps.defaultRuntimeGateway;
    if (gateway === undefined) {
      throw new Error(
        'LocalHarness: runtimeGateway is required (no implicit default) — ' +
        'use createProductionLocalHarness from composition/production.ts',
      );
    }
    return gateway;
  }

  // The bare CLI (no injected executor) reads the real pane; an embedder that
  // injects an executor must inject readPane too — otherwise the launch
  // records an UNCONFIRMED started, never a guess (US014-T48). TASK 1.1:
  // this decision tree is UNCHANGED from before the `HerdrRuntimeGateway`
  // import was removed — it still distinguishes an explicitly injected
  // `runtimeGateway` (opts into real reads) from the launch-only
  // `defaultRuntimeGateway` the composition root fills from a bare
  // `runtime.executor` (does NOT opt into reads on its own; that stays
  // "no pane reader" unless `runtime.readPane` is also given).
  const resolvedReadPane = (): ((paneId: string, opts?: AgentReadOptions) => Promise<string>) | undefined => {
    if (deps.runtimeGateway !== undefined) {
      return (paneId, opts) => deps.runtimeGateway!.readAgentOutput(paneId, opts);
    }
    if (deps.runtime?.readPane !== undefined) return deps.runtime.readPane;
    if (deps.runtime?.executor === undefined) {
      return (paneId, opts) => launchGateway().readAgentOutput(paneId, opts);
    }
    return undefined;
  };

  const startRun = async (req: RunRequest): Promise<RunOutcome> => {
    if (req.tasks.length === 0) return { kind: 'invalid', reason: 'no tasks requested' };
    for (const t of req.tasks) {
      if (!t.taskId) return { kind: 'invalid', reason: 'task_id is required' };
      if (!t.provider || !t.model) {
        return { kind: 'invalid', reason: `task ${t.taskId}: provider and model are required` };
      }
    }
    if (req.mode === 'launch_only') {
      if (req.tasks.length !== 1) {
        return { kind: 'invalid', reason: 'launch_only accepts exactly one task' };
      }
      return launchOnly(req, req.tasks[0]!);
    }
    return scheduled(req);
  };

  // --- scheduler path (B4: runScheduler called UNCHANGED) --------------------
  // Design B1 stage 2: the scheduled wave body and taskToNode live in
  // application/schedule/run-wave.ts; this member is the retained facade
  // delegation (no behavior change).

  const scheduled = (req: RunRequest): Promise<RunOutcome> =>
    runScheduledWave({
      now: now(),
      nextRunId: (now) => idGenerator().nextRunId(now),
      deps,
      report: (operation, error) => report(operation, error),
      launchGateway: () => launchGateway(),
    }, req);

  // --- launch-only path (the spawn-like surface) -----------------------------
  // Design B1 stage 3: the body (admission gate, materialisation, liveness
  // reporting) lives in application/launch/launch-only.ts; this member is the
  // retained facade delegation (no behavior change).

  const launchOnly = (req: RunRequest, task: TaskRequest): Promise<RunOutcome> =>
    runLaunchOnly({
      deps,
      now: now(),
      nextRunId: (now) => idGenerator().nextRunId(now),
      report: (operation, error) => report(operation, error),
      launchGateway: () => launchGateway(),
      listPanes: () => resolvedListPanes(),
      readPane: () => resolvedReadPane(),
    }, req, task);

  // --- getRun / queryRuns / cancelRun (design B1 stage 4) ---------------------
  // The runs read model (getRun, queryRuns with its runViewFromEvents view
  // shaping) and run+pane recovery (cancelRun) live in
  // application/supervision/runs.ts; these members are the retained facade
  // delegations (no behavior change).

  const getRun = (runId: string): Promise<RunView | { kind: 'absent'; runId: string }> =>
    runsGetRun(runsContext(), runId);

  const queryRuns = (req: QueryRunsRequest): Promise<QueryRunsOutcome> =>
    runsQueryRuns(runsContext(), req);

  const cancelRun = (runId: string, opts: CancelOptions): Promise<CancelOutcome> =>
    runsCancelRun(runsContext(), runId, opts);

  // no store-root directory exists any more to
  // mkdir — isolation is the composed Postgres schema. The one remaining
  // real fs writer this seam reaches is the admission lock's own Postgres
  // connection (src/orchestration/schedule/admission/lock.ts), which needs
  // no directory either.
  return {
    startRun,
    getRun,
    queryRuns,
    cancelRun,
  };
}
