// src/orchestration/observe/target-resolution.ts — resolve the orchestrator's
// poke target (herdr pane id, pi-intercom session id) from Store admission
// evidence, never a hardcoded name.
//
// MEASURED FACT (2026-09-25, grep across src/ and cli/, excluding tests):
// `orchestrator_self_reported` is a validated enum value on
// `child_pi_session_binding` (src/store/guard/schema.ts) but is never emitted
// by any production code path — orchestrator-admission.ts records
// `pane_lifecycle` (transition=pane_assigned, role=orchestrator) for the pane,
// and NOTHING records the orchestrator's own pi-intercom session id anywhere
// in the Store today. So v0 resolves paneId from Store evidence and leaves
// piSessionId unresolved unless the operator supplies an explicit config
// override — the broker (primary) channel is then unavailable by
// construction and every poke takes the herdr fallback, which is
// pane-addressed only. See docs/architecture/observer/README.md §Poke channel.
import type { EventReader } from '#src/store/event-store/types.ts';
import { selectStoreReader } from '#src/gateway/reads/store-reader.ts';
import { rethrowStoreUnavailable } from '#src/gateway/reads/postgres-reader.ts';
import type { StoredEvent } from '#src/store/guard/types.ts';

export interface OrchestratorTarget {
  ownerRunId: string;
  paneId: string | null;
  piSessionId: string | null;
}

export function resolveOwningOrchestratorRunId(events: readonly StoredEvent[], runId: string): string {
  const edge = events.find((event) => {
    if (event.event_type !== 'lineage_link') return false;
    const payload = event.payload as Record<string, unknown>;
    return payload.child_run_id === runId && typeof payload.parent_run_id === 'string';
  });
  return edge ? String((edge.payload as Record<string, unknown>).parent_run_id) : runId;
}

async function readEvents(reader: EventReader): Promise<StoredEvent[]> {
  const out: StoredEvent[] = [];
  for (const sessionId of await reader.listSessions()) {
    let events: StoredEvent[];
    try { events = (await reader.readCommitted(sessionId)).events; }
    catch (error) { rethrowStoreUnavailable(error); continue; }
    for (const e of events) out.push(e);
  }
  return out;
}

/**
 * Latest `pane_assigned` pane_lifecycle event for the orchestrator role,
 * scoped to `runId`. Store-derived, never a hardcoded pane name — a
 * restarted Observer re-resolves this from scratch every time.
 */
export async function resolveOrchestratorTarget(runId: string, reader?: EventReader): Promise<OrchestratorTarget> {
  const r = reader ?? await selectStoreReader();
  const events = await readEvents(r);
  const owner = resolveOwningOrchestratorRunId(events, runId);
  const forRun = events.filter((e) => (e.run_id ?? e.correlation?.run_id) === owner);
  const paneAssignments = forRun
    .filter((e) => e.event_type === 'pane_lifecycle')
    .filter((e) => {
      const p = e.payload as Record<string, unknown>;
      return p.transition === 'pane_assigned' && p.role === 'orchestrator';
    })
    .sort((a, b) => a.recorded_at.localeCompare(b.recorded_at));
  const latest = paneAssignments.at(-1);
  const paneId = latest !== undefined ? String((latest.payload as Record<string, unknown>).pane_id ?? '') || null : null;
  // No production event kind records an orchestrator pi_session_id today
  // (see module doc comment). Left null in v0; an explicit config override
  // is the only way to populate it.
  return { ownerRunId: owner, paneId, piSessionId: null };
}
