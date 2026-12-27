// cli/commands/observe/dashboard/explorer-data.ts — assembles one explorer frame's worth of
// data: the persistent tree, the current selection's node, and the detail for the active
// view. Same failure contract as data.ts's buildViewModel: every Store failure is caught
// here and returned as `{ ok: false }`, never thrown, never rendered as an empty-but-
// successful tree.

import { Db } from '../../../src/store/index.ts';
import { readAllEvents } from '../../../src/gateway/reads/queries.ts';
import { StoreUnavailableError } from '../../../src/gateway/reads/postgres-reader.ts';
import { taskmgrSchema } from '../../../src/store/repositories/taskmgr/schema.ts';
import { env } from '../../../src/config/env.ts';
import { fetchTreeRows, buildTree, findNode, defaultCollapsedSet, descendantTaskIds } from './tree.ts';
import { buildOverviewDetail, buildUsageDetail, buildAgentsDetail } from './entity-detail.ts';
import { buildDashboardKpi } from './data.ts';
import type {
  AgentsDetail, ExplorerTree, ExplorerView, OverviewDetail, Selection, TreeNode, UsageDetail,
} from './explorer-types.ts';
import type { DashboardCtx, SourceIdentity, StoreUnavailable } from './types.ts';

export interface ExplorerFrameData {
  readonly generatedAt: string;
  readonly source: SourceIdentity;
  readonly tree: ExplorerTree;
  /** The fresh-tree collapse seed (prd/epic/story collapsed, project expanded) — the SAME
   * seed the interactive loop starts from, so a `--once` frame and the first interactive
   * frame render the identical tree. Stateless callers pass it straight to the renderer. */
  readonly collapsed: ReadonlySet<string>;
  readonly selection: Selection | null;
  readonly selectedNode: TreeNode | null;
  readonly view: ExplorerView;
  readonly detail: OverviewDetail | UsageDetail | AgentsDetail | null;
  readonly selectedKpi: import('./types.ts').DashboardKpi;
  readonly systemKpi: import('./types.ts').DashboardKpi;
}

export type ExplorerFrameResult =
  | { readonly ok: true; readonly data: ExplorerFrameData }
  | { readonly ok: false; readonly error: StoreUnavailable };

/** The first node in the tree, document order (root-first) — used when no `--select` /
 * prior selection is available. `null` when the tree is empty (a real, named state; the
 * caller renders the tree pane's own empty-state hint, never a silent blank). */
export function firstNode(tree: ExplorerTree): TreeNode | null {
  return tree.roots.length > 0 ? tree.roots[0]! : null;
}

export async function buildExplorerFrameData(
  ctx: DashboardCtx, now: () => Date, view: ExplorerView, select: Selection | null, db?: Db,
): Promise<ExplorerFrameResult> {
  const ownDb = db === undefined;
  let localDb: Db | undefined;
  try {
    const allEvents = await readAllEvents(undefined, ctx.eventReader?.());
    localDb = db ?? new Db();
    const kdb = localDb.kyselyDb;
    const rows = await fetchTreeRows(kdb);
    const tree = buildTree(rows);
    const wanted = select ?? (() => {
      const first = firstNode(tree);
      return first === null ? null : { kind: first.kind, id: first.id };
    })();
    const selectedNode = wanted === null ? null : findNode(tree, wanted.kind, wanted.id);
    const detail = selectedNode === null ? null : await (
      view === 'overview' ? buildOverviewDetail(kdb, allEvents, selectedNode, tree, now())
        : view === 'usage' ? buildUsageDetail(allEvents, tree, selectedNode)
          : buildAgentsDetail(kdb, allEvents, selectedNode, tree)
    );
    return {
      ok: true,
      data: {
        generatedAt: now().toISOString(),
        source: { schema: taskmgrSchema(), authority: env.db.storeAuthority ?? 'UNKNOWN' },
        tree, collapsed: defaultCollapsedSet(tree), selection: selectedNode === null ? null : { kind: selectedNode.kind, id: selectedNode.id },
        selectedNode, view, detail,
        selectedKpi: buildDashboardKpi(allEvents, selectedNode === null ? undefined : new Set(descendantTaskIds(selectedNode))),
        systemKpi: buildDashboardKpi(allEvents),
      },
    };
  } catch (error) {
    if (error instanceof StoreUnavailableError) return { ok: false, error: { code: error.reason, message: error.message } };
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: { code: 'DASHBOARD_READ_FAILED', message } };
  } finally {
    if (ownDb && localDb !== undefined) await localDb.close();
  }
}
