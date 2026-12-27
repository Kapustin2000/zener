// src/orchestration/schedule/admission/census.ts — the occupancy census
// (US014-T46). Split out of loop.ts (scheduler/ reorg C1): rebuilds occupied
// launch slots from Store bytes alone and reconciles them against the live
// runtime pane set. No cycle back to loop.ts.

import type { StoredEvent } from '#src/store/guard/types.ts';
import type { RuntimeGateway } from '#src/runtime/ports/runtime-gateway.ts';
// C1 types-split: OccupiedSlot/OccupancyCensus moved to ../types.ts (shim
// below; inventory there).
import type { OccupiedSlot, OccupancyCensus } from '../types.ts';
export type { OccupiedSlot, OccupancyCensus } from '../types.ts';

// (OccupiedSlot moved to ../types.ts — C1 types-split, shim above.)

/**
 * Owned-paths derivation for a slot (ruling 1A): a new-shape record/payload
 * carries `owned_paths: string[]` directly; a historical (pre-cutover) event
 * carries only `brief_path` (singular), read here as a one-element owned-path
 * list. `record.owned_paths` wins over `payload.owned_paths` wins over the
 * legacy singular. Never both merged — one source per event.
 */
export function ownedPathsFrom(record: Record<string, unknown> | null, payload: Record<string, unknown>): string[] {
  const fromArray = (v: unknown): string[] | null =>
    Array.isArray(v) && v.every((p) => typeof p === 'string') ? v as string[] : null;
  const recordOwned = record !== null ? fromArray(record['owned_paths']) : null;
  if (recordOwned !== null) return recordOwned;
  const payloadOwned = fromArray(payload['owned_paths']);
  if (payloadOwned !== null) return payloadOwned;
  const legacyRecord = record !== null && typeof record['brief_path'] === 'string' && record['brief_path'].length > 0
    ? [record['brief_path'] as string] : null;
  if (legacyRecord !== null) return legacyRecord;
  const legacyPayload = typeof payload['brief_path'] === 'string' && (payload['brief_path'] as string).length > 0
    ? [payload['brief_path'] as string] : null;
  return legacyPayload ?? [];
}

// (OccupancyCensus moved to ../types.ts — C1 types-split, shim above.)

export function plainRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/**
 * Census of OCCUPIED launch slots, rebuilt from Store bytes alone — the same
 * bytes every separately spawned process reads, so both launch paths count
 * the same slots. A slot OPENS at the first child_admitted/child_started (or
 * pane claim) and FREES at child_completed/child_failed/child_killed, a
 * pane_reclaimed, or when its pane event stream proves release. Failed
 * launches that never created anything open nothing. The orchestrator's own
 * supervising pane (role 'orchestrator') is NOT a leaf slot.
 */
