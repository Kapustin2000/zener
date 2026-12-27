/** Pure projections for the multi-orchestrator dashboard. Inputs are recorded rows only;
 * this module never infers liveness from admission records or terminal history. */
import { GLOBAL_CEILING } from '../../../src/orchestration/control/admission/admission-repository.ts';
export { GLOBAL_CEILING };

export interface OrchestratorRunRow {
  readonly runId: string;
  readonly productScope?: readonly string[] | null;
  readonly status: string;
  readonly parentRunId?: string | null;
  readonly taskId?: string | null;
}

export interface PaneCensusRow {
  readonly runId?: string | null;
  readonly taskId?: string | null;
  readonly paneId?: string | null;
  readonly parentRunId?: string | null;
}

export interface RunTree {
  readonly run: OrchestratorRunRow;
  readonly scopeLabel: string;
  readonly leaves: readonly PaneCensusRow[];
}

const LIVE = new Set(['running', 'admitted', 'active']);

/** A root per admitted/running orchestrator; only census-backed running leaves appear. */
export function buildMultiRunTrees(runs: readonly OrchestratorRunRow[], census: readonly PaneCensusRow[]): RunTree[] {
  const roots = runs.filter((run) => LIVE.has(run.status.toLowerCase()));
  const rootIds = new Set(roots.map((run) => run.runId));
  return roots.map((run) => {
    const scope = run.productScope;
    return {
      run,
      scopeLabel: scope == null ? 'legacy *' : scope.length === 0 ? 'UNKNOWN (empty product scope)' : scope.join(', '),
      leaves: census.filter((pane) => pane.runId === run.runId && pane.taskId != null && pane.paneId != null
        && (pane.parentRunId == null || rootIds.has(pane.parentRunId))),
    };
  });
}

export interface OccupancyHeader {
  readonly live: number;
  readonly ceiling: number;
  readonly perScopeCaps: Readonly<Record<string, number>>;
}

/** Occupancy counts unique live census panes, not admitted-but-hidden/ended work. */
export function buildOccupancyHeader(census: readonly PaneCensusRow[], perScopeCaps: Readonly<Record<string, number>>): OccupancyHeader {
  const live = new Set(census.filter((row) => row.paneId != null).map((row) => row.paneId)).size;
  return { live, ceiling: GLOBAL_CEILING, perScopeCaps: { ...perScopeCaps } };
}
