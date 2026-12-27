// src/orchestration/observe/herdr-idle.ts — orchestrator-idle detection from the
// PRIMARY signal: herdr `agent_status` of the orchestrator pane and of EVERY pane
// in its workspace. Store events are only a secondary (can-only-delay) signal.
//
// Owner 293a8165: the Store-event-only detector (idle-redispatch.ts) falsely
// poked "orchestrator idle" while the orchestrator was thinking (no Store
// events), leaves were coding silently, or leaves had been restarted by hand
// without an owner_run_id. herdr knows who is actually working.
import { paneGet, paneList } from '#src/runtime/herdr/herdr-cli.ts';

export type PaneAgentStatus = 'working' | 'idle' | 'done' | 'blocked' | 'unknown';

export interface HerdrPaneSnapshot {
  readonly paneId: string;
  readonly workspaceId: string | null;
  readonly status: PaneAgentStatus;
}

export const DEFAULT_IDLE_MINUTES = 10;

export function normalizeAgentStatus(raw: unknown): PaneAgentStatus {
  return raw === 'working' || raw === 'idle' || raw === 'done' || raw === 'blocked' ? raw : 'unknown';
}

export function toPaneSnapshot(record: Record<string, unknown>): HerdrPaneSnapshot | null {
  const paneId = typeof record.pane_id === 'string' ? record.pane_id : typeof record.id === 'string' ? record.id : null;
  if (paneId === null) return null;
  const workspaceId = typeof record.workspace_id === 'string' && record.workspace_id.length > 0 ? record.workspace_id : (/^([^:]+):/.exec(paneId)?.[1] ?? null);
  return { paneId, workspaceId, status: normalizeAgentStatus(record.agent_status) };
}

export interface HerdrIdleDeps {
  /** Idle window; orchestrator must be idle/done AND no working leaves for this long. Default 10 min. */
  readonly idleAfterMs: number;
  /** All panes herdr currently lists (any agent). */
  readonly listPanes: () => Promise<readonly HerdrPaneSnapshot[]>;
  /** Fresh single-pane read. Rejects (zombie / missing) => status unknown. */
  readonly getPane: (paneId: string) => Promise<HerdrPaneSnapshot>;
  /** In-memory idle clock; created lazily by the tick when omitted. */
  readonly tracker?: IdleTracker;
}

export function createHerdrIdleDeps(idleAfterMs: number = DEFAULT_IDLE_MINUTES * 60_000): HerdrIdleDeps {
  return {
    idleAfterMs,
    tracker: new IdleTracker(),
    listPanes: async () => (await paneList()).map((p) => toPaneSnapshot(p as Record<string, unknown>)).filter((p): p is HerdrPaneSnapshot => p !== null),
    getPane: async (paneId) => {
      const snap = toPaneSnapshot({ pane_id: paneId, ...(await paneGet(paneId)) });
      if (snap === null) throw new Error(`pane get ${paneId}: unusable record`);
      return snap;
    },
  };
}

/** Tracks, per run, since when the orchestrator has been continuously idle with no working leaf. */
export class IdleTracker {
  private readonly since = new Map<string, number>();
  get(runId: string): number | undefined { return this.since.get(runId); }
  start(runId: string, now: number): number { const cur = this.since.get(runId); if (cur !== undefined) return cur; this.since.set(runId, now); return now; }
  reset(runId: string): void { this.since.delete(runId); }
}

export interface HerdrIdleReading {
  readonly orchestratorStatus: PaneAgentStatus;
  readonly workingLeafPaneIds: readonly string[];
  readonly unknownLeafPaneIds: readonly string[];
}

/** Reads the orchestrator pane + all workspace panes. Listed-working panes are re-verified with `pane get`: a failing get is a zombie => unknown, NOT working. */
export async function readHerdrIdleState(deps: HerdrIdleDeps, orchestratorPaneId: string): Promise<HerdrIdleReading | null> {
  let panes: readonly HerdrPaneSnapshot[];
  try { panes = await deps.listPanes(); } catch { return null; }
  const orch = panes.find((p) => p.paneId === orchestratorPaneId);
  if (orch === undefined) return null;
  const workspace = orch.workspaceId;
  const working: string[] = [];
  const unknown: string[] = [];
  const leaves = panes.filter((p) => p.paneId !== orchestratorPaneId && p.workspaceId === workspace);
  await Promise.all(leaves.map(async (leaf) => {
    if (leaf.status === 'unknown') { unknown.push(leaf.paneId); return; }
    if (leaf.status !== 'working') return;
    try {
      const fresh = await deps.getPane(leaf.paneId);
      if (fresh.status === 'working') working.push(leaf.paneId); else if (fresh.status === 'unknown') unknown.push(leaf.paneId);
    } catch { unknown.push(leaf.paneId); }
  }));
  return { orchestratorStatus: orch.status, workingLeafPaneIds: working.sort(), unknownLeafPaneIds: unknown.sort() };
}

