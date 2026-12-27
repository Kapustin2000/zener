import type { Db } from '#src/store/index.ts';
import { Recorder } from '#src/orchestration/core/recorder.ts';
import { catchUpProjectorFor } from './projector.ts';
import { newTaskmgrEventId } from './ids.ts';
import { showEntity } from './read-entity.ts';

function policyError(code: string): Error { return Object.assign(new Error(code), { policy: true }); }

export async function softDeleteProject(db: Db, projectId: string, actor: string): Promise<{ id: string; deletedAt: string }> {
  if (!await showEntity(db.kyselyDb, 'project', projectId)) throw policyError('PROJECT_NOT_FOUND');
  const deletedAt = new Date().toISOString();
  const recorder = await Recorder.open(`taskmgr-project-${projectId}-${newTaskmgrEventId()}`, { agent_id: actor, host_id: 'taskmgr-cli' });
  let eventId: string;
  try {
    eventId = (await recorder.record({ event_type: 'entity_amended', payload: {
      entity_kind: 'project', entity_id: projectId, field: 'deletedAt', old_value: null, new_value: deletedAt, actor,
    } })).event_id;
  } finally { await recorder.close(); }
  await catchUpProjectorFor(db.kyselyDb, eventId);
  return { id: projectId, deletedAt };
}
