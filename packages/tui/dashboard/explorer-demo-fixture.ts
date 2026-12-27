// packages/tui/dashboard/explorer-demo-fixture.ts — a static, self-contained fixture for
// `observe dashboard --demo --view ... --select ...` (and the interactive demo loop in
// demo.ts): the SAME v2 explorer tree/card UI the live Store-backed path renders, but with
// every value hard-coded here — ZERO Store/kysely/pg imports, transitively (verified by
// demo.test.ts's static import-graph scan, same guarantee as demo-fixture.ts's v1 sibling).
//
// Every value in this file is synthetic. `mock: true` is set on every EntityCardFields so
// the renderer's own "· mock" tagging kicks in everywhere — a demo card must never look
// indistinguishable from a real one (the same rule ZENER_MOCK_DETAILS=1 follows against a
// real Store). This is intentionally a STRUCTURAL COPY of entity-detail.ts's rollup logic
// (statusCounts/collectTaskNodes/childStatusCountsFor/levelStatsFor), not an import of it —
// importing entity-detail.ts would drag its `Kysely<Database>` value imports into this
// module's closure and defeat the zero-Store guarantee demo.test.ts enforces.

import type {
  AgentsDetail, AgentTraceEntry, DependencyTarget, EntityCardFields, EntityChildSummary, ExplorerTree, ExplorerView,
  LabeledStatusCounts, LevelStats, OverviewDetail, Progress, TaskCardFields,
  TaskDependencyRow, TreeNode, UsageDetail,
} from './explorer-types.ts';
import type { EventRow, UsageByModel, UsageSummary } from './types.ts';

const NOW = '2026-09-26T19:30:00.000Z';

function task(id: string, title: string, status: string): TreeNode {
  return { kind: 'task', id, name: title, status, progress: { done: status === 'completed' ? 1 : 0, total: 1 }, children: [] };
}

function rollup(kind: TreeNode['kind'], id: string, name: string, status: string, children: readonly TreeNode[]): TreeNode {
  const tasks = children.length === 0 ? [] : children.flatMap(collectTasks);
  const done = tasks.filter((t) => t.status === 'completed').length;
  return { kind, id, name, status, progress: { done, total: tasks.length }, children };
}

function collectTasks(node: TreeNode): TreeNode[] {
  return node.kind === 'task' ? [node] : node.children.flatMap(collectTasks);
}

// --- MVP work packages PRD: 7 epics, mostly single-task, matching the live seed shape ---
const MVP_EPICS: TreeNode[] = [
  rollup('epic', 'A1', 'A1: wave terminal events task_id (US014-T37)', 'completed', [task('A1-T1', 'wave terminal events task_id', 'completed')]),
  rollup('epic', 'A2', 'A2: singleton guard fail-closed (US014-T38)', 'completed', [task('A2-T1', 'singleton guard fail-closed', 'completed')]),
  rollup('epic', 'A3', 'A3: capability policy on launch path (US014-T39)', 'dispatched', [task('A3-T1', 'capability policy on launch path', 'dispatched')]),
  rollup('epic', 'A4', 'A4: runs/sessions caller scope (US014-T40)', 'completed', [task('A4-T1', 'runs/sessions caller scope', 'completed')]),
  rollup('epic', 'A5', 'A5: task_id ambiguity (US014-T41)', 'dispatched', [task('A5-T1', 'task_id ambiguity', 'dispatched')]),
  rollup('epic', 'A6', 'A6: mailbox delivery proof (US014-T42)', 'completed', [task('A6-T1', 'mailbox delivery proof', 'completed')]),
  rollup('epic', 'A7', 'A7: watchdog cutover (US014-T43)', 'ready', [task('A7-T1', 'watchdog cutover', 'ready')]),
];

// --- Pages drill-down dashboard PRD: 3 phases, matching the live seed shape ---
const PAGES_EPICS: TreeNode[] = [
  rollup('epic', 'PH1', 'Phase 1: page registry + plain-layer rendering', 'completed', [task('PH1-T1', 'page registry + plain-layer rendering', 'completed')]),
  rollup('epic', 'PH2', 'Phase 2: rollups + evidence classes', 'completed', [task('PH2-T1', 'rollups + evidence classes', 'completed')]),
  rollup('epic', 'PH3', 'Phase 3: wake-mechanism fix', 'dispatched', [task('PH3-T1', 'wake-mechanism fix', 'dispatched')]),
];

