// Pure builder: raw state-table rows -> Snapshot v1.1. No I/O (the CLI command does the reads), so it is
// unit-testable without a database. Never sees events. ALL rules live here (the harness side): task -> product
// attribution, open/closed/stuck definitions, progress, per-product scopes, the core overview.
import { SNAPSHOT_MINOR, SNAPSHOT_SCHEMA } from './snapshot-types.ts';
import type {
  Counts, CoreProduct, ExtrasDecision, SnapActivity, SnapAgent, SnapDecision, SnapExecution, SnapFreshness, SnapGroup,
  OrphanGroup, SnapNeedsAttention, SnapOrphaned, SnapProduct, SnapProject, SnapRules, SnapRunning, SnapScope, SnapStuck, SnapStuckRef, SnapTask, SnapWarning, Snapshot,
} from './snapshot-types.ts';

type Row = Record<string, unknown>;
export interface SnapshotRows {
  products: Row[]; projects: Row[]; prds: Row[]; epics: Row[]; stories: Row[]; tasks: Row[];
  /** identity_values: surrogate id -> business id (SUPPLIED rows only). */
  identity: ReadonlyMap<string, string>;
  agents: Array<{ name: string; productId: string; syncedAt: string }>;
  executions: Array<{
    runId: string; taskId: string | null; agentId: string | null; modelId: string; role: string; state: string;
    outcome: string | null; startedAt: string; endedAt: string | null;
  }>;
  /** Operator decisions file content (null = no source). Read by the CLI, never by a UI. */
  decisions: ExtrasDecision[] | null;
  now: Date;
  source: { schema: string };
  buildMs: number;
  /** Tables whose read hit the row limit (counts would be silently short). */
  truncatedReads: string[];
}

export const RULES: SnapRules = {
  openStatuses: ['proposed', 'ready', 'dispatched', 'blocked', 'failed'],
  closedStatuses: ['completed', 'abandoned', 'cancelled'],
  stuckStatuses: ['failed', 'blocked'],
  statusOrder: ['proposed', 'ready', 'dispatched', 'blocked', 'failed', 'completed', 'abandoned', 'cancelled'],
  terminalExecutionStates: ['killed', 'failed', 'completed', 'verified', 'abandoned', 'cancelled'],
  stuckDispatchedAfterHours: 24,
  taskProductSource: 'tasks.productId',
};
 const STUCK = new Set(RULES.stuckStatuses);
const ALWAYS_KEEP = new Set(['failed', 'blocked', 'dispatched', 'ready']);
const PER_KEY_CLOSED_OR_PROPOSED = 15;
const STUCK_GLOBAL_LIMIT = 150; const STUCK_SCOPE_LIMIT = 100; const RUN_LIMIT_GROUP = 10; const RUN_LIMIT_SCOPE = 20;
const RECENT_EXECUTIONS = 60; const DAYS = 14; const HOUR = 3600000;
const SEVERITY: Record<string, number> = { failed: 0, blocked: 1, dispatched_no_live_run: 2 };

const s = (r: Row, k: string): string | null => (typeof r[k] === 'string' ? (r[k] as string) : null);
const iso = (v: unknown): string | null => (v instanceof Date ? v.toISOString() : typeof v === 'string' ? v : null);
const bump = (c: Counts, k: string, n = 1): void => { c[k] = (c[k] ?? 0) + n; };
const maxIso = (a: string | null, b: string | null): string | null => (a === null ? b : b === null ? a : a > b ? a : b);
const openOf = (c: Counts): Counts => { const o: Counts = {}; for (const [k, v] of Object.entries(c)) if (v > 0 && !RULES.closedStatuses.includes(k)) o[k] = v; return o; };
const total = (c: Counts): number => Object.values(c).reduce((a, b) => a + b, 0);

