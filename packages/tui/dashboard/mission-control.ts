// Pure Store-byte Mission Control projection. No runtime calls or Store writes.
import type { StoredEvent } from '../../../src/store/guard/types.ts';
import type { CensusReport, AdmittedPane } from '../../../src/runtime/census/types.ts';
import { renderTabGroups, type GroupMode } from './tab-groups.ts';
import { buildMultiRunTrees, buildOccupancyHeader } from './multi-orchestrator.ts';
import type { MissionQuota, MissionTaskmgrData, MissionSnapshot, MissionLane, MissionRenderOptions } from './types.ts';


const payloadOf = (e: StoredEvent): Record<string, unknown> => e.payload && typeof e.payload === 'object' ? e.payload as Record<string, unknown> : {};
function censusFromEvents(events: readonly StoredEvent[]): { readonly report: CensusReport; readonly admitted: readonly AdmittedPane[] } | undefined {
  const event = [...events].reverse().find((row) => row.event_type === 'integrity_condition' && payloadOf(row).condition === 'pane_census');
  if (event === undefined) return undefined;
  const p = payloadOf(event);
  const observedAt = typeof p.observed_at === 'string' ? p.observed_at : event.recorded_at;
  const observedMs = Date.parse(observedAt);
  const closedAfterCensus = new Set(events.filter((row) => row.event_type === 'pane_lifecycle' && Date.parse(row.recorded_at) > observedMs
    && ['pane_closed', 'pane_released', 'closed', 'released', 'pane_reclaimed'].includes(String(payloadOf(row).transition)))
    .map((row) => String(payloadOf(row).pane_id ?? '')).filter(Boolean));
  const panes = Array.isArray(p.live_panes) ? p.live_panes.filter((row): row is Record<string, unknown> => !!row && typeof row === 'object' && typeof (row as Record<string, unknown>).pane_id === 'string' && !closedAfterCensus.has(String((row as Record<string, unknown>).pane_id))) : [];
  const admitted: AdmittedPane[] = panes.map((pane) => ({ pane_id: pane.pane_id as string, tab_id: null, run_id: typeof pane.run_id === 'string' ? pane.run_id : null, task_id: typeof pane.task_id === 'string' ? pane.task_id : null, role: null, reclaimed: false }));
  const findings: CensusReport['findings'] = panes.map((pane) => ({ kind: 'admitted_live', pane_id: pane.pane_id as string, tab_id: null, run_id: typeof pane.run_id === 'string' ? pane.run_id : null, task_id: typeof pane.task_id === 'string' ? pane.task_id : null, agent: null, detail: 'present in recorded pane_census live_panes' }));
  return { report: { observed_at: observedAt, scope: {}, live_pane_count: typeof p.live_pane_count === 'number' ? p.live_pane_count : panes.length, admitted_pane_count: typeof p.admitted_pane_count === 'number' ? p.admitted_pane_count : panes.length, findings, out_of_band: [], missing: [], reclaim_unrecorded: [], clean: p.clean === true }, admitted };
}
const text = (v: unknown, fallback = 'UNKNOWN'): string => typeof v === 'string' && v.length > 0 ? v : fallback;
const measurement = (v: unknown): { classification: string; value?: number } | undefined => {
  if (!v || typeof v !== 'object') return undefined;
  const m = v as Record<string, unknown>;
  return typeof m.classification === 'string' ? { classification: m.classification, value: typeof m.value === 'number' ? m.value : undefined } : undefined;
};
const reasonText = (value: unknown): string => {
  if (typeof value === 'string' && value.length > 0) return value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'reason unavailable';
  const detail = value as Record<string, unknown>;
  for (const key of ['blocker', 'state', 'cause', 'note']) if (typeof detail[key] === 'string' && detail[key].length > 0) return detail[key] as string;
  const compact = JSON.stringify(detail);
  return compact.length > 240 ? `${compact.slice(0, 239)}…` : compact;
};
const idOf = (row: Record<string, unknown>): string => text(row.id ?? row.entityId ?? row.entity_id, '');

