// cli/commands/observe/dashboard/tree.ts — builds the explorer's persistent left tree
// (project -> epic -> story -> task) from taskmgr's existing read layer. Reuses listEntity
// (owner instruction: no second SQL path for rows this dashboard already has readers for).
// Fetching is separated from building (fetchTreeRows vs buildTree) so buildTree stays a pure
// function testable without a database.

import type { Kysely } from 'kysely';
import type { Database } from '../../../src/store/index.ts';
import { listEntity } from '../../../src/gateway/taskmgr/read-entity.ts';
import { isTerminalEntityStatus } from '../../../src/gateway/taskmgr/transition-entity.ts';
import type { ExplorerTree, Progress, TreeNode, TreeRows, FlatTreeRow } from './types.ts';

const LIST_LIMIT = 500;

// epics.projectIdentityId / stories.projectIdentityId / stories.epicIdentityId /
// tasks.storyIdentityId are NOT the parent's own `id` — they are bigint foreign keys into
// `identity_values` (dimension/presence/value -> a synthetic identity id; see identity.ts's
// header), resolved at write time by identityId(). Confirmed against a live disposable
// schema while building this: `identity_values` is never written by ANY code path in this
// repo (createEntity/transitionTask are the only two writers of the entities themselves, and
// neither inserts an identity_values row) — so identityId() always returns null and every
// `create --project-id`/`--epic-id`/`--story-id`/`--prd-id` parent-linking flag fails with
// PARENT_NOT_FOUND today. That is a taskmgr write-path bug, out of scope for this read-only
// dashboard to fix — flagged separately. This resolver reads identity_values defensively so
// the tree is CORRECT once that bug is fixed (and a no-op today, since the map is always
// empty against real data): a *IdentityId value that doesn't resolve is left null, so the
// row surfaces as unlinked rather than silently or incorrectly matched.
export async function fetchIdentityMap(kdb: Kysely<Database>): Promise<Map<string, string>> {
  try {
    const rows = await kdb.selectFrom('identity_values').select(['id', 'value']).where('presence', '=', 'SUPPLIED').execute();
    const map = new Map<string, string>();
    for (const row of rows) if (row.value !== null) map.set(String(row.id), row.value);
    return map;
  } catch {
    // identity_values may not exist under the active search_path in some deployments; an
    // empty map degrades to "every *IdentityId is unresolved", never a thrown StoreUnavailable
    // for what is, today, a universally-empty table anyway.
    return new Map();
  }
}

function resolveRef(map: ReadonlyMap<string, string>, value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return map.get(value) ?? null;
}

/** Rewrites each row's `*IdentityId` fields from raw identity bigints to the resolved parent
 * business id (or `null` when unresolved) — so buildTree() can stay pure and keep comparing
 * FK fields to `id` by plain equality. */
function resolveTreeRowIdentities(rows: TreeRows, map: ReadonlyMap<string, string>): TreeRows {
  return {
    projects: rows.projects,
    prds: rows.prds.map((p) => ({ ...p, projectIdentityId: resolveRef(map, p.projectIdentityId) })),
    epics: rows.epics.map((e) => ({
      ...e, projectIdentityId: resolveRef(map, e.projectIdentityId), prdIdentityId: resolveRef(map, e.prdIdentityId),
    })),
    stories: rows.stories.map((s) => ({
      ...s, projectIdentityId: resolveRef(map, s.projectIdentityId), epicIdentityId: resolveRef(map, s.epicIdentityId),
    })),
    tasks: rows.tasks.map((t) => ({ ...t, storyIdentityId: resolveRef(map, t.storyIdentityId) })),
  };
}


function str(row: Record<string, unknown>, key: string): string {
  const v = row[key];
  return typeof v === 'string' ? v : 'UNKNOWN';
}
function nullableStr(row: Record<string, unknown>, key: string): string | null {
  const v = row[key];
  return typeof v === 'string' ? v : null;
}

// taskmgr's real `tasks.status` edge graph (src/gateway/taskmgr/transition-task.ts's EDGES)
// terminates at 'completed' (success) or 'failed'/'abandoned' — there is no literal
// 'verified' status in that graph. 'completed' is the domain's "done" terminus and is what
// this dashboard's progress bars/semantic-green rule count as done.
const DONE_STATUSES = new Set(['completed']);

