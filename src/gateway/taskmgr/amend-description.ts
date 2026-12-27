import type { Kysely } from 'kysely';
import type { Db, Database } from '#src/store/index.ts';
import { Recorder } from '#src/orchestration/core/recorder.ts';
import { newTaskmgrEventId } from './ids.ts';
import { showEntity } from './read-entity.ts';
import { catchUpProjectorFor } from './projector.ts';
import { taskmgrSchema } from '#src/store/repositories/taskmgr/schema.ts';
import type { EntityAmendedPayload, EntityStateChangedKind } from '#src/store/guard/types.ts';

const AMENDABLE_FIELDS: Record<string, readonly string[]> = {
  project: ['name', 'description', 'content'], epic: ['name', 'description', 'content', 'project', 'prd'], story: ['title', 'description', 'content', 'project', 'prd', 'epic'], task: ['title', 'description', 'content', 'title', 'ownedPaths', 'requiredProvider', 'requiredModel', 'requiredThinking'],
  // PRDs have no description column; amend their name and four documented text fields instead.
  prd: ['name', 'problem', 'solution', 'successCriteria', 'outOfScope', 'project'],
};
function policyError(code: string): Error { return Object.assign(new Error(code), { policy: true }); }

export async function amendParent(
  db: Db, kind: 'epic' | 'story' | 'prd', entityId: string, field: 'project' | 'prd' | 'epic', targetId: string, actor: string,
): Promise<Record<string, unknown>> {
  const targetKind = field;
  if ((kind === 'epic' && !['project', 'prd'].includes(field)) || (kind === 'story' && !['project', 'prd', 'epic'].includes(field)) || (kind === 'prd' && field !== 'project')) throw policyError('PARENT_KIND_INCOMPATIBLE');
  const entity = await showEntity(db.kyselyDb, kind, entityId);
  const target = await showEntity(db.kyselyDb, targetKind, targetId);
  if (!entity) throw policyError(`${kind.toUpperCase()}_NOT_FOUND`);
  if (!target) throw policyError('PARENT_NOT_FOUND');
  if (entityId === targetId) throw policyError('PARENT_CYCLE');
  const productOf = async (k: string, row: Record<string, unknown>): Promise<string | null> => {
    if (k === 'project') return typeof row.productId === 'string' ? row.productId : null;
    const pid = typeof row.projectIdentityId === 'string' ? row.projectIdentityId : null;
    if (pid === null) return null;
    const project = await db.kyselyDb.withSchema(taskmgrSchema()).selectFrom('identity_values').select('value').where('id', '=', pid as never).where('dimension', '=', 'project').executeTakeFirst();
    if (!project?.value) return null;
    const projectRow = await showEntity(db.kyselyDb, 'project', project.value);
    return projectRow && typeof projectRow.productId === 'string' ? projectRow.productId : null;
  };
  const [entityProduct, targetProduct] = await Promise.all([productOf(kind, entity), productOf(targetKind, target)]);
  if (entityProduct !== null && targetProduct !== null && entityProduct !== targetProduct) throw policyError('PARENT_CROSS_PRODUCT');
  const current = typeof entity[`${field}IdentityId`] === 'string' ? entity[`${field}IdentityId`] : null;
  const old = current === null ? null : (await db.kyselyDb.withSchema(taskmgrSchema()).selectFrom('identity_values').select('value').where('id', '=', current as never).executeTakeFirst())?.value ?? null;
  if (old === targetId) return entity;
  return amendText(db, kind, entityId, field, targetId, actor, old);
}

export async function amendText(
  db: Db, kind: string, entityId: string, field: string, value: string, actor: string, oldOverride?: string | null,
  ownerException?: { messageId: string; actorRun: string },
): Promise<Record<string, unknown>> {
  if (!(AMENDABLE_FIELDS[kind] ?? []).includes(field)) throw policyError('DESCRIPTION_AMENDMENT_UNSUPPORTED');
  if (!value.trim()) throw policyError('EMPTY_DESCRIPTION');
  const current = await showEntity(db.kyselyDb, kind, entityId);
  if (!current) throw policyError(`${kind.toUpperCase()}_NOT_FOUND`);
  const oldValue = oldOverride !== undefined ? oldOverride : (typeof current[field] === 'string' ? current[field] : current[field] == null ? null : JSON.stringify(current[field]));
  const payload: EntityAmendedPayload = {
    entity_kind: kind as EntityStateChangedKind, entity_id: entityId,
    field, old_value: oldValue, new_value: value, actor,
    ...(ownerException ? { owner_exception: ownerException } : {}),
  };
  const recorder = await Recorder.open(`taskmgr-${kind}-${entityId}-${newTaskmgrEventId()}`, { agent_id: actor, host_id: 'taskmgr-cli' });
  let eventId: string;
  try { eventId = (await recorder.record({ event_type: 'entity_amended', payload })).event_id; } finally { await recorder.close(); }
  await catchUpProjectorFor(db.kyselyDb, eventId);
  return (await showEntity(db.kyselyDb, kind, entityId))!;
}