const MVP_PRD = rollup('prd', 'mvp-packages', 'MVP work packages (D-MVP-001)', 'DRAFT', MVP_EPICS);
const PAGES_PRD = rollup('prd', 'pages-tui', 'Pages drill-down dashboard (D-PAGES-001)', 'DRAFT', PAGES_EPICS);
const PROJECT = rollup('project', 'zener', 'Zener Harness', 'ACTIVE', [MVP_PRD, PAGES_PRD]);

export const DEMO_TREE: ExplorerTree = { roots: [PROJECT], unassignedTaskCount: 0 };

// --- descriptions / PRD intent blocks / task fields, keyed by id — the "showEntity row" a
// real Store read would return, hard-coded here instead. ---
const DESCRIPTIONS: Readonly<Record<string, string>> = {
  'zener': 'The coordination/observability layer over agent harnesses — orchestrator, mailbox, taskmgr tree, and this dashboard.',
  'A1': 'Wave-scoped terminal events must carry a task_id so the dashboard can attribute them without guessing.',
  'A2': 'The singleton orchestrator guard must fail closed when the Store claim is stale but no live pane holds it.',
  'A3': 'Capability policy must be enforced on every launch path, not only the primary one.',
  'A5': 'Two tasks in the same wave can share a task_id prefix — the disambiguation rule must be unambiguous.',
};
const PRD_BLOCKS: Readonly<Record<string, readonly { label: string; value: string; list: boolean }[]>> = {
  'mvp-packages': [
    { label: 'Problem', value: 'Work packages for the MVP cutover are scattered across ad-hoc notes with no shared tree.', list: false },
    { label: 'Solution', value: 'One PRD, seven epics, one task each — seeded into the real taskmgr tree via the planning CLI.', list: false },
    { label: 'Success Criteria', value: 'All 7 epics reach completed\nDashboard shows the tree end to end\nNo fabricated data anywhere', list: true },
    { label: 'Out of Scope', value: 'Cost binding (separate lane)\nEpic-level dependency edges (task-level only, lifted)', list: true },
  ],
  'pages-tui': [
    { label: 'Problem', value: 'The dashboard needed a drill-down page model, not a single flat view.', list: false },
    { label: 'Solution', value: 'Page registry + plain-layer rendering + rollups, delivered in 3 phases.', list: false },
    { label: 'Success Criteria', value: 'Phase 1-3 land\n39/39 plus 2168 tests pass\nWake mechanism fixed', list: true },
    { label: 'Out of Scope', value: 'pi-tui migration (separate prototype track)', list: true },
  ],
};
// Note: a couple of plausible real-shaped
// task-to-task edges (task_id-ambiguity work naturally gates on the wave-events task,
// watchdog cutover naturally gates on both task_id ambiguity and the still-dispatched
// capability-policy task, showing a NON-completed, colored-differently target too).
const DEMO_TASK_DEPS: Readonly<Record<string, readonly { id: string; kind: string }[]>> = {
  'A5-T1': [{ id: 'A1-T1', kind: 'ordinary' }],
  'A7-T1': [{ id: 'A5-T1', kind: 'ordinary' }, { id: 'A3-T1', kind: 'contract' }],
};
function resolveTaskDep(id: string, kind: string): TaskDependencyRow {
  const target = [...MVP_EPICS, ...PAGES_EPICS].map((e) => e.children[0]!).find((tt) => tt.id === id);
  return { dependsOnTaskId: id, kind, name: target?.name ?? '(unknown task)', status: target?.status ?? 'unknown' };
}

