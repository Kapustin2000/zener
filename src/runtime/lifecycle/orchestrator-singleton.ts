// US014-T23 (D-T23-003): exactly one live in-loop orchestrator.
//
// Root cause this closes: `start-harness` admitted an orchestrator without ever
// asking whether one was already admitted and alive. Six `run_start`
// role=orchestrator events exist for task US014-INLOOP-ORCHESTRATOR; four are
// `admitted_pane_missing`. An orchestrator that reads its own brief, concludes
// it is the out-of-loop supervisor, and admits "the" orchestrator reproduces
// itself indefinitely.
//
// The guard is a PURE function over Store bytes plus the live pane id set, so
// it is decided by evidence, never by prose or by the caller's self-belief.
// It is deliberately NOT keyed on task_id alone: two runs sharing a task_id is
// exactly the observed defect, so the conflict set is keyed on pane identity.
import {
  admittedPanesFromEvents, terminatedRunIdsFromEvents, MAX_PANE_FIELD_BYTES,
} from '../census/pane-census.ts';
import type { StoredEvent } from '#src/store/guard/types.ts';

export const ORCHESTRATOR_ROLE = 'orchestrator';

export interface OrchestratorConflict {
  run_id: string | null;
  task_id: string | null;
  pane_id: string;
  tab_id: string | null;
  // `live` — the runtime still has the pane: a real, running orchestrator.
  // `unbacked` — admitted, never reclaimed, but absent from the runtime: a
  // ghost admission. Reported so it can be cleaned up, but it must NOT block a
  // relaunch; otherwise one ghost permanently wedges the control plane.
  state: 'live' | 'unbacked';
}

export interface SingletonVerdict {
  admit: boolean;
  live: OrchestratorConflict[];
  unbacked: OrchestratorConflict[];
}

export interface ScopedAdmissionVerdict {
  admit: boolean;
  overlapping: (OrchestratorConflict & { scope: readonly string[] })[];
  disjoint: (OrchestratorConflict & { scope: readonly string[] })[];
  unbacked: OrchestratorConflict[];
}

/** Legacy claims with no recorded product_scope fail closed as the universal '*'. */
export function evaluateScopedAdmission(events: readonly StoredEvent[], livePaneIds: ReadonlySet<string>, requestedScope: readonly string[]): ScopedAdmissionVerdict {
  const base = evaluateOrchestratorSingleton(events, livePaneIds);
  const scopes = new Map<string, readonly string[]>();
  for (const event of events) {
    if ((event.event_type !== 'run_start' && event.event_type !== 'orchestrator_scope_claimed') || typeof event.run_id !== 'string') continue;
    const scope = (event.payload as Record<string, unknown> | null)?.product_scope;
    if (Array.isArray(scope) && scope.every((v) => typeof v === 'string')) scopes.set(event.run_id, scope as string[]);
  }
  const overlaps = (scope: readonly string[]) => scope.includes('*') || requestedScope.includes('*') || scope.some((id) => requestedScope.includes(id));
  const activeRunIds = new Set(base.live.flatMap((c) => c.run_id === null ? [] : [c.run_id]));
  const terminal = terminatedRunIdsFromEvents(events);
  const reservations = events.flatMap((event) => {
    if (event.event_type !== 'orchestrator_scope_claimed' || typeof event.run_id !== 'string' || terminal.has(event.run_id) || activeRunIds.has(event.run_id)) return [];
    const payload = event.payload as Record<string, unknown>;
    const scope = Array.isArray(payload?.product_scope) && payload.product_scope.every((x) => typeof x === 'string') ? payload.product_scope as string[] : ['*'];
    return [{ run_id: event.run_id, task_id: event.task_id ?? null, pane_id: `CLAIM-${event.run_id}`, tab_id: null, state: 'live' as const, scope }];
  });
  const held = [...base.live.map((c) => ({ ...c, scope: c.run_id === null ? ['*'] : scopes.get(c.run_id) ?? ['*'] })), ...reservations];
  const overlapping = held.filter((c) => overlaps(c.scope));
  const disjoint = held.filter((c) => !overlaps(c.scope));
  return { admit: overlapping.length === 0, overlapping, disjoint, unbacked: base.unbacked };
}