export function buildMissionSnapshot(events: readonly StoredEvent[], now = new Date(), quota: readonly MissionQuota[] = [], taskmgr: MissionTaskmgrData = {}, censusSnapshot?: { readonly report: CensusReport; readonly admitted: readonly AdmittedPane[] }): MissionSnapshot {
  const ordered = [...events].sort((a, b) => {
    const time = Date.parse(b.recorded_at) - Date.parse(a.recorded_at);
    return time || (Number(b.session_seq ?? 0) - Number(a.session_seq ?? 0));
  });
  const terminal = new Set(['child_completed', 'child_failed', 'child_killed', 'run_end']);
  const ended = new Set<string>();
  const latest = new Map<string, number>();
  for (const e of events) {
    const run = e.run_id ?? text(payloadOf(e).run_id, '');
    const at = Date.parse(e.recorded_at);
    if (run && Number.isFinite(at)) latest.set(run, Math.max(latest.get(run) ?? 0, at));
    if (terminal.has(e.event_type) && run) ended.add(run);
  }
  const census = ordered.find((e) => e.event_type === 'integrity_condition' && payloadOf(e).condition === 'pane_census');
  const censusPayload = payloadOf(census ?? ({ payload: {} } as StoredEvent));
  const censusAtMs = Date.parse(typeof censusPayload.observed_at === 'string' ? censusPayload.observed_at : census?.recorded_at ?? '');
  const closedAfterCensus = new Set(events.filter((event) => event.event_type === 'pane_lifecycle' && Date.parse(event.recorded_at) > censusAtMs
    && ['pane_closed', 'pane_released', 'closed', 'released', 'pane_reclaimed'].includes(String(payloadOf(event).transition)))
    .map((event) => text(payloadOf(event).pane_id, '')).filter(Boolean));
  const rawPanes = Array.isArray(censusPayload.live_panes) ? censusPayload.live_panes as unknown[] : [];
  const admittedPanes = rawPanes.filter((p): p is Record<string, unknown> => !!p && typeof p === 'object' && !closedAfterCensus.has(text((p as Record<string, unknown>).pane_id, '')));
  const paneMap = new Map(admittedPanes.map((p) => [text(p.pane_id), p]));
  const runPaneMap = new Map(admittedPanes.map((p) => [text(p.run_id, ''), p]));
  const lanes: MissionLane[] = [];
  for (const e of events) {
    if (e.event_type !== 'child_admitted' || !e.run_id || ended.has(e.run_id)) continue;
    const p = payloadOf(e); const route = p.route && typeof p.route === 'object' ? p.route as Record<string, unknown> : {};
    const cp = paneMap.get(text(p.pane_id)) ?? runPaneMap.get(e.run_id);
    if (cp === undefined) continue; // assignment/admission is not proof of a genuinely live pane
    const tailAt = cp && typeof cp.tail_observed_at === 'string' ? Date.parse(cp.tail_observed_at) : NaN;
    const last = Math.max(latest.get(e.run_id) ?? 0, Number.isFinite(tailAt) ? tailAt : 0);
    const age = last ? `${Math.max(0, Math.floor((now.getTime() - last) / 1000))}s` : 'UNKNOWN age';
    lanes.push({ pane: text(cp?.pane_id ?? p.pane_id), task: text(e.task_id ?? p.task_id), provider: text(p.provider ?? route.provider), model: text(p.model ?? route.model), thinking: text(p.thinking ?? route.thinking), age, step: cp ? 'recorded tail' : 'UNKNOWN (no census tail)', tail: Array.isArray(cp?.tail) ? cp!.tail as string[] : [] });
  }
  const runStarts = new Map<string, Record<string, unknown>>();
  const scopeClaims = new Map<string, Record<string, unknown>>();
  const endedRuns = new Set<string>();
  const parentByRun = new Map<string, string>();
  for (const event of events) {
    const p = payloadOf(event);
    if (event.event_type === 'run_start' && event.run_id && p.role === 'orchestrator') runStarts.set(event.run_id, p);
    if (event.event_type === 'orchestrator_scope_claimed' && event.run_id) scopeClaims.set(event.run_id, p);
    if (event.event_type === 'run_end' && event.run_id) endedRuns.add(event.run_id);
    if (event.event_type === 'lineage_link' && typeof p.child_run_id === 'string' && typeof p.parent_run_id === 'string') parentByRun.set(p.child_run_id, p.parent_run_id);
  }
  const censusEvidence = censusSnapshot ?? censusFromEvents(events);
  const livePaneIds = new Set(censusEvidence?.report.findings.filter((finding) => finding.kind === 'admitted_live').map((finding) => finding.pane_id) ?? []);
  const liveLeaves = censusEvidence?.admitted.filter((pane) => !pane.reclaimed && livePaneIds.has(pane.pane_id)) ?? [];
  const roots = [...runStarts].filter(([runId]) => !endedRuns.has(runId) && liveLeaves.some((pane) => pane.run_id === runId)).map(([runId, payload]) => {
    const scope = scopeClaims.get(runId) ?? payload;
    return { runId, status: 'running', productScope: Array.isArray(scope.product_scope) ? scope.product_scope.filter((x): x is string => typeof x === 'string') : null };
  });
  const trees = buildMultiRunTrees(roots, liveLeaves.filter((pane) => parentByRun.has(pane.run_id ?? '')).map((pane) => ({ runId: parentByRun.get(pane.run_id ?? '')!, taskId: pane.task_id, paneId: pane.pane_id, parentRunId: parentByRun.get(pane.run_id ?? '')! })));
  const occupancy = buildOccupancyHeader(censusEvidence?.admitted.filter((pane) => livePaneIds.has(pane.pane_id)).map((pane) => ({ paneId: pane.pane_id })) ?? [], {});
  const scopeCaps = new Map<string, number | null>();
  for (const root of roots) {
    const claim = scopeClaims.get(root.runId);
    const scope = Array.isArray(claim?.product_scope) ? claim.product_scope.filter((x): x is string => typeof x === 'string') : ['*'];
    for (const product of scope) scopeCaps.set(product, typeof claim?.lane_cap === 'number' ? claim.lane_cap : null);
  }
  const capLabel = scopeCaps.size === 0 ? 'UNKNOWN (no lane_cap recorded)' : [...scopeCaps].map(([scope, cap]) => `${scope}=${cap ?? 'UNKNOWN'}`).join(', ');
  const censusAt = censusEvidence?.report.observed_at ?? null;
  const censusAge = censusAt === null ? null : now.getTime() - Date.parse(censusAt);
  const censusState = censusAge === null ? 'UNKNOWN (no census recorded)' : censusAge > 10 * 60_000 ? 'STALE' : 'CURRENT';
  const orchestration = [`CENSUS ${censusAt ?? 'UNKNOWN'} ${censusState}`, 'MULTI-ORCHESTRATOR', `LIVE ${occupancy.live} / ${occupancy.ceiling} · per-scope caps ${capLabel}`];
  if (trees.length === 0) orchestration.push('  UNKNOWN (no live orchestrator roots recorded)');
  for (const tree of trees) { orchestration.push(`  ${tree.run.runId} [${tree.scopeLabel}]`); for (const leaf of tree.leaves) orchestration.push(`    ${leaf.taskId} (${leaf.paneId})`); }
  const tokensByClass: Record<string, number> = {}, costByClass: Record<string, number> = {};
  for (const e of events) if (e.event_type === 'usage_recorded') {
    const p = payloadOf(e); const t = measurement(p.total_tokens); if (t?.value !== undefined && t.classification !== 'UNKNOWN') tokensByClass[t.classification] = (tokensByClass[t.classification] ?? 0) + t.value;
    const c = measurement(p.cost); if (c?.value !== undefined && c.classification !== 'UNKNOWN') costByClass[c.classification] = (costByClass[c.classification] ?? 0) + c.value;
  }
  const tokenValues = Object.values(tokensByClass), costValues = Object.values(costByClass);
  const progress: Record<string, Record<string, number>> = {};
  const productNames = new Map((taskmgr.products ?? []).map((p) => [idOf(p), text(p.name, idOf(p) || 'unattributed')]));
  const allEntities = [...(taskmgr.projects ?? []), ...(taskmgr.tasks ?? []), ...(((taskmgr as MissionTaskmgrData & { stories?: readonly Record<string, unknown>[]; epics?: readonly Record<string, unknown>[] }).stories) ?? []), ...(((taskmgr as MissionTaskmgrData & { stories?: readonly Record<string, unknown>[]; epics?: readonly Record<string, unknown>[] }).epics) ?? [])];
  const parentOf = new Map(allEntities.map((row) => [idOf(row), row]));
  const productFor = (row: Record<string, unknown>): string => {
    let current: Record<string, unknown> | undefined = row;
    const seen = new Set<string>();
    for (let i = 0; current && i < 8; i++) {
      const direct = text(current.productId ?? current.product_id, '');
      if (direct) return productNames.get(direct) ?? `unattributed (${direct})`;
      const parent = text(current.parentId ?? current.parent_id ?? current.projectId ?? current.project_id ?? current.storyId ?? current.story_id ?? current.epicId ?? current.epic_id, '');
      if (!parent || seen.has(parent)) break;
      seen.add(parent); current = parentOf.get(parent);
    }
    return 'unattributed (no product in parent chain)';
  };
  const goalFor = (row: Record<string, unknown>): string | undefined => {
    let current: Record<string, unknown> | undefined = row; const seen = new Set<string>();
    for (let i = 0; current && i < 8; i++) {
      const epic = text(current.epicId ?? current.epic_id, '');
      if (epic) return text(parentOf.get(epic)?.title ?? parentOf.get(epic)?.name, epic);
      const parent = text(current.parentId ?? current.parent_id ?? current.storyId ?? current.story_id, '');
      if (!parent || seen.has(parent)) break;
      seen.add(parent); current = parentOf.get(parent);
    }
    return undefined;
  };
  for (const lane of lanes) {
    const task = (taskmgr.tasks ?? []).find((row) => idOf(row) === lane.task);
    if (task) { lane.product = productFor(task); const goal = goalFor(task); if (goal !== undefined) lane.goal = goal; }
  }
  for (const task of taskmgr.tasks ?? []) {
    const product = productFor(task); const state = text(task.status, 'UNKNOWN');
    const bucket = progress[`${product} [tasks]`] ?? (progress[`${product} [tasks]`] = {}); bucket[state] = (bucket[state] ?? 0) + 1;
  }
  for (const e of events) {
    const p = payloadOf(e); let state: string | undefined;
    if (e.event_type === 'child_completed') state = 'done'; else if (e.event_type === 'child_started') state = 'in-flight'; else if (e.event_type === 'child_failed' || e.event_type === 'child_killed') state = 'failed';
    if (state) { const task = (taskmgr.tasks ?? []).find((row) => idOf(row) === text(e.task_id ?? p.task_id, '')); const product = task ? productFor(task) : 'unattributed (event has no parent)'; const bucket = progress[`${product} [execution]`] ?? (progress[`${product} [execution]`] = {}); bucket[state] = (bucket[state] ?? 0) + 1; }
  }
  const acked = new Set(events.filter((e) => e.event_type === 'message_ack').map((e) => text(payloadOf(e).message_id, '')));
  const currentStatus = new Map((taskmgr.tasks ?? []).map((task) => [idOf(task), text(task.status, '')]));
  const latestBlocked = new Map<string, string>();
  for (const task of taskmgr.tasks ?? []) if (text(task.status, '') === 'blocked') latestBlocked.set(idOf(task), reasonText(task.blockedReason ?? task.reason ?? task.detail));
  for (const transition of taskmgr.transitions ?? []) { const id = text(transition.entityId ?? transition.entity_id, ''); if (text(transition.toStatus ?? transition.to_status, '') === 'blocked' && currentStatus.get(id) === 'blocked') latestBlocked.set(id, reasonText(transition.detail ?? transition.reason)); }
  for (const e of ordered) { const p = payloadOf(e); const id = text(e.task_id ?? p.task_id, ''); if (id && currentStatus.get(id) === 'blocked' && (p.status === 'blocked' || p.to_status === 'blocked')) latestBlocked.set(id, reasonText(p.detail ?? p.reason)); }
  const stuck = ordered.filter((e) => {
    const p = payloadOf(e); const id = text(p.message_id, '');
    const taskId = text(e.task_id ?? p.task_id, '');
    return (e.event_type === 'operator_message' && p.status === 'pending' && !acked.has(id)) || e.event_type === 'integrity_condition' || (e.event_type === 'entity_state_changed' && currentStatus.get(taskId) === 'blocked' && (p.status === 'blocked' || p.to_status === 'blocked'));
  }).slice(-10).map((e) => { const p = payloadOf(e); const id = text(e.task_id ?? p.task_id, ''); return e.event_type === 'operator_message' ? `unacked mailbox: ${text(p.message_id)}` : e.event_type === 'integrity_condition' ? text(p.condition, e.event_type) : `blocked task ${id}: ${latestBlocked.get(id) ?? 'reason unavailable'}`; });
  for (const [id, reason] of latestBlocked) if (id && !stuck.some((item) => item.startsWith(`blocked task ${id}:`))) stuck.push(`blocked task ${id}: ${reason}`);
  return { lanes, tokens: tokenValues.length ? tokenValues.reduce((a, b) => a + b, 0) : null, cost: costValues.length ? costValues.reduce((a, b) => a + b, 0) : null, tokensByClass, costByClass, usageAbsence: tokenValues.length || costValues.length ? null : 'usage_unobservable: launch-only child', quota, progress, stuck: [...stuck.filter((item) => item.startsWith('blocked task ')), ...stuck.filter((item) => !item.startsWith('blocked task '))].slice(0, 10), events: ordered.slice(0, 10).map((e) => `${e.recorded_at} ${e.event_type}`), orchestration };
}