interface TaskRec { orphanProjectId: string | null; id: string; title: string; status: string; priority: string | null; productId: string | null; projectId: string | null; projectProductId: string | null; storyId: string | null; provider: string | null; model: string | null; updatedAt: string }
interface ExecRec { runId: string; taskId: string | null; agentId: string | null; modelId: string; role: string; state: string; outcome: string | null; startedAt: string; endedAt: string | null; projectId: string | null; productId: string | null }

export interface BuildOptions {
  /** Per-product slice: only this product's scope is emitted, and its task list is COMPLETE (no per-key bound). */
  sliceProduct?: string;
}

export function buildSnapshot(rows: SnapshotRows, opts: BuildOptions = {}): Snapshot {
  const nowMs = rows.now.getTime(); const generatedAt = rows.now.toISOString();
  const ref = (v: unknown): string | null => (typeof v === 'string' ? rows.identity.get(v) ?? null : null);

  // ---- project link resolution: story -> epic -> (project | prd -> project) ----
  const prdProject = new Map<string, string | null>();
  for (const p of rows.prds) prdProject.set(s(p, 'id') ?? '', ref(p.projectIdentityId));
  const epicProject = new Map<string, string | null>();
  for (const e of rows.epics) { const prd = ref(e.prdIdentityId); epicProject.set(s(e, 'id') ?? '', ref(e.projectIdentityId) ?? (prd === null ? null : prdProject.get(prd) ?? null)); }
  const storyProject = new Map<string, string | null>();
  for (const st of rows.stories) { const epic = ref(st.epicIdentityId); storyProject.set(s(st, 'id') ?? '', (epic === null ? null : epicProject.get(epic) ?? null) ?? ref(st.projectIdentityId)); }
  const pPrd = new Map<string, number>(); const pEpic = new Map<string, number>(); const pStory = new Map<string, number>();
  const inc = (m: Map<string, number>, k: string | null): void => { if (k !== null) m.set(k, (m.get(k) ?? 0) + 1); };
  for (const p of rows.prds) inc(pPrd, ref(p.projectIdentityId));
  for (const e of rows.epics) inc(pEpic, epicProject.get(s(e, 'id') ?? '') ?? null);
  for (const st of rows.stories) inc(pStory, storyProject.get(s(st, 'id') ?? '') ?? null);

  const projectRow = new Map<string, Row>(); for (const p of rows.projects) projectRow.set(s(p, 'id') ?? '', p);
  const isMissing = (id: string | null | undefined): id is string => typeof id === 'string' && !projectRow.has(id);
  const projectProduct = (id: string | null): string | null => (id === null ? null : s(projectRow.get(id) ?? {}, 'productId'));

  // ---- task records (product from tasks.productId; project from the link) ----
  const tasks: TaskRec[] = rows.tasks.map((t) => {
    const id = s(t, 'id') ?? ''; const story = ref(t.storyIdentityId);
    const linked = story === null ? null : storyProject.get(story) ?? null;
    const projectId = linked !== null && projectRow.has(linked) ? linked : null;
    return { orphanProjectId: isMissing(linked) ? linked : null, id, title: (s(t, 'title') ?? id).slice(0, 140), status: s(t, 'status') ?? 'UNKNOWN', priority: s(t, 'priority'), productId: s(t, 'productId'), projectId,
      projectProductId: projectProduct(projectId), storyId: story, provider: s(t, 'requiredProvider'), model: s(t, 'requiredModel'), updatedAt: iso(t.updatedAt) ?? new Date(0).toISOString() };
  }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  const taskById = new Map<string, TaskRec>(); for (const t of tasks) taskById.set(t.id, t);

  const execs: ExecRec[] = rows.executions.map((e) => {
    const t = e.taskId === null ? undefined : taskById.get(e.taskId);
    return { ...e, projectId: t?.projectId ?? null, productId: t?.productId ?? null };
  }).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const execIsLive = (e: ExecRec): boolean => !RULES.terminalExecutionStates.includes(e.state) && e.endedAt === null;
  const liveByTask = new Set<string>(); for (const e of execs) if (execIsLive(e) && e.taskId !== null) liveByTask.add(e.taskId);

  // ---- freshness of the run table ----
  const newestExecAt = execs.reduce<string | null>((a, e) => maxIso(a, e.endedAt ?? e.startedAt), null);
  const dispatched = tasks.filter((t) => t.status === 'dispatched');
  const newestDispatchedAt = dispatched.reduce<string | null>((a, t) => maxIso(a, t.updatedAt), null);
  let runsStaleReason: string | null = null;
  if (dispatched.length > 0 && newestExecAt === null) runsStaleReason = `${dispatched.length} tasks are dispatched but the run table is empty`;
  else if (dispatched.length > 0 && newestDispatchedAt !== null && newestExecAt !== null && Date.parse(newestExecAt) < Date.parse(newestDispatchedAt) - HOUR)
    runsStaleReason = `latest run ${newestExecAt.slice(0, 10)} is older than the latest dispatched task (${newestDispatchedAt.slice(0, 10)})`;
  else if (newestExecAt !== null && nowMs - Date.parse(newestExecAt) > 3 * 86400000) runsStaleReason = `run table last advanced ${newestExecAt.slice(0, 10)}`;
  const runsStale = runsStaleReason !== null;
  const freshness = (taskList: TaskRec[], execList: ExecRec[]): SnapFreshness => ({
    tasksUpdatedAt: taskList.reduce<string | null>((a, t) => maxIso(a, t.updatedAt), null),
    executionsStartedAt: execList.length > 0 ? execList[0]!.startedAt : null, runsStale, runsStaleReason });

  // ---- reusable aggregations over a set of tasks ----
  const countsOf = (list: TaskRec[]): Counts => { const c: Counts = {}; for (const t of list) bump(c, t.status); return c; };
  const needsOf = (list: TaskRec[]): SnapNeedsAttention => {
    let failed = 0; let blocked = 0; let oldest: TaskRec | null = null;
    for (const t of list) {
      if (!STUCK.has(t.status)) continue;
      if (t.status === 'failed') failed++; else blocked++;
      if (oldest === null || t.updatedAt < oldest.updatedAt || (t.updatedAt === oldest.updatedAt && t.id < oldest.id)) oldest = t;
    }
    const ref2: SnapStuckRef | null = oldest === null ? null : { taskId: oldest.id, title: oldest.title, status: oldest.status, since: oldest.updatedAt, updatedAt: oldest.updatedAt };
    return { failed, blocked, oldest: ref2 };
  };
  const runningOf = (list: TaskRec[], limit: number): { running: SnapRunning[]; source: 'executions' | 'dispatched-tasks' } => {
    const ids = new Set(list.map((t) => t.id));
    if (!runsStale) {
      const out: SnapRunning[] = [];
      for (const e of execs) if (execIsLive(e) && e.taskId !== null && ids.has(e.taskId) && out.length < limit) out.push({ id: e.runId, taskId: e.taskId, modelId: e.modelId, role: e.role, state: e.state, startedAt: e.startedAt });
      return { running: out, source: 'executions' };
    }
    const out: SnapRunning[] = [];
    for (const t of list) if (t.status === 'dispatched' && out.length < limit) out.push({ id: t.id, taskId: t.id, modelId: t.model ?? t.provider ?? '-', role: 'task', state: 'dispatched', startedAt: t.updatedAt });
    return { running: out, source: 'dispatched-tasks' };
  };
  const lastActivityOf = (list: TaskRec[]): string | null => {
    const ids = new Set(list.map((t) => t.id)); let last: string | null = null;
    for (const t of list) last = maxIso(last, t.updatedAt);
    for (const e of execs) if (e.taskId !== null && ids.has(e.taskId)) last = maxIso(last, e.endedAt ?? e.startedAt);
    return last;
  };
  const toSnapTask = (t: TaskRec): SnapTask => ({ id: t.id, title: t.title, status: t.status, priority: t.priority, productId: t.productId, projectId: t.projectId, projectProductId: t.projectProductId, storyId: t.storyId, provider: t.provider, model: t.model, updatedAt: t.updatedAt, orphanProjectId: t.orphanProjectId });
  const stuckOf = (list: TaskRec[], limit: number): SnapStuck[] => {
    const out: SnapStuck[] = [];
    for (const t of list) {
      let reason: SnapStuck['reason'] | null = null;
      if (t.status === 'failed') reason = 'failed'; else if (t.status === 'blocked') reason = 'blocked';
      else if (t.status === 'dispatched' && nowMs - Date.parse(t.updatedAt) > RULES.stuckDispatchedAfterHours * HOUR && !liveByTask.has(t.id)) reason = 'dispatched_no_live_run';
      if (reason === null) continue;
      out.push({ taskId: t.id, title: t.title, status: t.status, reason, projectId: t.projectId, productId: t.productId, since: t.updatedAt, updatedAt: t.updatedAt, ageHours: Math.max(0, Math.round((nowMs - Date.parse(t.updatedAt)) / HOUR)) });
    }
    out.sort((a, b) => (SEVERITY[a.reason] ?? 9) - (SEVERITY[b.reason] ?? 9) || b.since.localeCompare(a.since) || a.taskId.localeCompare(b.taskId));
    return out.slice(0, limit);
  };
  const boundedTasks = (list: TaskRec[]): TaskRec[] => {
    const seen = new Map<string, number>(); const out: TaskRec[] = [];
    for (const t of list) { // list is newest-first
      if (ALWAYS_KEEP.has(t.status)) { out.push(t); continue; }
      const key = `${t.projectId ?? ''}|${t.status}`; const n = seen.get(key) ?? 0;
      if (n < PER_KEY_CLOSED_OR_PROPOSED) { out.push(t); seen.set(key, n + 1); }
    }
    return out;
  };
  const dayKeys: string[] = []; for (let i = DAYS - 1; i >= 0; i--) dayKeys.push(new Date(nowMs - i * 86400000).toISOString().slice(0, 10));
  const activityOf = (taskList: TaskRec[], execList: ExecRec[]): SnapActivity => {
    const tc = new Array<number>(DAYS).fill(0); const es = new Array<number>(DAYS).fill(0);
    for (const t of taskList) if (t.status === 'completed') { const i = dayKeys.indexOf(t.updatedAt.slice(0, 10)); if (i >= 0) tc[i]! += 1; }
    for (const e of execList) { const i = dayKeys.indexOf(e.startedAt.slice(0, 10)); if (i >= 0) es[i]! += 1; }
    return { days: dayKeys, tasksCompleted: tc, executionsStarted: es };
  };
  const execStats = (list: ExecRec[]): { byState: Counts; byModel: Counts } => { const byState: Counts = {}; const byModel: Counts = {}; for (const e of list) { bump(byState, e.state); bump(byModel, e.modelId); } return { byState, byModel }; };
  const toSnapExec = (e: ExecRec): SnapExecution => ({ id: e.runId, taskId: e.taskId, agentId: e.agentId, modelId: e.modelId, role: e.role, state: e.state, outcome: e.outcome, startedAt: e.startedAt, endedAt: e.endedAt, projectId: e.projectId, productId: e.productId });

  // ---- projects (project axis: by link) ----
  const tasksByProject = new Map<string, TaskRec[]>(); const unlinked: TaskRec[] = [];
  for (const t of tasks) { if (t.projectId === null && t.orphanProjectId === null) unlinked.push(t); else if (t.projectId === null) { /* orphaned: reported under `orphaned`, not as unlinked */ } else { const l = tasksByProject.get(t.projectId) ?? []; l.push(t); tasksByProject.set(t.projectId, l); } }
  const projects: SnapProject[] = rows.projects.map((p) => {
    const id = s(p, 'id') ?? ''; const list = tasksByProject.get(id) ?? []; const c = countsOf(list); const needs = needsOf(list); const run = runningOf(list, RUN_LIMIT_GROUP);
    const execC: Counts = {}; for (const e of execs) if (e.projectId === id) bump(execC, e.state);
    const last = lastActivityOf(list);
    return { id, productId: s(p, 'productId'), name: s(p, 'name') ?? id, description: (s(p, 'description') ?? '').slice(0, 400), status: s(p, 'status') ?? 'UNKNOWN',
      prdCount: pPrd.get(id) ?? 0, epicCount: pEpic.get(id) ?? 0, storyCount: pStory.get(id) ?? 0, taskCounts: c, openCounts: openOf(c), executionCounts: execC,
      lastUpdatedAt: maxIso(list.reduce<string | null>((a, t) => maxIso(a, t.updatedAt), null), iso(p.updatedAt)), lastActivityAt: last,
      needsAttention: needs, oldestStuck: needs.oldest, dispatchedTasks: c.dispatched ?? 0, running: run.running, runningSource: run.source };
  }).sort((a, b) => a.id.localeCompare(b.id));

  // ---- products + scopes (product axis: tasks.productId) ----
  const productIds = rows.products.map((r) => s(r, 'id') ?? '').filter((x) => x !== '');
  const tasksByProduct = new Map<string, TaskRec[]>(); for (const id of productIds) tasksByProduct.set(id, []);
  for (const t of tasks) if (t.productId !== null && tasksByProduct.has(t.productId)) tasksByProduct.get(t.productId)!.push(t);
  const execsByProduct = new Map<string, ExecRec[]>(); for (const e of execs) if (e.productId !== null) { const l = execsByProduct.get(e.productId) ?? []; l.push(e); execsByProduct.set(e.productId, l); }

  const products: SnapProduct[] = rows.products.map((r) => {
    const id = s(r, 'id') ?? ''; const list = tasksByProduct.get(id) ?? []; const c = countsOf(list);
    const execC: Counts = {}; for (const e of execsByProduct.get(id) ?? []) bump(execC, e.state);
    return { id, status: s(r, 'status') ?? 'UNKNOWN', repositoryPath: s(r, 'repositoryPath') ?? '', projectCount: projects.filter((p) => p.productId === id).length,
      taskCounts: c, openCounts: openOf(c), executionCounts: execC, lastUpdatedAt: list.reduce<string | null>((a, t) => maxIso(a, t.updatedAt), null),
      foreignProjectTasks: list.filter((t) => t.projectProductId !== null && t.projectProductId !== id).length };
  }).sort((a, b) => a.id.localeCompare(b.id));

  const agentsOf = (id: string): SnapAgent[] => rows.agents.filter((a) => a.productId === id).sort((a, b) => a.name.localeCompare(b.name));
  const scopes: Record<string, SnapScope> = {};
  for (const prod of products) {
    if (prod.status.toLowerCase() === 'disabled') continue;
    const list = tasksByProduct.get(prod.id) ?? []; const own = projects.filter((p) => p.productId === prod.id); const ownIds = new Set(own.map((p) => p.id));
    const pexecs = execsByProduct.get(prod.id) ?? [];
    const group = (kind: SnapGroup['kind'], projectId: string | null, name: string, description: string, gl: TaskRec[]): SnapGroup => {
      const c = countsOf(gl); const run = runningOf(gl, RUN_LIMIT_GROUP);
      return { key: `${kind}:${projectId ?? ''}`, kind, projectId, projectProductId: projectProduct(projectId), name, description, taskCounts: c, openCounts: openOf(c), needsAttention: needsOf(gl),
        lastActivityAt: lastActivityOf(gl), dispatchedTasks: c.dispatched ?? 0, running: run.running, runningSource: run.source };
    };
    const byProj = new Map<string, TaskRec[]>(); const noProj: TaskRec[] = []; const orphanByProj = new Map<string, TaskRec[]>();
    for (const t of list) { if (t.projectId === null && t.orphanProjectId !== null) { const l = orphanByProj.get(t.orphanProjectId) ?? []; l.push(t); orphanByProj.set(t.orphanProjectId, l); } else if (t.projectId === null) noProj.push(t); else { const l = byProj.get(t.projectId) ?? []; l.push(t); byProj.set(t.projectId, l); } }
    const groups: SnapGroup[] = own.map((p) => group('project', p.id, p.name, p.description, byProj.get(p.id) ?? []));
    for (const [pid, gl] of [...byProj.entries()].sort((a, b) => a[0].localeCompare(b[0]))) if (!ownIds.has(pid)) {
      const pr = projects.find((p) => p.id === pid); groups.push(group('foreign-project', pid, pr?.name ?? pid, pr?.description ?? '', gl));
    }
    for (const [mid, gl] of [...orphanByProj.entries()].sort((a, b) => a[0].localeCompare(b[0]))) groups.push(group('orphaned-project', mid, `orphaned: ${mid} (project removed)`, '', gl));
    if (noProj.length > 0) groups.push(group('no-project', null, '(tasks without a project)', '', noProj));
    groups.sort((a, b) => (b.needsAttention.failed + b.needsAttention.blocked) - (a.needsAttention.failed + a.needsAttention.blocked) || total(b.openCounts) - total(a.openCounts) || a.key.localeCompare(b.key));
    const full = opts.sliceProduct === prod.id;
    if (opts.sliceProduct !== undefined && !full) continue;
    const run = runningOf(list, RUN_LIMIT_SCOPE); const tc = countsOf(list); const bounded = full ? list : boundedTasks(list);
    const es = execStats(pexecs);
    scopes[prod.id] = {
      productId: prod.id, status: prod.status, repositoryPath: prod.repositoryPath,
      totals: { projects: own.length, prds: own.reduce((a, p) => a + p.prdCount, 0), epics: own.reduce((a, p) => a + p.epicCount, 0), stories: own.reduce((a, p) => a + p.storyCount, 0),
        tasks: list.length, agents: agentsOf(prod.id).length, executions: pexecs.length, taskCounts: tc },
      openCounts: openOf(tc), needsAttention: needsOf(list), projectIds: own.map((p) => p.id), groups,
      tasks: bounded.map(toSnapTask), tasksTruncated: bounded.length < list.length, tasksComplete: full, attention: stuckOf(list, STUCK_SCOPE_LIMIT),
      running: run.running, runningSource: run.source, executions: { ...es, recent: pexecs.slice(0, RECENT_EXECUTIONS).map(toSnapExec) },
      agents: agentsOf(prod.id), freshness: freshness(list, pexecs), activity: activityOf(list, pexecs),
    };
  }

  // ---- global lists ----
  const unionTasks = new Map<string, SnapTask>(); for (const sc of Object.values(scopes)) for (const t of sc.tasks) unionTasks.set(t.id, t);
  const tasksOut = [...unionTasks.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  const allStuck = stuckOf(tasks, Number.MAX_SAFE_INTEGER);
  const stuck = allStuck.slice(0, STUCK_GLOBAL_LIMIT);
  const unassignedCounts = countsOf(unlinked); const unassignedBy: Record<string, Counts> = {};
  for (const t of unlinked) bump((unassignedBy[t.productId ?? '(none)'] ??= {}), t.status);
  const execByProduct: Record<string, { byState: Counts; byModel: Counts }> = {}; for (const [id, l] of execsByProduct) execByProduct[id] = execStats(l);
  const actByProduct: Record<string, { tasksCompleted: number[]; executionsStarted: number[] }> = {};
  for (const id of productIds) { const a = activityOf(tasksByProduct.get(id) ?? [], execsByProduct.get(id) ?? []); actByProduct[id] = { tasksCompleted: a.tasksCompleted, executionsStarted: a.executionsStarted }; }
  const gAct = activityOf(tasks, execs); const gStats = execStats(execs); const totalCounts = countsOf(tasks);

  // ---- orphaned hierarchy: entities whose project was REMOVED (identity still names it). Separate group, never hidden. ----
  const orphanMap = new Map<string, OrphanGroup>();
  const og = (mid: string): OrphanGroup => { let g = orphanMap.get(mid); if (g === undefined) { g = { missingProjectId: mid, prds: [], epics: [], stories: [], taskCounts: {}, tasks: [], tasksTruncated: false }; orphanMap.set(mid, g); } return g; };
  for (const p of rows.prds) { const pm = ref(p.projectIdentityId); if (isMissing(pm)) og(pm).prds.push({ id: s(p, 'id') ?? '', name: s(p, 'name') ?? s(p, 'id') ?? '', status: s(p, 'status') ?? 'UNKNOWN' }); }
  for (const e of rows.epics) { const em = epicProject.get(s(e, 'id') ?? '') ?? null; if (isMissing(em)) og(em).epics.push({ id: s(e, 'id') ?? '', name: s(e, 'name') ?? s(e, 'id') ?? '', status: s(e, 'status') ?? 'UNKNOWN', prdId: ref(e.prdIdentityId) }); }
  for (const st of rows.stories) { const sm = storyProject.get(s(st, 'id') ?? '') ?? null; if (isMissing(sm)) og(sm).stories.push({ id: s(st, 'id') ?? '', title: s(st, 'title') ?? s(st, 'id') ?? '', status: s(st, 'status') ?? 'UNKNOWN', epicId: ref(st.epicIdentityId) }); }
  for (const t of tasks) if (t.orphanProjectId !== null) { const g = og(t.orphanProjectId); bump(g.taskCounts, t.status); if (g.tasks.length < 200) g.tasks.push(toSnapTask(t)); else g.tasksTruncated = true; }
  const orphanGroups = [...orphanMap.values()].sort((a, b) => a.missingProjectId.localeCompare(b.missingProjectId));
  for (const g of orphanGroups) { g.prds.sort((a, b) => a.id.localeCompare(b.id)); g.epics.sort((a, b) => a.id.localeCompare(b.id)); g.stories.sort((a, b) => a.id.localeCompare(b.id)); }
  const orphaned: SnapOrphaned = { groups: orphanGroups, totals: { groups: orphanGroups.length, prds: orphanGroups.reduce((a, g) => a + g.prds.length, 0), epics: orphanGroups.reduce((a, g) => a + g.epics.length, 0), stories: orphanGroups.reduce((a, g) => a + g.stories.length, 0), tasks: orphanGroups.reduce((a, g) => a + total(g.taskCounts), 0) } };

  // ---- core overview ----
  const coreProducts: CoreProduct[] = products.map((p) => {
    const c = p.taskCounts; const n = total(c); const denom = n - (c.abandoned ?? 0) - (c.cancelled ?? 0); const failed = c.failed ?? 0; const blocked = c.blocked ?? 0;
    const sc = scopes[p.id];
    return { id: p.id, status: p.status, projects: p.projectCount, tasks: n, taskCounts: c, openCounts: p.openCounts, failed, blocked, dispatched: c.dispatched ?? 0, ready: c.ready ?? 0,
      progressPct: n === 0 ? null : denom <= 0 ? 0 : Math.round(((c.completed ?? 0) / denom) * 100),
      health: (n === 0 ? 'idle' : failed > 0 ? 'bad' : blocked > 0 ? 'warn' : 'ok') as CoreProduct['health'],
      lastActivityAt: sc === undefined ? p.lastUpdatedAt : lastActivityOf(tasksByProduct.get(p.id) ?? []), runs: total(p.executionCounts), runningNow: sc?.running.length ?? 0, oldestStuck: sc?.needsAttention.oldest ?? null };
  }).sort((a, b) => (b.failed + b.blocked) - (a.failed + a.blocked) || b.tasks - a.tasks || a.id.localeCompare(b.id));
  const decisions: SnapDecision[] | null = rows.decisions === null ? null : rows.decisions.map((d) => ({ id: d.id, title: d.title, productId: d.productId ?? d.product ?? null, ask: d.ask, recommended: d.recommended,
    since: /^\d{4}-\d{2}-\d{2}$/.test(d.since) ? `${d.since}T00:00:00.000Z` : d.since, urgency: d.urgency }))
    .sort((a, b) => ({ high: 0, normal: 1, low: 2 }[a.urgency] - { high: 0, normal: 1, low: 2 }[b.urgency]) || a.since.localeCompare(b.since));
  const warnings: SnapWarning[] = [];
  if (runsStale) warnings.push({ code: 'runs_stale', text: `run table is stale: ${runsStaleReason}`, productId: null });
  for (const cp of coreProducts) if (cp.health === 'idle') warnings.push({ code: 'product_without_tasks', text: `no tasks in the Store for ${cp.id}`, productId: cp.id });
  if (unlinked.length > 0) warnings.push({ code: 'unlinked_tasks', text: `${unlinked.length} tasks are not linked to any project (${unassignedCounts.failed ?? 0} failed)`, productId: null });
  if (orphanGroups.length > 0) warnings.push({ code: 'orphaned_hierarchy', text: `${orphaned.totals.prds} PRDs, ${orphaned.totals.epics} epics, ${orphaned.totals.stories} stories, ${orphaned.totals.tasks} tasks point at removed projects (${orphanGroups.map((g) => g.missingProjectId).join(', ')})`, productId: null });
  const foreignTotal = products.reduce((a, p) => a + p.foreignProjectTasks, 0);
  if (foreignTotal > 0) warnings.push({ code: 'foreign_project_tasks', text: `${foreignTotal} tasks live in a project of another product`, productId: null });
  if (decisions === null) warnings.push({ code: 'decisions_no_source', text: 'owner decisions: no source (observe snapshot --decisions FILE)', productId: null });
  warnings.push({ code: 'budgets_no_source', text: 'budgets: no source in the Store yet', productId: null });
  warnings.push({ code: 'usage_pending', text: 'usage/cost: pending source (ea_* views read the event log; an event-free cached aggregate awaits owner approval)', productId: null });
  for (const t of rows.truncatedReads) warnings.push({ code: 'read_truncated', text: `read of ${t} hit the row limit: counts may be short`, productId: null });

  return {
    schema: SNAPSHOT_SCHEMA, schemaMinor: SNAPSHOT_MINOR, generatedAt,
    source: { ...rows.source, buildMs: rows.buildMs, truncatedReads: rows.truncatedReads }, rules: RULES,
    totals: { products: products.length, projects: projects.length, prds: rows.prds.length, epics: rows.epics.length, stories: rows.stories.length, tasks: rows.tasks.length,
      agents: rows.agents.length, executions: rows.executions.length, taskCounts: totalCounts },
    products, projects, unassigned: { taskCounts: unassignedCounts, byProduct: unassignedBy },
    tasks: tasksOut, tasksTruncated: tasksOut.length < tasks.length, attention: stuck,
    agents: [...rows.agents].sort((a, b) => a.name.localeCompare(b.name)),
    executions: { ...gStats, recent: execs.slice(0, RECENT_EXECUTIONS).map(toSnapExec), byProduct: execByProduct },
    freshness: freshness(tasks, execs), activity: { ...gAct, byProduct: actByProduct },
    core: { products: coreProducts, stuck, ownerDecisions: decisions, budgets: null, warnings,
      totals: { products: coreProducts.length, stuck: allStuck.length, decisions: decisions === null ? null : decisions.length, worstBudgetPct: null },
      sources: { decisions: decisions === null ? 'none' : 'file', budgets: 'none' } },
    slice: opts.sliceProduct ?? null,
    orphaned,
    scopes,
  };
}
