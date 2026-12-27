// One file per table: `taskmgr.task`. See project.ts's
// header for the `taskmgrTrx`/typed-builder rationale shared by every file in this directory.
// `updateTaskStatusTrx` is the repository half of transition-task.ts's application service
// (src/gateway/taskmgr/transition-task.ts) — it has no policy logic of its own.
import type { Insertable, Transaction, Updateable } from 'kysely';
import type { Database } from '#src/store/index.ts';
import { taskmgrTrx } from './schema.ts';
import type { TaskmgrDB } from './types.ts';
import { unwrapTransaction } from '#src/store/kysely/utils/unwrap-transaction.ts';
import { identityIdTrx } from './identity.ts';
import { listEntityRowsTrx, resolveIdentityFilters, type EntityListFilters } from './list-filters.ts';

export async function listTasksTrx(trx: Transaction<Database>, schema: string, filters: EntityListFilters, limit: number) {
  const resolvedFilters = await resolveIdentityFilters(trx, filters, [['storyId', 'story']]);
  let query = taskmgrTrx(trx, schema).selectFrom('tasks').selectAll();
  if (filters.projectId !== undefined) {
    // Tasks carry only the story identity surrogate. Walk that identity to the story,
    // then the story's epic identity and epic project identity before filtering.
    const projectIdentityId = await identityIdTrx(trx, 'project', filters.projectId);
    const storyIdentityIds = taskmgrTrx(trx, schema)
      .selectFrom('stories')
      .innerJoin('identity_values as story_identity', 'story_identity.value', 'stories.id')
      .innerJoin('identity_values as epic_identity', 'epic_identity.id', 'stories.epicIdentityId')
      .innerJoin('epics', 'epics.id', 'epic_identity.value')
      .select('story_identity.id')
      .where('story_identity.dimension', '=', 'story')
      .where('story_identity.presence', '=', 'SUPPLIED')
      .where('epic_identity.dimension', '=', 'epic')
      .where('epic_identity.presence', '=', 'SUPPLIED')
      .where('epics.projectIdentityId', '=', projectIdentityId ?? '-1');
    query = query.where('storyIdentityId', 'in', storyIdentityIds);
    resolvedFilters.projectId = undefined;
  }
  return listEntityRowsTrx(query, 'task', 'id', resolvedFilters, limit);
}
export const listTasks = unwrapTransaction(listTasksTrx);

export async function getTaskByIdTrx(trx: Transaction<Database>, schema: string, taskId: string) {
  return taskmgrTrx(trx, schema).selectFrom('tasks').selectAll().where('id', '=', taskId).executeTakeFirst();
}
export const getTaskById = unwrapTransaction(getTaskByIdTrx);

export async function updateTaskStatusTrx(
  trx: Transaction<Database>,
  schema: string,
  taskId: string,
  status: string,
  updatedAt: string,
): Promise<void> {
  const patch: Updateable<TaskmgrDB['tasks']> = { status, updatedAt };
  await taskmgrTrx(trx, schema).updateTable('tasks').set(patch).where('id', '=', taskId).execute();
}
