import type { Kysely } from 'kysely';
import type { TaskDependencyFields } from './types.ts';
export type { TaskDependencyFields } from './types.ts';
import type { Database } from '#src/store/index.ts';
import { taskmgrSchema } from '#src/store/repositories/taskmgr/schema.ts';
import {
  createTaskDependency,
  deleteTaskDependency,
  listTaskDependencies,
  type TaskDependencyKind,
} from '#src/store/repositories/taskmgr/task-dependency.ts';

function values(fields: TaskDependencyFields): { taskId: string; dependsOnTaskId: string; kind: TaskDependencyKind } {
  if (!fields.taskId?.trim()) throw new Error('TASK_DEPENDENCY_TASK_ID_REQUIRED');
  if (!fields.dependsOnTaskId?.trim()) throw new Error('TASK_DEPENDENCY_PREREQUISITE_ID_REQUIRED');
  if (fields.kind !== 'ordinary' && fields.kind !== 'contract') throw new Error('TASK_DEPENDENCY_INVALID_KIND');
  return { taskId: fields.taskId, dependsOnTaskId: fields.dependsOnTaskId, kind: fields.kind };
}

export async function addTaskDependency(db: Kysely<Database>, fields: TaskDependencyFields) {
  const edge = values(fields);
  await createTaskDependency(db, taskmgrSchema(), edge);
  return edge;
}

export async function getTaskDependencies(db: Kysely<Database>, taskId: string) {
  if (!taskId?.trim()) throw new Error('TASK_DEPENDENCY_TASK_ID_REQUIRED');
  return listTaskDependencies(db, taskmgrSchema(), taskId);
}

export async function removeTaskDependency(db: Kysely<Database>, fields: TaskDependencyFields) {
  const edge = values(fields);
  const deleted = await deleteTaskDependency(db, taskmgrSchema(), edge);
  return { ...edge, removed: deleted === 1 };
}