// Decide whether a new orchestrator may be admitted.
//
// `livePaneIds` must come from the runtime (`herdr pane list`), built with
// `livePaneIdsFromRecords` below. An empty set is a legitimate "nothing is
// running" only when the caller actually read the runtime and every record was
// usable; a failed read must NOT be passed as an empty set, because that
// silently degrades the guard into an always-admit. Callers propagate read
// failures instead (see start-harness).
export function evaluateOrchestratorSingleton(
  events: readonly StoredEvent[],
  livePaneIds: ReadonlySet<string>,
): SingletonVerdict {
  const terminated = terminatedRunIdsFromEvents(events);
  const live: OrchestratorConflict[] = [];
  const unbacked: OrchestratorConflict[] = [];
  for (const pane of admittedPanesFromEvents(events)) {
    if (pane.role !== ORCHESTRATOR_ROLE) continue;
    // An explicitly reclaimed pane has released its claim: it is neither a
    // conflict nor a ghost. This is a physical release (US014-T23 census
    // contract) and is trusted unconditionally.
    if (pane.reclaimed) continue;
    const isLive = livePaneIds.has(pane.pane_id);
    // A `run_end` (or other terminal) event closes a run's claim ONLY when
    // the runtime agrees the pane is actually gone. `run_end` is a LOGICAL
    // session-boundary record, not proof the physical pane was released —
    // 2026-09-25 incident (ORCH-20260922T180445053Z): the orchestrator
    // recorded run_end/completed at 18:33 on 2026-09-22 while its pane
    // (wA:pK0) kept running as the live orchestrator for three more days.
    // Trusting the Store-only termination record over the live pane set let
    // `start-harness` admit a second orchestrator next to a pane the runtime
    // could see the whole time. The pane, not the event, is ground truth for
    // "is an orchestrator actually running here": a still-live pane is ALWAYS
    // a conflict, never waved away by a terminal event on its run_id.
    if (!isLive && pane.run_id !== null && terminated.has(pane.run_id)) continue;
    const conflict: OrchestratorConflict = {
      run_id: pane.run_id,
      task_id: pane.task_id,
      pane_id: pane.pane_id,
      tab_id: pane.tab_id,
      state: isLive ? 'live' : 'unbacked',
    };
    (conflict.state === 'live' ? live : unbacked).push(conflict);
  }
  return { admit: live.length === 0, live, unbacked };
}

// One bounded operator-facing line per conflict. Kept short because it is also
// used as the refusal message and as recorded event detail.
export function describeConflict(c: OrchestratorConflict): string {
  return `${c.state}: run=${c.run_id ?? 'UNKNOWN'} task=${c.task_id ?? 'UNKNOWN'} pane=${c.pane_id} tab=${c.tab_id ?? 'UNKNOWN'}`;
}

// --- Live pane id extraction (IA-004 fix) -----------------------------------

// Strict live-pane-id normalization for the singleton guard. It deliberately
// mirrors the pane-census contract (`toLivePane` / `paneString`: same id
// fallback `pane_id ?? id`, same refusals, same MAX_PANE_FIELD_BYTES bound)
// because the guard previously wrote a SECOND, WEAKER normalization that
// silently DROPPED records with a missing or non-string id. Dropping every
// record yields an empty set, a live orchestrator reads as absent, and the
// guard becomes always-admit — exactly the defect it exists to prevent.
//
// Contract: a record that cannot be used as evidence THROWS a named error
// (the caller refuses, exit 3) — it is never coerced and never dropped. An
// empty ARRAY is legitimate (a successful read of an empty runtime); an empty
// set produced by discarding records is not.
export function livePaneIdsFromRecords(panes: readonly unknown[]): Set<string> {
  const ids = new Set<string>();
  for (const info of panes) {
    if (info === null || typeof info !== 'object' || Array.isArray(info)) {
      throw new Error('pane record: not an object; runtime output is not usable evidence');
    }
    const record = info as Record<string, unknown>;
    // Same id fallback as the census: `pane_id ?? id`, with null falling
    // through to the next candidate rather than being taken as an id.
    const id = record.agentId ?? record.pane_id ?? record.id;
    if (id === undefined || id === null || id === '') {
      throw new Error('pane record: no usable pane_id; a live pane must never be silently dropped from the singleton guard');
    }
    if (typeof id !== 'string') {
      throw new Error(`pane record field 'pane_id': expected string, got ${typeof id}`);
    }
    if (Buffer.byteLength(id, 'utf8') > MAX_PANE_FIELD_BYTES) {
      throw new Error(`pane record field 'pane_id': exceeds max ${MAX_PANE_FIELD_BYTES} bytes`);
    }
    ids.add(id);
  }
  return ids;
}

/**
 * Select only panes whose runtime command carries the injected identity
 * preamble.  This is deliberately based on the argv/command metadata emitted
 * by Herdr, not pane output or brief prose: a leaf cannot become an
 * orchestrator merely by writing `role=orchestrator` in its response.
 */
export function orchestratorPaneRecords(panes: readonly unknown[]): unknown[] {
  return panes.filter((info) => {
    if (info === null || typeof info !== 'object' || Array.isArray(info)) return false;
    const record = info as Record<string, unknown>;
    const candidates: string[] = [];
    for (const key of ['argv', 'command', 'agent', 'prompt']) {
      const value = record[key];
      if (Array.isArray(value)) candidates.push(...value.filter((v): v is string => typeof v === 'string'));
      else if (typeof value === 'string') candidates.push(value);
    }
    const paneId = record.agentId ?? record.pane_id ?? record.id;
    return typeof paneId === 'string' && candidates.some((value) =>
      value.includes(`role=${ORCHESTRATOR_ROLE}`) && value.includes('run_id=') && value.includes(`pane_id=${paneId}`));
  });
}