const TASK_CARDS: Readonly<Record<string, TaskCardFields>> = Object.fromEntries(
  [...MVP_EPICS, ...PAGES_EPICS].map((epic) => {
    const t = epic.children[0]!;
    const card: TaskCardFields = {
      id: t.id, title: t.name, status: t.status, priority: 2,
      requiredProvider: 'zai-coding-cn', requiredModel: 'glm-5.3-flash', requiredThinking: 'low',
      checkCommand: 'npx jest packages/tui/dashboard/', reversibility: 'safe', estimatedCost: null,
      taskCardPath: null, content: null, storyId: null,
      dependsOn: (DEMO_TASK_DEPS[t.id] ?? []).map((d) => resolveTaskDep(d.id, d.kind)),
      statusHistory: [
        { recordedAt: NOW, fromStatus: 'ready', toStatus: t.status, actor: 'demo-fixture' },
      ],
      costUsd: t.status === 'completed' ? 2.5 : null,
      byModel: t.status === 'completed'
        ? [{ provider: 'zai-coding-cn', model: 'glm-5.3-flash', tokens: 180_000, tokensClass: 'EXACT' as const, costUsd: 2.5, costClass: 'EXACT' as const }]
        : [],
      agents: t.status === 'dispatched' ? [{
        runId: `R-DEMO-${t.id}`, taskId: t.id, taskTitle: null, role: 'leaf', agentId: 'zai-coding-cn-1',
        provider: null, model: 'glm-5.3-flash', state: 'started', attempt: 1, paneId: 'wB:p2',
        startedAt: '2026-09-26T19:26:00.000Z', endedAt: null, outcome: null, costUsd: null,
        trace: [
          { recordedAt: '2026-09-26T19:26:00.000Z', eventType: 'child_admitted', runId: `R-DEMO-${t.id}`, summary: 'child admitted' },
          { recordedAt: '2026-09-26T19:26:15.000Z', eventType: 'child_started', runId: `R-DEMO-${t.id}`, summary: 'child started' },
        ],
      }] : [],
      meta: { created: '2026-09-20T09:00:00.000Z', updated: NOW },
      mock: true,
    };
    return [t.id, card];
  }),
);

// --- structural copies of entity-detail.ts's pure rollup helpers (see file header) ---
function statusCounts(nodes: readonly TreeNode[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const n of nodes) counts[n.status] = (counts[n.status] ?? 0) + 1;
  return counts;
}
const KIND_PLURAL: Readonly<Record<TreeNode['kind'], string>> = {
  project: 'Products', prd: 'PRDs', epic: 'Epics', story: 'Stories', task: 'Tasks',
};
function childStatusCountsFor(node: TreeNode): LabeledStatusCounts | null {
  if (node.children.length === 0) return null;
  const kinds = [...new Set(node.children.map((c) => c.kind))];
  if (kinds.length === 1 && kinds[0] === 'task') return null;
  return { label: kinds.map((k) => KIND_PLURAL[k]).join('/'), counts: statusCounts(node.children) };
}
const EMPTY_USAGE: UsageSummary = {
  usageEvents: 0, groups: 0, qualifiers: { EXACT: 0, APPROXIMATE: 0, UNKNOWN: 0 }, unobservableCount: 0, modelCoverage: [], byModel: [],
};
// Owner req 2026-09-26 (demo/mock parity with ZENER_MOCK_DETAILS=1): a per-provider/model $
// breakdown, grouped, tagged mock by the renderer's own "· mock" suffix (via entity.mock).
const DEMO_BY_MODEL: UsageSummary['byModel'] = [
  { provider: 'zai-coding-cn', model: 'glm-5.3-flash', tokens: 812345, tokensClass: 'APPROXIMATE', costUsd: 12.4821, costClass: 'APPROXIMATE' },
  { provider: 'openai-codex', model: 'gpt-5.6-luna', tokens: 340210, tokensClass: 'APPROXIMATE', costUsd: 10.9032, costClass: 'APPROXIMATE' },
  { provider: 'anthropic', model: 'claude-sonnet-5', tokens: 96420, tokensClass: 'EXACT', costUsd: 6.7517, costClass: 'EXACT' },
  { provider: 'anthropic', model: 'claude-sonnet-4-6', tokens: 88012, tokensClass: 'EXACT', costUsd: 7.0000, costClass: 'EXACT' },
  { provider: 'anthropic', model: 'claude-haiku-4-5', tokens: 41207, tokensClass: 'EXACT', costUsd: 5.0000, costClass: 'EXACT' },
];
const DEMO_AGENTS: AgentTraceEntry[] = [
  {
    runId: 'ORCH-DEMO-0001', taskId: null, taskTitle: null, role: 'orchestrator', agentId: 'openai-codex-1',
    provider: 'openai-codex', model: 'gpt-5.6-terra', state: 'running', attempt: null, paneId: 'wB:p1',
    startedAt: '2026-09-26T18:43:00.000Z', endedAt: null, outcome: null, costUsd: null,
    trace: [
      { recordedAt: '2026-09-26T18:43:00.000Z', eventType: 'run_start', runId: 'ORCH-DEMO-0001', summary: 'run started (role orchestrator, openai-codex/gpt-5.6-terra)' },
      { recordedAt: '2026-09-26T18:44:10.000Z', eventType: 'child_admitted', runId: 'ORCH-DEMO-0001', summary: 'dispatched task A3-T1 to zai-coding-cn-1 (zai-coding-cn/glm-5.3-flash)' },
    ],
  },
  {
    runId: 'R-DEMO-A3-T1', taskId: 'A3-T1', taskTitle: 'capability policy on launch path', role: 'leaf', agentId: 'zai-coding-cn-1',
    provider: null, model: 'glm-5.3-flash', state: 'started', attempt: 1, paneId: 'wB:p2',
    startedAt: '2026-09-26T18:44:20.000Z', endedAt: null, outcome: null, costUsd: null,
    trace: [
      { recordedAt: '2026-09-26T18:44:20.000Z', eventType: 'child_admitted', runId: 'R-DEMO-A3-T1', summary: 'child admitted' },
      { recordedAt: '2026-09-26T18:44:35.000Z', eventType: 'child_started', runId: 'R-DEMO-A3-T1', summary: 'child started' },
    ],
  },
  {
    runId: 'R-DEMO-A5-T1', taskId: 'A5-T1', taskTitle: 'task_id ambiguity', role: 'leaf', agentId: 'openai-codex-2',
    provider: null, model: 'gpt-5.6-luna', state: 'started', attempt: 1, paneId: 'wB:p3',
    startedAt: '2026-09-26T19:26:00.000Z', endedAt: null, outcome: null, costUsd: 1.9032,
    trace: [
      { recordedAt: '2026-09-26T19:26:00.000Z', eventType: 'child_admitted', runId: 'R-DEMO-A5-T1', summary: 'child admitted' },
      { recordedAt: '2026-09-26T19:26:15.000Z', eventType: 'child_started', runId: 'R-DEMO-A5-T1', summary: 'child started' },
    ],
  },
];

