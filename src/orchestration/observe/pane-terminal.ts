// src/orchestration/observe/pane-terminal.ts — Observer pane_terminal backstop.
//
// Owner rule: nothing lingers; the dashboard shows only running work. A leaf
// whose taskmgr task has reached a terminal status while its admitted pane is
// STILL LIVE is a lingering pane. The Observer's only job here is to tell the
// owning orchestrator exactly once; it NEVER closes, stops or reclaims a pane.
//
// Why a port: runObserverTick only reads Store events. Live-pane census needs
// the runtime gateway and task status lives in the separate taskmgr Postgres
// read model, so no single module could decide this. `PaneTerminalSource` is
// the composition seam: packages/cli/commands/observer/start.ts builds the real
// one (census x taskmgr), tests inject a fake; this module stays pure except
// for the injected `notify`/`record` effects.
//
// Dedup is Store-derived and restart-safe (same pattern as leaf-report-wake):
// one `observation_recorded` marker (finding=observation, reason=
// CENSUS_MISMATCH — live pane vs taskmgr state disagree) keyed by
// `pane_terminal:<run>:<pane>:<state>` in message_ids. The marker is written
// only after a successful delivery, so a failed poke is retried next tick.
import type { StoredEvent } from '#src/store/guard/types.ts';
import { resolveOrchestratorTarget } from './target-resolution.ts';
import { sendPoke, type PokeChannelDeps } from './poke-channel.ts';
import { recordObservation, type ObservationRecordedPayload } from './observation-event.ts';
import type { ObserverConfig, ObserverPokeChannel } from './types.ts';
export type { PaneTerminalNotice, PaneTerminalPane, PaneTerminalSource, PaneTerminalDeps } from './types.ts';
import type { PaneTerminalNotice, PaneTerminalPane, PaneTerminalSource, PaneTerminalDeps } from './types.ts';

/** taskmgr task statuses after which no work remains (transition-task.ts EDGES: completed terminal; failed/abandoned are terminal-for-the-pane). */
export const PANE_TERMINAL_TASK_STATUSES: readonly string[] = ['completed', 'failed', 'abandoned', 'cancelled'];

/** One LIVE, ADMITTED pane joined with its taskmgr task status. */

export const paneTerminalKey = (runId: string, paneId: string, state: string): string => `pane_terminal:${runId}:${paneId}:${state}`;

export function isPaneTerminalMarker(e: { event_type: string; payload: unknown }, key: string): boolean {
  if (e.event_type !== 'observation_recorded') return false;
  const p = e.payload as { finding?: string; reason?: string; message_ids?: unknown } | undefined;
  return p?.finding === 'observation' && p.reason === 'CENSUS_MISMATCH' && Array.isArray(p.message_ids) && (p.message_ids as unknown[]).includes(key);
}

/**
 * Pure decision: which live panes need a notice. Ignores unadmitted panes
 * (no run/task), non-terminal/unknown task state, and any (run,pane,state)
 * already marked in `events`.
 */
export function decidePaneTerminalNotices(panes: readonly PaneTerminalPane[], events: readonly { event_type: string; payload: unknown }[]): PaneTerminalNotice[] {
  const seen = new Set<string>();
  const out: PaneTerminalNotice[] = [];
  for (const pane of panes) {
    if (pane.runId === null || pane.runId.length === 0 || pane.taskId === null || pane.taskId.length === 0) continue; // unadmitted
    if (pane.taskStatus === null || !PANE_TERMINAL_TASK_STATUSES.includes(pane.taskStatus)) continue;
    const key = paneTerminalKey(pane.runId, pane.paneId, pane.taskStatus);
    if (seen.has(key) || events.some((e) => isPaneTerminalMarker(e, key))) continue;
    seen.add(key);
    out.push({
      key, paneId: pane.paneId, runId: pane.runId, taskId: pane.taskId, ownerRunId: pane.ownerRunId, state: pane.taskStatus,
      text: `pane-terminal: task ${pane.taskId} is ${pane.taskStatus} but pane ${pane.paneId} (run ${pane.runId}) is still live. Observer does not close panes — reclaim it if nothing is left to read.`,
    });
  }
  return out;
}

