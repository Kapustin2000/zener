// One file for the task_dependency table. This repository persists direct graph edges only;
// graph policy such as cycle detection belongs to the application layer.
import type { Insertable, Transaction } from 'kysely';
import type { Database } from '#src/store/index.ts';
import { unwrapTransaction } from '#src/store/kysely/utils/unwrap-transaction.ts';
import { taskmgrTrx } from './schema.ts';
import type { TaskDependencyKind, TaskmgrDB } from './types.ts';

export type { TaskDependencyKind } from './types.ts';
export type TaskDependencyValues = {
  taskId: string;
  dependsOnTaskId: string;
  kind: TaskDependencyKind;
};

export async function createTaskDependencyTrx(
  trx: Transaction<Database>, schema: string, values: TaskDependencyValues,
): Promise<void> {
  if (values.taskId === values.dependsOnTaskId) throw new Error('TASK_DEPENDENCY_SELF_EDGE');
  const row: Insertable<TaskmgrDB['task_dependencies']> = values;
  await taskmgrTrx(trx, schema).insertInto('task_dependencies').values(row).execute();
}
export const createTaskDependency = unwrapTransaction(createTaskDependencyTrx);

export async function listTaskDependenciesTrx(trx: Transaction<Database>, schema: string, taskId: string) {
  return taskmgrTrx(trx, schema).selectFrom('task_dependencies').selectAll()
    .where('taskId', '=', taskId).orderBy('dependsOnTaskId').orderBy('kind').execute();
}
export const listTaskDependencies = unwrapTransaction(listTaskDependenciesTrx);

/**
 * Every task_dependency row in the schema, unfiltered. Used to lift task-level edges to
 * their owning epic/prd (dashboard DEPENDENCIES sections) in ONE query instead of an N+1
 * per-task fetch — the table is sparse edges, not a per-task-scaled dataset, so a full scan
 * is cheap and, unlike a per-subtree-scoped query, naturally includes cross-project edges
 * (a task can depend on a task in a different project; there is no project scoping on this
 * table at all).
 */
export async function listAllTaskDependenciesTrx(trx: Transaction<Database>, schema: string) {
  return taskmgrTrx(trx, schema).selectFrom('task_dependencies').selectAll()
    .orderBy('taskId').orderBy('dependsOnTaskId').execute();
}
export const listAllTaskDependencies = unwrapTransaction(listAllTaskDependenciesTrx);

/**
 * Reverse of `listTaskDependenciesTrx`: every task that DIRECTLY depends on `dependsOnTaskId`
 * (either kind). Used by transition-task.ts's DEP_FAILED cascade — a failed task's direct
 * dependents, not a transitive walk (see that module for why).
 */
export async function listDependentsTrx(trx: Transaction<Database>, schema: string, dependsOnTaskId: string) {
  return taskmgrTrx(trx, schema).selectFrom('task_dependencies').select('taskId')
    .where('dependsOnTaskId', '=', dependsOnTaskId).distinct().orderBy('taskId').execute();
}
export const listDependents = unwrapTransaction(listDependentsTrx);

export async function deleteTaskDependencyTrx(
  trx: Transaction<Database>, schema: string, values: TaskDependencyValues,
): Promise<number> {
  return taskmgrTrx(trx, schema).deleteFrom('task_dependencies')
    .where('taskId', '=', values.taskId)
    .where('dependsOnTaskId', '=', values.dependsOnTaskId)
    .where('kind', '=', values.kind)
    .executeTakeFirst().then((result) => Number(result.numDeletedRows));
}
export const deleteTaskDependency = unwrapTransaction(deleteTaskDependencyTrx);