// Note: levelStats used to
// pair a populated DEMO_BY_MODEL with a hardcoded EMPTY_USAGE (all-zero qualifier
// counts) — internally inconsistent, and the exact reason the newly-rendered USAGE
// panel showed "no usage events recorded yet" even on an epic with real byModel rows.
// Same derivation rule childSummary already uses (own tasks -> counts), just scoped
// over the WHOLE node's descendant tasks instead of one child's.
function levelStats(node: TreeNode): LevelStats {
  const tasks = collectTasks(node);
  const latestEvents: EventRow[] = tasks.slice(0, 3).map((t) => ({
    recordedAt: NOW, eventType: 'task_state_changed', runId: undefined, summary: `${t.name} -> ${t.status}`,
  }));
  const completedTasks = tasks.filter((t) => t.status === 'completed');
  const dispatchedTasks = tasks.filter((t) => t.status === 'dispatched');
  const exact = completedTasks.length * 2;
  const approximate = dispatchedTasks.length;
  const unknown = tasks.some((t) => t.id === 'A3-T1' || t.id === 'PH3-T1') ? 1 : 0;
  const usageEvents = exact + approximate + unknown;
  return {
    taskStatusCounts: statusCounts(tasks),
    childStatusCounts: childStatusCountsFor(node),
    progress: node.progress,
    usage: {
      usageEvents, groups: completedTasks.length + dispatchedTasks.length,
      qualifiers: { EXACT: exact, APPROXIMATE: approximate, UNKNOWN: unknown },
      unobservableCount: 0,
      modelCoverage: usageEvents > 0 ? [...new Set(DEMO_BY_MODEL.map((m) => `${m.provider}/${m.model}`))] : [],
      byModel: usageEvents > 0 ? DEMO_BY_MODEL : [],
    },
    latestEvents,
  };
}