export function occupiedLaunchSlots(
  events: readonly StoredEvent[],
  opts?: { excludeTaskIds?: readonly string[]; livePaneIds?: ReadonlySet<string> },
): OccupancyCensus {
  interface Slot extends OccupiedSlot { open: boolean; key: string }
  const slots = new Map<string, Slot>();
  const byRun = new Map<string, string>();
  const byTask = new Map<string, string>();
  const byTab = new Map<string, string>();
  const byPane = new Map<string, string>();

  const openSlot = (keys: Array<string | null | undefined>): Slot => {
    // Alias resolution: a task, its run, its tab, and its pane are ONE slot.
    // Any identifier that already maps to a slot must reuse that slot —
    // otherwise the pane claim and the child admission would be counted as
    // two slots and, worse, re-aliasing the maps on merge would orphan the
    // pane claim so a pane_reclaimed could never free it (the exact bug this
    // census shipped with, caught by the T42 cross-path tests).
    for (const k of keys) {
      if (k === null || k === undefined) continue;
      const via = byTask.get(k) ?? byRun.get(k) ?? byTab.get(k) ?? byPane.get(k);
      if (via !== undefined) return slots.get(via)!;
    }
    const fallback = keys.find((k) => k !== null && k !== undefined) ?? 'unknown';
    let slot = slots.get(fallback);
    if (slot === undefined) {
      slot = {
        key: fallback,
        task_id: null, run_id: null, tab_id: null, pane_id: null,
        role: null, owned_paths: [], evidence_event_ids: [], open: true,
      };
      slots.set(fallback, slot);
    }
    return slot;
  };
  const closeKey = (key: string | undefined): void => {
    if (key === undefined) return;
    const slot = slots.get(key);
    if (slot) slot.open = false;
  };

  for (const event of events) {
    const payload = plainRecord(event.payload) ?? {};
    const correlation = plainRecord(event.correlation);
    const taskId = typeof event.task_id === 'string'
      ? event.task_id
      : typeof correlation?.['task_id'] === 'string' ? correlation['task_id'] as string : null;
    const runId = typeof event.run_id === 'string'
      ? event.run_id
      : typeof correlation?.['run_id'] === 'string' ? correlation['run_id'] as string : null;

    if (event.event_type === 'child_admitted' || event.event_type === 'child_started') {
      if (taskId === null && runId === null) continue;
      const slot = openSlot([runId, taskId]);
      // A fresh admission re-opens the task's slot (a retry after a terminal
      // attempt is a NEW occupancy; the terminal freed the old one).
      slot.open = true;
      if (taskId !== null) {
        slot.task_id = taskId;
        byTask.set(taskId, slot.key);
      }
      if (runId !== null) {
        slot.run_id = runId;
        byRun.set(runId, slot.key);
      }
      // The record snapshot carries the pane binding (and ownership input).
      const record = plainRecord(payload['record']);
      if (record !== null) {
        if (typeof record['tab_id'] === 'string') {
          slot.tab_id = record['tab_id'] as string;
          byTab.set(slot.tab_id, slot.key);
        }
        if (typeof record['pane_id'] === 'string') {
          slot.pane_id = record['pane_id'] as string;
          byPane.set(slot.pane_id, slot.key);
        }
      }
      // nc-zen-01: per-slot provider (live provider-lane cap input). record.provider wins over route.provider.
      const route = plainRecord(payload['route']);
      const slotProvider = typeof record?.['provider'] === 'string' ? record['provider'] as string
        : typeof route?.['provider'] === 'string' ? route['provider'] as string : null;
      if (slotProvider !== null && slotProvider.length > 0) slot.provider = slotProvider;
      const derivedOwnedPaths = ownedPathsFrom(record, payload);
      if (derivedOwnedPaths.length > 0) slot.owned_paths = derivedOwnedPaths;
      slot.evidence_event_ids.push(event.event_id);
      continue;
    }

    if (event.event_type === 'pane_lifecycle') {
      const transition = payload['transition'];
      const tabId = typeof payload['tab_id'] === 'string' ? payload['tab_id'] as string : null;
      const paneId = typeof payload['pane_id'] === 'string' ? payload['pane_id'] as string : null;
      if (transition === 'pane_reclaimed') {
        closeKey((tabId !== null ? byTab.get(tabId) : undefined) ?? (paneId !== null ? byPane.get(paneId) : undefined));
        continue;
      }
      if (transition === 'tab_created' || transition === 'pane_assigned') {
        const slot = openSlot([taskId, runId, paneId, tabId]);
        if (taskId !== null) {
          slot.task_id = taskId;
          byTask.set(taskId, slot.key);
        }
        if (runId !== null) {
          slot.run_id = runId;
          byRun.set(runId, slot.key);
        }
        if (tabId !== null) {
          slot.tab_id = tabId;
          byTab.set(tabId, slot.key);
        }
        if (paneId !== null) {
          slot.pane_id = paneId;
          byPane.set(paneId, slot.key);
        }
        if (typeof payload['role'] === 'string') slot.role = payload['role'] as string;
        slot.evidence_event_ids.push(event.event_id);
      }
      // pane_close_refused: the claim stays open — the pane was NOT released.
      continue;
    }

    if (event.event_type === 'child_completed' || event.event_type === 'child_failed'
      || event.event_type === 'child_killed') {
      // Free by run first (a retried task_id gets a NEW run), fall back to task.
      const byRunKey = runId !== null ? byRun.get(runId) : undefined;
      closeKey(byRunKey ?? (taskId !== null ? byTask.get(taskId) : undefined));
      continue;
    }

    if (event.event_type === 'integrity_condition'
      && payload['condition'] === 'occupancy_claim_released') {
      // US014-T46 recorded recovery path: an explicit, operator-invoked
      // retirement of ONE claim whose pane the runtime cannot back. The
      // release is itself permanent Store evidence (never a silent drop), and
      // it retires the claim in EVERY future census — an operator with an
      // unbacked (pane-id-less) claim is never permanently locked out. A
      // fresh child_admitted for the same run id re-opens a slot: new
      // evidence, new occupancy.
      const relRun = typeof payload['run_id'] === 'string' ? payload['run_id'] as string : null;
      const relTask = typeof payload['task_id'] === 'string' ? payload['task_id'] as string : null;
      const relPane = typeof payload['pane_id'] === 'string' ? payload['pane_id'] as string : null;
      closeKey((relRun !== null ? byRun.get(relRun) : undefined)
        ?? (relTask !== null ? byTask.get(relTask) : undefined)
        ?? (relPane !== null ? byPane.get(relPane) : undefined));
      continue;
    }
    // run_end claims no slot of its own: every scheduler child carries its own
    // terminal child_* event, which is what frees its slot.
  }

  const excluded = new Set(opts?.excludeTaskIds ?? []);
  const open = [...slots.values()].filter((slot) =>
    slot.open
    && slot.role !== 'orchestrator'
    && (slot.task_id === null || !excluded.has(slot.task_id)));
  // US014-T46 (D-MVP-008). Without live reconciliation this count was
  // every non-terminal record ever written: 218 "occupied" slots against 6
  // live panes (2 running agents) deadlocked admission so completely that
  // the fix itself could not be dispatched (:125). A record whose pane the
  // runtime does not have is stale, NOT occupying.
  //
  // `livePaneIds === undefined` means the caller did NOT reconcile, so the
  // pre-hotfix meaning is preserved verbatim for every existing caller. It is
  // NOT an implicit "assume nothing is live": the caller decides, and both
  // admission paths fail closed when they cannot read the runtime.
  const live = opts?.livePaneIds;
  if (live === undefined) {
    return {
      slots: open, count: open.length,
      backed: [], stale: [], unbacked: [],
      stale_count: 0, unbacked_count: 0,
    };
  }
  const backed: OccupiedSlot[] = [];
  const stale: OccupiedSlot[] = [];
  const unbacked: OccupiedSlot[] = [];
  for (const slot of open) {
    // A claim with no pane id cannot be confirmed against the runtime. It is
    // counted as OCCUPIED (fail-closed): an unidentifiable claim must never be
    // the reason a cap is exceeded. It is surfaced separately (unbacked) so
    // the operator can retire it through the recorded recovery path instead
    // of being silently and permanently locked out.
    if (slot.pane_id === null) unbacked.push(slot);
    else if (live.has(slot.pane_id)) backed.push(slot);
    else stale.push(slot);
  }
  const occupied = [...backed, ...unbacked];
  return {
    slots: occupied, count: occupied.length,
    backed, stale, unbacked,
    stale_count: stale.length, unbacked_count: unbacked.length,
  };
}

/**
 * Build the live opaque agent-id set through RuntimeGateway. A failed list or
 * malformed identifier throws so callers refuse or defer instead of treating
 * an unreadable runtime as an empty (always-admit) set.
 */
export async function readLivePaneIds(runtime: Pick<RuntimeGateway, 'listAgents'>): Promise<ReadonlySet<string>> {
  const agents = await runtime.listAgents();
  const ids = new Set<string>();
  for (const agent of agents) {
    if (typeof agent.agentId !== 'string' || agent.agentId.length === 0) {
      throw new Error('runtime.listAgents: agentId must be a non-empty string');
    }
    ids.add(agent.agentId);
  }
  return ids;
}