/** Rework lanes (fix/retry tasks such as `X-fix`, `X-fix2`, `X-r3`) are excluded from the
 * milestone done/total and surfaced separately as `rework`. */
const REWORK_ID = /-(fix[0-9]*|r[0-9]+)$/;
export function isReworkTaskId(id: string): boolean {
  return REWORK_ID.test(id);
}

/** Task statuses that are final (taskmgr EDGES terminus): `completed` or `failed`/`abandoned`. */
const TERMINAL_TASK_STATUSES = new Set(['completed', 'failed', 'abandoned', 'cancelled']);

interface CountedTask { readonly id: string; readonly status: string }

function taskProgress(tasks: readonly CountedTask[]): Progress {
  const milestone = tasks.filter((t) => !isReworkTaskId(t.id));
  const rework = tasks.length - milestone.length;
  const base = { done: milestone.filter((t) => DONE_STATUSES.has(t.status)).length, total: milestone.length };
  return rework > 0 ? { ...base, rework } : base;
}

export async function fetchTreeRows(kdb: Kysely<Database>): Promise<TreeRows> {
  const [projects, prds, epics, stories, tasks, identityMap] = await Promise.all([
    listEntity(kdb, 'project', {}, LIST_LIMIT),
    listEntity(kdb, 'prd', {}, LIST_LIMIT),
    listEntity(kdb, 'epic', {}, LIST_LIMIT),
    listEntity(kdb, 'story', {}, LIST_LIMIT),
    listEntity(kdb, 'task', {}, LIST_LIMIT),
    fetchIdentityMap(kdb),
  ]);
  return resolveTreeRowIdentities({ projects, prds, epics, stories, tasks }, identityMap);
}

/** Pure: turns the flat row sets into the persistent tree. Terminal hierarchy rows are
 * omitted by default; the dashboard's history toggle requests them explicitly. */