export interface PaneTerminalResult { notifiedCount: number; failedCount: number; unroutableCount: number }

export async function processPaneTerminal(
  events: readonly StoredEvent[],
  deps: PaneTerminalDeps,
  now?: () => Date,
): Promise<PaneTerminalResult> {
  const result: PaneTerminalResult = { notifiedCount: 0, failedCount: 0, unroutableCount: 0 };
  if (deps.notify === undefined) throw new Error('processPaneTerminal: notify is required (loop.ts supplies the default)');
  let panes: readonly PaneTerminalPane[];
  try { panes = await deps.source.readPanes(); }
  catch { result.failedCount++; return result; } // source outage must not wedge the tick; retried next tick
  for (const notice of decidePaneTerminalNotices(panes, events)) {
    const ownerRunId = notice.ownerRunId ?? deps.fallbackOwnerRunId ?? null;
    if (ownerRunId === null) { result.unroutableCount++; continue; } // no owner to tell; nothing recorded, re-evaluated next tick
    try {
      const outcome = await deps.notify({ ...notice, ownerRunId });
      if (!outcome.sent) { result.failedCount++; continue; }
      await recordObservation({
        finding: 'observation', reason: 'CENSUS_MISMATCH', run_id: ownerRunId,
        message_ids: [notice.key], attempt: 0, channel: outcome.channel,
        evidence_refs: [notice.paneId], detail: `pane_terminal: task=${notice.taskId} state=${notice.state} pane=${notice.paneId} leaf_run=${notice.runId}`,
      } satisfies ObservationRecordedPayload, now);
      result.notifiedCount++;
    } catch { result.failedCount++; }
  }
  return result;
}

/** Real delivery: existing poke channel (pi-intercom primary, herdr agentPrompt fallback) addressed to the owning orchestrator run resolved from Store admission evidence. */
export function createPaneTerminalNotify(config: ObserverConfig, poke: PokeChannelDeps = {}): NonNullable<PaneTerminalDeps['notify']> {
  return async (notice) => {
    const resolved = await resolveOrchestratorTarget(notice.ownerRunId);
    const target = { ...config.target, runId: notice.ownerRunId, ...(resolved.paneId !== null ? { paneId: resolved.paneId } : {}) };
    const outcome = await sendPoke(poke, { target, fakePokeSink: config.fakePokeSink }, notice.text);
    return { sent: outcome.sent, channel: outcome.channel, error: outcome.error };
  };
}

// --- Real source composition (census x taskmgr), IO injected ------------------

export interface PaneTerminalSourceIo {
  /** Live + admitted panes (census `admitted_live` findings) with leaf run/task ids. */
  livePanes: () => Promise<readonly { pane_id: string; run_id: string | null; task_id: string | null }[]>;
  /** taskmgr read model: status by task id, null when the row is absent. */
  taskStatus: (taskId: string) => Promise<string | null>;
  /** Leaf run -> owning orchestrator run (lineage_link). */
  ownerRunOf: (runId: string) => Promise<string | null> | string | null;
}

export function createPaneTerminalSource(io: PaneTerminalSourceIo): PaneTerminalSource {
  return {
    async readPanes() {
      const panes = await io.livePanes();
      const out: PaneTerminalPane[] = [];
      for (const p of panes) {
        const admitted = p.run_id !== null && p.task_id !== null;
        out.push({
          paneId: p.pane_id, runId: p.run_id, taskId: p.task_id,
          ownerRunId: admitted ? await io.ownerRunOf(p.run_id!) : null,
          taskStatus: admitted ? await io.taskStatus(p.task_id!) : null,
        });
      }
      return out;
    },
  };
}
