// Read adapter from persisted task routing metadata and dependency edges to the
// scheduler's frozen TaskNode contract. This stays separate from planner.ts:
// persistence concerns end here, while planning remains a pure function.
import type { Selectable, Transaction } from 'kysely';
import type { Database } from '#src/store/index.ts';
import { unwrapTransaction } from '#src/store/kysely/utils/unwrap-transaction.ts';
import { taskmgrTrx } from './schema.ts';
import type { TaskmgrDB } from './types.ts';
import type { TaskNode } from '#src/orchestration/schedule/types.ts';

type TaskRow = Selectable<TaskmgrDB['tasks']>;
type DependencyRow = Selectable<TaskmgrDB['task_dependencies']>;

function requireValue<T>(value: T | null | undefined, field: string, taskId: string): T {
  if (value === null || value === undefined) throw new Error(`TASK_GRAPH_MISSING_${field.toUpperCase()}:${taskId}`);
  return value;
}

function nodeStatus(status: string, taskId: string): TaskNode['status'] {
  switch (status) {
    case 'ready': return 'ready';
    case 'dispatched': return 'running';
    case 'completed': return 'done';
    case 'failed': return 'failed';
    case 'blocked':
    case 'proposed': return 'blocked';
    // Decision: forward-writing code paths no
    // longer produce `abandoned` (see transition-task.ts's EDGES — a task that is abandoned
    // going forward becomes `failed` + reason ABANDONED_<cause> instead). This case exists only
    // to keep the READ path tolerant of historical/legacy rows that already carry the status:
    // it must not become `done` and satisfy dependents, and it must not throw and block
    // scheduling for the rest of the product (the W4 wave proof). Mapping it to the planner's
    // `failed` state reuses that exact never-done / dependents-blocked semantics without
    // rewriting the historical row or its events.
    case 'abandoned': return 'failed';
    // `cancelled` (task cancel, cancel-task.ts): terminal, never launched; like `abandoned` it
    // maps to the planner's never-done/never-launch `failed` so dependents stay unsatisfied.
    case 'cancelled': return 'failed';
    default: throw new Error(`TASK_GRAPH_UNSUPPORTED_STATUS:${taskId}:${status}`);
  }
}

function reversibility(value: string | null, taskId: string): TaskNode['reversibility'] {
  switch (requireValue(value, 'reversibility', taskId)) {
    case 'reversible': return 'reversible';
    case 'experimental':
    case 'hard_to_reverse': return 'irreversible';
    default: throw new Error(`TASK_GRAPH_UNSUPPORTED_REVERSIBILITY:${taskId}:${value}`);
  }
}

// checkCommand is persisted as a JSON-encoded argv array (TASK
// graph-json-removal: carries the field the deleted `wave --graph` JSON path
// used to supply directly). NULL/absent means no command declared — the
// scheduler's verify() then reports verifier_not_run, exactly as an absent
// `check_command` node did in the JSON graph.
function checkCommand(value: string | null, taskId: string): readonly string[] | undefined {
  if (value === null) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(value); }
  catch { throw new Error(`TASK_GRAPH_INVALID_CHECK_COMMAND:${taskId}:not valid JSON`); }
  if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((part) => typeof part === 'string')) {
    throw new Error(`TASK_GRAPH_INVALID_CHECK_COMMAND:${taskId}:must be a non-empty JSON array of strings`);
  }
  return parsed;
}

function thinking(value: string | null, taskId: string): TaskNode['required_thinking'] {
  switch (requireValue(value, 'required_thinking', taskId)) {
    case 'low': return 'low';
    case 'medium': return 'medium';
    case 'high': return 'high';
    default: throw new Error(`TASK_GRAPH_UNSUPPORTED_THINKING:${taskId}:${value}`);
  }
}

/** Pure mapper; dependency rows are grouped by dependent task and edge kind. */
export function mapTaskGraphRows(tasks: readonly TaskRow[], edges: readonly DependencyRow[]): TaskNode[] {
  const byTask = new Map<string, { ordinary: string[]; contract: string[] }>();
  for (const edge of edges) {
    const group = byTask.get(edge.taskId) ?? { ordinary: [], contract: [] };
    if (edge.kind === 'ordinary') group.ordinary.push(edge.dependsOnTaskId);
    else if (edge.kind === 'contract') group.contract.push(edge.dependsOnTaskId);
    else throw new Error(`TASK_GRAPH_UNSUPPORTED_EDGE_KIND:${edge.taskId}:${edge.kind}`);
    byTask.set(edge.taskId, group);
  }

  return [...tasks].sort((a, b) => a.id.localeCompare(b.id)).map((task) => {
    const dependencies = byTask.get(task.id) ?? { ordinary: [], contract: [] };
    const cost = task.estimatedCost === null ? undefined : Number(task.estimatedCost);
    if (cost !== undefined && !Number.isFinite(cost)) throw new Error(`TASK_GRAPH_INVALID_ESTIMATED_COST:${task.id}`);
    return {
      task_id: task.id,
      // The persisted task model has no feature grouping field. Match the
      // existing request adapter's fallback, which uses task_id.
      feature_id: task.id,
      dependencies: [...new Set(dependencies.ordinary)].sort(),
      ...(dependencies.contract.length === 0 ? {} : { contract_dependencies: [...new Set(dependencies.contract)].sort() }),
      owned_paths: [...task.ownedPaths],
      ...(task.taskCardPath === null ? {} : { task_card_path: task.taskCardPath }),
      ...(() => {
        const cc = checkCommand(task.checkCommand, task.id);
        return cc === undefined ? {} : { check_command: cc };
      })(),
      required_provider: requireValue(task.requiredProvider, 'required_provider', task.id),
      required_model: requireValue(task.requiredModel, 'required_model', task.id),
      required_thinking: thinking(task.requiredThinking, task.id),
      ...(cost === undefined ? {} : { estimated_cost: cost }),
      reversibility: reversibility(task.reversibility, task.id),
      status: nodeStatus(task.status, task.id),
    } satisfies TaskNode;
  });
}

/** Read all task nodes and their persisted edges from the selected taskmgr schema. */
export async function listTaskGraphTrx(trx: Transaction<Database>, schema: string, productId?: string): Promise<TaskNode[]> {
  const db = taskmgrTrx(trx, schema);
  let taskQuery = db.selectFrom('tasks').selectAll();
  if (productId !== undefined) taskQuery = taskQuery.where('productId', '=', productId);
  const tasks = await taskQuery.orderBy('id').execute();
  if (tasks.length === 0) return [];
  const edges = await db.selectFrom('task_dependencies').selectAll()
    .where('taskId', 'in', tasks.map((task) => task.id))
    .orderBy('taskId').orderBy('dependsOnTaskId').orderBy('kind').execute();
  return mapTaskGraphRows(tasks, edges);
}
export const listTaskGraph = unwrapTransaction(listTaskGraphTrx);