const formatBurnValue = (value: number, currency = false): string => `${currency ? '$' : ''}${value.toFixed(4)}`;

/** Omitted/`flat` groupMode renders the original flat lane list byte-for-byte. */
export function renderMissionControl(snapshot: MissionSnapshot, options: MissionRenderOptions = {}): string[] {
  const lines = ['MISSION CONTROL  (RECORDED STORE EVIDENCE; poll-on-request)', 'RUNNING NOW'];
  if (!snapshot.lanes.length) lines.push('  UNKNOWN (no admitted live panes recorded)');
  if (options.groupMode !== undefined && options.groupMode !== 'flat' && snapshot.lanes.length) lines.push(...renderTabGroups(snapshot.lanes, options.groupMode, options.pages, options.tabIndex));
  else for (const lane of snapshot.lanes) { lines.push(`  ${lane.pane} task=${lane.task} ${lane.provider}/${lane.model}/${lane.thinking} age=${lane.age} step=${lane.step}`); for (const tail of lane.tail) lines.push(`    tail: ${tail}`); }
  const tokenText = snapshot.tokens === null ? 'UNKNOWN' : `${formatBurnValue(snapshot.tokens)} (${Object.entries(snapshot.tokensByClass).map(([k, v]) => `${k}=${formatBurnValue(v)}`).join(', ')})`;
  const costText = snapshot.cost === null ? 'UNKNOWN' : `${formatBurnValue(snapshot.cost, true)} (${Object.entries(snapshot.costByClass).map(([k, v]) => `${k}=${formatBurnValue(v, true)}`).join(', ')})`;
  lines.push(...snapshot.orchestration);
  lines.push(`BURN tokens=${tokenText} cost=${costText}${snapshot.usageAbsence ? ` (${snapshot.usageAbsence})` : ''}`);
  lines.push('QUOTA RUNWAY (OWNER-PROVIDED)'); if (!snapshot.quota.length) lines.push('  UNKNOWN (no quota file provided)'); else for (const q of snapshot.quota) lines.push(`  ${q.provider} ${q.window} remaining=${q.remaining_pct}% resets=${q.resets_at}`);
  lines.push('WHERE WE ARE'); for (const [k, v] of Object.entries(snapshot.progress)) lines.push(`  ${k}: ${Object.entries(v).map(([state, n]) => `${state}=${n}`).join(' ')}`); if (!Object.keys(snapshot.progress).length) lines.push('  UNKNOWN (no product progress recorded)');
  lines.push('STUCK'); if (!snapshot.stuck.length) lines.push('  none recorded'); else for (const s of snapshot.stuck) lines.push(`  ${s}`); lines.push('LAST EVENTS'); lines.push(...snapshot.events.map((e) => `  ${e}`)); return lines;
}
export type { MissionRenderOptions, MissionSnapshot, MissionTaskmgrData, MissionLane, MissionQuota } from './types.ts';