export function buildTree(rows: TreeRows, options: { readonly showTerminal?: boolean } = {}): ExplorerTree {
  const tasksByStory = new Map<string, Record<string, unknown>[]>();
  let unassignedTaskCount = 0;
  for (const t of rows.tasks) {
    const storyId = nullableStr(t, 'storyIdentityId');
    if (storyId === null) { unassignedTaskCount += 1; continue; }
    const list = tasksByStory.get(storyId) ?? [];
    list.push(t);
    tasksByStory.set(storyId, list);
  }

  const storiesByEpic = new Map<string, Record<string, unknown>[]>();
  const storiesWithoutEpicByProject = new Map<string, Record<string, unknown>[]>();
  for (const s of rows.stories) {
    const epicId = nullableStr(s, 'epicIdentityId');
    if (epicId !== null) {
      const list = storiesByEpic.get(epicId) ?? [];
      list.push(s);
      storiesByEpic.set(epicId, list);
    } else {
      // No-epic stories are never floating roots: keep them under an explicit,
      // labelled project group so the missing hierarchy link remains visible.
      const projectId = nullableStr(s, 'projectIdentityId') ?? '';
      const list = storiesWithoutEpicByProject.get(projectId) ?? [];
      list.push(s);
      storiesWithoutEpicByProject.set(projectId, list);
    }
  }

  const epicsByPrd = new Map<string, Record<string, unknown>[]>();
  const epicsByProject = new Map<string, Record<string, unknown>[]>();
  for (const e of rows.epics) {
    const prdId = nullableStr(e, 'prdIdentityId');
    if (prdId !== null) {
      const list = epicsByPrd.get(prdId) ?? [];
      list.push(e);
      epicsByPrd.set(prdId, list);
    } else {
      const projectId = nullableStr(e, 'projectIdentityId') ?? '';
      const list = epicsByProject.get(projectId) ?? [];
      list.push(e);
      epicsByProject.set(projectId, list);
    }
  }

  const prdsByProject = new Map<string, Record<string, unknown>[]>();
  for (const p of rows.prds ?? []) {
    const projectId = nullableStr(p, 'projectIdentityId') ?? '';
    const list = prdsByProject.get(projectId) ?? [];
    list.push(p);
    prdsByProject.set(projectId, list);
  }

  // Every builder returns the node (children already limited to what is rendered) plus the
  // tasks that count toward ancestor progress. Progress is computed from ALL linked
  // descendants — including hidden terminal nodes — but never from entities linked elsewhere.
  // A hidden (terminal, default-view) story/epic/prd contributes only its finished tasks
  // (completed/failed/abandoned): its still-open tasks are stale leftovers that nobody can act
  // on in the live view and must not inflate the live denominator.
  const showTerminal = options.showTerminal === true;
  const isHidden = (kind: string, row: Record<string, unknown>): boolean =>
    !showTerminal && isTerminalEntityStatus(kind, str(row, 'status'));
  interface Built { readonly node: TreeNode; readonly counted: readonly CountedTask[] }
  const keep = (hidden: boolean, counted: readonly CountedTask[]): readonly CountedTask[] =>
    hidden ? counted.filter((t) => TERMINAL_TASK_STATUSES.has(t.status)) : counted;

  function buildTaskNode(t: Record<string, unknown>): TreeNode {
    return { kind: 'task', id: str(t, 'id'), name: str(t, 'title'), status: str(t, 'status'), progress: { done: 0, total: 0 }, children: [] };
  }
  function buildStoryNode(s: Record<string, unknown>, hiddenAbove: boolean): Built {
    const sTasks = tasksByStory.get(str(s, 'id')) ?? [];
    const counted = keep(hiddenAbove || isHidden('story', s), sTasks.map((t) => ({ id: str(t, 'id'), status: str(t, 'status') })));
    return {
      node: {
        kind: 'story', id: str(s, 'id'), name: str(s, 'title'), status: str(s, 'status'),
        progress: taskProgress(counted), children: sTasks.map(buildTaskNode),
      },
      counted,
    };
  }
  function buildEpicNode(e: Record<string, unknown>, hiddenAbove: boolean): Built {
    const hidden = hiddenAbove || isHidden('epic', e);
    const stories = (storiesByEpic.get(str(e, 'id')) ?? []).map((s) => ({ row: s, built: buildStoryNode(s, hidden) }));
    const counted = stories.flatMap((s) => s.built.counted);
    return {
      node: {
        kind: 'epic', id: str(e, 'id'), name: str(e, 'name'), status: str(e, 'status'),
        progress: taskProgress(counted),
        children: stories.filter((s) => !isHidden('story', s.row)).map((s) => s.built.node),
      },
      counted,
    };
  }
  function buildPrdNode(p: Record<string, unknown>, hiddenAbove: boolean): Built {
    const hidden = hiddenAbove || isHidden('prd', p);
    const epics = (epicsByPrd.get(str(p, 'id')) ?? []).map((e) => ({ row: e, built: buildEpicNode(e, hidden) }));
    const counted = epics.flatMap((e) => e.built.counted);
    return {
      node: {
        kind: 'prd', id: str(p, 'id'), name: str(p, 'name'), status: str(p, 'status'),
        progress: taskProgress(counted),
        children: epics.filter((e) => !isHidden('epic', e.row)).map((e) => e.built.node),
      },
      counted,
    };
  }
  function buildProjectNode(p: Record<string, unknown>): Built {
    const pid = str(p, 'id');
    const prds = (prdsByProject.get(pid) ?? []).map((r) => ({ row: r, built: buildPrdNode(r, false) }));
    const epics = (epicsByProject.get(pid) ?? []).map((r) => ({ row: r, built: buildEpicNode(r, false) }));
    const noEpicRows = (storiesWithoutEpicByProject.get(pid) ?? []).map((r) => ({ row: r, built: buildStoryNode(r, false) }));
    const visibleNoEpic = noEpicRows.filter((s) => !isHidden('story', s.row));
    const noEpicCounted = noEpicRows.flatMap((s) => s.built.counted);
    const noEpicGroup: TreeNode | null = visibleNoEpic.length === 0 ? null : {
      kind: 'story', id: `no-epic:${pid}`, name: `stories without epic (${visibleNoEpic.length})`, status: 'ACTIVE',
      progress: taskProgress(noEpicCounted), children: visibleNoEpic.map((s) => s.built.node),
    };
    const children: TreeNode[] = [
      ...prds.filter((x) => !isHidden('prd', x.row)).map((x) => x.built.node),
      ...epics.filter((x) => !isHidden('epic', x.row)).map((x) => x.built.node),
      ...(noEpicGroup === null ? [] : [noEpicGroup]),
    ];
    const counted = [...prds.flatMap((x) => x.built.counted), ...epics.flatMap((x) => x.built.counted), ...noEpicCounted];
    return {
      node: { kind: 'project', id: pid, name: str(p, 'name'), status: str(p, 'status'), progress: taskProgress(counted), children },
      counted,
    };
  }

  // OWNER PREFERENCE 2026-09-26: ARCHIVED projects never render as roots — the tree shows
  // live work only; an archived project's PRDs/epics remain reachable through the entity it
  // was merged into. Terminal hierarchy nodes are omitted from the rendered tree by default
  // (history toggle shows them) but their finished tasks still feed ancestor progress.
  const roots = rows.projects.filter((p) => !isHidden('project', p)).map((p) => buildProjectNode(p).node);
  return { roots, unassignedTaskCount };
}