function childSummary(c: TreeNode): EntityChildSummary {
  const tasks = collectTasks(c);
  const active = tasks.some((t) => t.status === 'dispatched');
  // Non-zero demo usage per child, derived deterministically from its own tasks so the
  // numbers vary — never a fabricated flat 0. A completed task contributes 2 EXACT usage
  // events (its own run reported cleanly); a dispatched task contributes 1 APPROXIMATE
  // event (still in flight, cost not settled yet); A3/PH3 additionally get 1 UNKNOWN each
  // — a deliberately-shown example of "provider didn't report this one", the real-world
  // case the UNKNOWN class exists for.
  const exact = tasks.filter((t) => t.status === 'completed').length * 2;
  const approximate = tasks.filter((t) => t.status === 'dispatched').length;
  const unknown = c.id === 'A3' || c.id === 'PH3' ? 1 : 0;
  return {
    kind: c.kind, id: c.id, name: c.name, status: c.status, done: c.progress.done, total: c.progress.total, active,
    usage: { events: exact + approximate + unknown, exact, approximate, unknown },
  };
}

/** Finds `node` (by kind+id) anywhere under the demo tree's roots — mirrors tree.ts's
 * findNode without importing it (that file also carries a Kysely value import). */
export function demoFindNode(kind: TreeNode['kind'], id: string): TreeNode | undefined {
  function walk(n: TreeNode): TreeNode | undefined {
    if (n.kind === kind && n.id === id) return n;
    for (const c of n.children) { const r = walk(c); if (r) return r; }
    return undefined;
  }
  for (const root of DEMO_TREE.roots) { const r = walk(root); if (r) return r; }
  return undefined;
}

// Real status pulled from the actual epic node (never a hardcoded guess parallel to it) —
// same "derive, don't duplicate" discipline as childSummary/ownCost above.
function depTarget(epicId: string): DependencyTarget {
  const node = demoFindNode('epic', epicId);
  return { id: epicId, name: epicId, status: node?.status ?? 'unknown', externalProject: null };
}

export function demoOverviewDetail(node: TreeNode): OverviewDetail {
  if (node.kind === 'task') {
    const card = TASK_CARDS[node.id];
    if (card === undefined) return { kind: 'level', stats: levelStats(node) };
    return { kind: 'task', card };
  }
  const stats = levelStats(node);
  // Per-entity cost, same discipline as childSummary above: derived from THIS node's own
  // descendant tasks (2.5 per completed task, matching TASK_CARDS' own per-task costUsd
  // rule) so different entities show different numbers — never the flat DEMO_COST
  // constant repeated on every card (that was the exact real-mode bug this mirrors).
  const ownCost = collectTasks(node).filter((t) => t.status === 'completed').length * 2.5;
  const entity: EntityCardFields = {
    kind: node.kind, id: node.id, title: node.name, status: node.status,
    description: DESCRIPTIONS[node.id] ?? null,
    children: node.children.map(childSummary),
    dependencies: node.kind === 'prd' ? {
      'A7': ['A1', 'A2', 'A3', 'A4', 'A5', 'A6'].map((id) => depTarget(id)),
      'A5': [depTarget('A1')],
    } : {},
    dependenciesMock: true,
    costUsd: ownCost,
    agents: DEMO_AGENTS,
    meta: { created: '2026-09-20T09:00:00.000Z', updated: NOW, actor: 'demo-fixture' },
    blocks: PRD_BLOCKS[node.id] ?? [],
  };
  return { kind: 'entity', entity, stats };
}

export function demoUsageDetail(node: TreeNode): UsageDetail {
  const tasks = collectTasks(node);
  return {
    summary: { ...EMPTY_USAGE, byModel: DEMO_BY_MODEL },
    perTask: tasks.map((t) => ({ taskId: t.id, taskName: t.name, usageEvents: t.status === 'completed' ? 3 : 0 })),
  };
}

function demoAgentsDetail(node: TreeNode): AgentsDetail {
  if (node.kind === 'task') return { kind: 'agents', agents: TASK_CARDS[node.id]?.agents ?? [] };
  return { kind: 'agents', agents: DEMO_AGENTS };
}

export function demoDetail(node: TreeNode, view: ExplorerView): OverviewDetail | UsageDetail | AgentsDetail {
  if (view === 'overview') return demoOverviewDetail(node);
  if (view === 'usage') return demoUsageDetail(node);
  return demoAgentsDetail(node);
}

export const DEMO_GENERATED_AT = NOW;