export interface HerdrIdleDecision {
  readonly poke: boolean;
  readonly why: string;
  readonly dispatchId: string | null;
  readonly idleMs: number;
}

export interface HerdrIdleInput {
  readonly deps: HerdrIdleDeps;
  readonly tracker: IdleTracker;
  readonly runId: string;
  readonly orchestratorPaneId: string;
  readonly now: number;
  /** Secondary signal: last orchestrator Store event; can only DELAY idleness. */
  readonly lastStoreActivityAt: number | null;
  /** Latest recorded ORCHESTRATOR_SILENT poke time for this run (restart-safe suppression). */
  readonly lastIdlePokeAt: number | null;
  readonly runTerminal: boolean;
}

/** Decides whether to poke. Pure apart from the injected herdr reads; the final re-read of the orchestrator pane happens here, right before returning poke=true. */
export async function decideHerdrIdle(input: HerdrIdleInput): Promise<HerdrIdleDecision> {
  const { deps, tracker, runId, now } = input;
  const no = (why: string, idleMs = 0): HerdrIdleDecision => ({ poke: false, why, dispatchId: null, idleMs });
  if (input.runTerminal) { tracker.reset(runId); return no('run terminal'); }
  const reading = await readHerdrIdleState(deps, input.orchestratorPaneId);
  if (reading === null) return no('orchestrator pane status unknown (list failed or pane absent)');
  if (reading.orchestratorStatus === 'working') { tracker.reset(runId); return no('orchestrator working'); }
  if (reading.workingLeafPaneIds.length > 0) { tracker.reset(runId); return no(`working leaf panes: ${reading.workingLeafPaneIds.join(',')}`); }
  if (reading.orchestratorStatus !== 'idle' && reading.orchestratorStatus !== 'done') return no(`orchestrator status ${reading.orchestratorStatus}`);
  const trackedSince = tracker.start(runId, now);
  const idleSince = Math.max(trackedSince, input.lastStoreActivityAt ?? 0);
  const idleMs = now - idleSince;
  if (idleMs < deps.idleAfterMs) return no('idle window not yet elapsed', idleMs);
  if (input.lastIdlePokeAt !== null && now - input.lastIdlePokeAt < deps.idleAfterMs) return no('already poked within this idle window', idleMs);
  // Re-read the orchestrator pane right before poking: never poke a working pane.
  let fresh: HerdrPaneSnapshot;
  try { fresh = await deps.getPane(input.orchestratorPaneId); } catch { return no('orchestrator pane get failed before poke (unknown)', idleMs); }
  if (fresh.status === 'working') { tracker.reset(runId); return no('orchestrator became working before poke', idleMs); }
  if (fresh.status !== 'idle' && fresh.status !== 'done') return no(`orchestrator status ${fresh.status} before poke`, idleMs);
  return { poke: true, why: 'orchestrator idle, no working panes', dispatchId: `observer-idle:${runId}:${trackedSince}`, idleMs };
}

export function idlePokeText(idleMs: number, runId: string): string {
  return `idle ${Math.floor(idleMs / 60_000)}m, no working panes (run ${runId}) — continue or report blocked`;
}

/** Latest recorded_at of an ORCHESTRATOR_SILENT poke for this run, or null. */
export function lastIdlePokeAt(observationEvents: readonly { recorded_at: string; payload: unknown }[], runId: string): number | null {
  let latest: number | null = null;
  for (const e of observationEvents) {
    const p = e.payload as { reason?: string; finding?: string; run_id?: string } | undefined;
    if (p?.reason !== 'ORCHESTRATOR_SILENT' || p.finding !== 'poke' || (p.run_id !== undefined && p.run_id !== runId)) continue;
    const t = Date.parse(e.recorded_at);
    if (Number.isFinite(t) && (latest === null || t > latest)) latest = t;
  }
  return latest;
}