/** DFS lookup by kind+id. `null` (not found) is a real, reportable outcome — e.g. a stale
 * `--select` id, or a selection whose entity was deleted between polls. */
export function findNode(tree: ExplorerTree, kind: TreeNode['kind'], id: string): TreeNode | null {
  function walk(nodes: readonly TreeNode[]): TreeNode | null {
    for (const n of nodes) {
      if (n.kind === kind && n.id === id) return n;
      const found = walk(n.children);
      if (found !== null) return found;
    }
    return null;
  }
  return walk(tree.roots);
}

/** All task ids under (and including, if the node itself is a task) `node`. */
export function descendantTaskIds(node: TreeNode): string[] {
  if (node.kind === 'task') return [node.id];
  return node.children.flatMap(descendantTaskIds);
}

/** Every node key ("kind:id") whose kind is in `kinds`, in document order. Used to seed the
 * interactive explorer's default-collapsed state for non-project levels. */
export function collectNodeKeys(tree: ExplorerTree, kinds: ReadonlySet<string>): string[] {
  const out: string[] = [];
  (function walk(nodes: readonly TreeNode[]): void {
    for (const n of nodes) {
      if (kinds.has(n.kind)) out.push(nodeKey(n.kind, n.id));
      walk(n.children);
    }
  })(tree.roots);
  return out;
}

/** Non-project levels start collapsed (owner review: the tree is a navigate-from overview,
 * not a wall of leaves); the project root stays expanded. Shared by BOTH render paths so
 * `--once` and the interactive loop agree by construction instead of by copy. */
export const DEFAULT_COLLAPSED_KINDS: ReadonlySet<string> = new Set(['prd', 'epic', 'story']);

/** The fresh-tree collapsed seed: every prd/epic/story key. Interactive keeps its own
 * seen-keys ledger on top of this so a user's expand survives later refetches; `--once`
 * (stateless, one frame) takes the seed as-is. */
export function defaultCollapsedSet(tree: ExplorerTree): Set<string> {
  return new Set(collectNodeKeys(tree, DEFAULT_COLLAPSED_KINDS));
}

/** Flattens the tree into visible rows in document order, honoring `collapsed` (a set of
 * "kind:id" keys). Used both for interactive tree rendering and for up/down navigation. */
export function nodeKey(kind: TreeNode['kind'], id: string): string {
  return `${kind}:${id}`;
}
export function flattenTree(tree: ExplorerTree, collapsed: ReadonlySet<string>): FlatTreeRow[] {
  const out: FlatTreeRow[] = [];
  function walk(nodes: readonly TreeNode[], depth: number): void {
    for (const n of nodes) {
      out.push({ node: n, depth });
      if (n.children.length > 0 && !collapsed.has(nodeKey(n.kind, n.id))) walk(n.children, depth + 1);
    }
  }
  walk(tree.roots, 0);
  return out;
}
export type { FlatTreeRow, TreeRows } from './types.ts';
