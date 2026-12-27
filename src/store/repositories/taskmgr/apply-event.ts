// The projector's ONE write path into the taskmgr read-model tables (task/project/prd/epic/
// story + task_state_events). Applies exactly one
// `entity_state_changed` event (src/store/guard/types.ts) per call, inside the caller's own
// transaction — never opens its own. Idempotent by construction: the insert into
// task_state_events is guarded by the table's own `@@unique([entityKind, entityId,
// sourceEventId])` constraint (`ON CONFLICT ... DO NOTHING`), so replaying the same event twice
// applies it at most once; the entity-row insert is guarded the same way (`ON CONFLICT (id) DO
// NOTHING`) as a second, independent idempotency layer.
import type { Insertable, Transaction } from 'kysely';
import type { Database } from '#src/store/index.ts';
import { taskmgrTrx } from './schema.ts';
import type { TaskmgrDB } from './types.ts';
import { toJsonb } from '#src/store/kysely/utils/jsonb.ts';
import { recordIdentityValueTrx } from './identity.ts';
import type { EntityAmendedPayload, EntityStateChangedPayload } from '#src/store/guard/types.ts';
import { registrySchema } from '#src/store/repositories/registry-kysely.ts';

/**
 * Kinds that other taskmgr entities resolve as a parent via `--project-id`/`--prd-id`/
 * `--epic-id`/`--story-id` (src/gateway/taskmgr/create-entity.ts's `identityId(kdb, <kind>,
 * ...)` calls) — i.e. every dimension `identity_values` needs a SUPPLIED row for. `task` is a
 * leaf (nothing nests under it), so it is deliberately excluded.
 */
const PARENT_IDENTITY_KINDS = new Set(['project', 'prd', 'epic', 'story']);

export type EntityStateChangedEvent = {
  eventId: string;
  recordedAt: string;
  payload: EntityStateChangedPayload;
};

export type ApplyEntityStateChangedResult =
  | { applied: true; entityKind: string; entityId: string }
  | { applied: false; reason: 'ALREADY_APPLIED' };

/** `detail.fields` shape the projector expects on a CREATION event (from_status === null), per entity kind. */
type CreationFields = {
  project: { productId?: string; name?: string; description?: string | null; content?: unknown };
  prd: { projectIdentityId?: string | null; name?: string; problem?: string; solution?: string; successCriteria?: string; outOfScope?: string; content?: unknown };
  epic: { projectIdentityId?: string | null; prdIdentityId?: string | null; name?: string; description?: string | null; content?: unknown };
  story: { projectIdentityId?: string | null; prdIdentityId?: string | null; epicIdentityId?: string | null; epicAbsenceReason?: string | null; title?: string; description?: string | null; content?: unknown };
  task: {
    productId?: string; storyIdentityId?: string | null; title?: string; description?: string | null; briefPath?: string | null;
    priority?: number | null; requiredProvider?: string | null; requiredModel?: string | null;
    requiredThinking?: string | null; ownedPaths?: string[]; checkCommand?: string | null;
    reversibility?: string | null; estimatedCost?: string | null; content?: unknown;
  };
};

async function insertCreationRowTrx(
  trx: Transaction<Database>,
  schema: string,
  kind: keyof CreationFields,
  id: string,
  status: string,
  createdByEventId: string,
  createdAt: string,
  fields: Record<string, unknown>,
): Promise<void> {
  const kdb = taskmgrTrx(trx, schema);
  if (kind === 'project') {
    const f = fields as CreationFields['project'];
    await kdb.insertInto('projects').values({
      id, productId: f.productId!, name: f.name!, description: f.description ?? null, content: f.content ?? null,
      status, createdByEventId, createdAt, updatedAt: createdAt,
    } as Insertable<TaskmgrDB['projects']>).onConflict((oc) => oc.column('id').doNothing()).execute();
  } else if (kind === 'prd') {
    const f = fields as CreationFields['prd'];
    await kdb.insertInto('prds').values({
      id, projectIdentityId: f.projectIdentityId ?? null, name: f.name!, problem: f.problem!,
      solution: f.solution!, successCriteria: f.successCriteria!, outOfScope: f.outOfScope!, content: f.content ?? null,
      status, createdByEventId, createdAt, updatedAt: createdAt,
    } as Insertable<TaskmgrDB['prds']>).onConflict((oc) => oc.column('id').doNothing()).execute();
  } else if (kind === 'epic') {
    const f = fields as CreationFields['epic'];
    await kdb.insertInto('epics').values({
      id, projectIdentityId: f.projectIdentityId ?? null, prdIdentityId: f.prdIdentityId ?? null,
      name: f.name!, description: f.description ?? null, content: f.content ?? null,
      status, createdByEventId, createdAt, updatedAt: createdAt,
    } as Insertable<TaskmgrDB['epics']>).onConflict((oc) => oc.column('id').doNothing()).execute();
  } else if (kind === 'story') {
    const f = fields as CreationFields['story'];
    await kdb.insertInto('stories').values({
      id, projectIdentityId: f.projectIdentityId ?? null, prdIdentityId: f.prdIdentityId ?? null,
      epicIdentityId: f.epicIdentityId ?? null, epicAbsenceReason: f.epicAbsenceReason ?? null,
      title: f.title!, description: f.description ?? null, content: f.content ?? null,
      status, createdByEventId, createdAt, updatedAt: createdAt,
    } as Insertable<TaskmgrDB['stories']>).onConflict((oc) => oc.column('id').doNothing()).execute();
  } else {
    const f = fields as CreationFields['task'];
    await kdb.insertInto('tasks').values({
      id, productId: f.productId!, storyIdentityId: f.storyIdentityId ?? null, title: f.title!,
      // LHS is the public.tasks column (composition-v2 Phase 4C item 2; migration
      // 20260925030000_task_card_path_rename renamed `"briefPath"` → `"taskCardPath"` — the
      // stale `briefPath` LHS made every task creation event fail the INSERT with
      // `column "briefPath" of relation "tasks" does not exist`). RHS reads the event's
      // `detail.fields` key, which intentionally keeps its event-ledger name
      // `briefPath` on both historical and newly-recorded events (see the migration's
      // own comment: event payload shape is a separate concern from the DB column).
      taskCardPath: f.briefPath ?? null, description: f.description ?? null, content: f.content ?? null, status, priority: f.priority ?? null,
      requiredProvider: f.requiredProvider ?? null, requiredModel: f.requiredModel ?? null,
      requiredThinking: f.requiredThinking ?? null, ownedPaths: f.ownedPaths ?? [],
      checkCommand: f.checkCommand ?? null, reversibility: f.reversibility ?? null,
      estimatedCost: f.estimatedCost ?? null,
      createdByEventId, createdAt, updatedAt: createdAt,
    } as Insertable<TaskmgrDB['tasks']>).onConflict((oc) => oc.column('id').doNothing()).execute();
  }

  // The entity row above and its identity surrogate must appear together: any later create
  // (e.g. `epic create --project-id X`) that runs identityId('project', X) needs this row to
  // exist as soon as X's own creation event is applied, not as a separate/eventual write.
  if (PARENT_IDENTITY_KINDS.has(kind)) {
    await recordIdentityValueTrx(trx, schema, kind, id);
  }
}

const TABLE_BY_KIND: Record<keyof CreationFields, keyof TaskmgrDB> = {
  project: 'projects', prd: 'prds', epic: 'epics', story: 'stories', task: 'tasks',
};

async function updateStatusRowTrx(
  trx: Transaction<Database>,
  schema: string,
  kind: keyof CreationFields,
  id: string,
  status: string,
  updatedAt: string,
): Promise<void> {
  const table = TABLE_BY_KIND[kind];
  await taskmgrTrx(trx, schema)
    .updateTable(table)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- table varies by kind; status/updatedAt are common to all five.
    .set({ status, updatedAt } as any)
    .where('id', '=', id)
    .execute();
}

/**
 * Apply one `entity_state_changed` event inside `trx`. Returns `applied: false` when this exact
 * (entityKind, entityId, sourceEventId) triple was already recorded in task_state_events — the
 * projector's idempotency contract: replaying the same event twice from zero
 * never produces a second row or a second entity mutation.
 */
export async function applyEntityStateChangedTrx(
  trx: Transaction<Database>,
  schema: string,
  event: EntityStateChangedEvent,
): Promise<ApplyEntityStateChangedResult> {
  const p = event.payload;
  const kdb = taskmgrTrx(trx, schema);
  const inserted = await kdb
    .insertInto('task_state_events')
    .values({
      entityKind: p.entity_kind,
      entityId: p.entity_id,
      fromStatus: p.from_status,
      toStatus: p.to_status,
      recordedAt: event.recordedAt,
      sourceAt: null,
      sourceEventId: event.eventId,
      actor: p.actor,
      detail: toJsonb(p.detail ?? {}),
    } as Insertable<TaskmgrDB['task_state_events']>)
    .onConflict((oc) => oc.columns(['entityKind', 'entityId', 'sourceEventId']).doNothing())
    .returning('id')
    .execute();
  if (inserted.length === 0) return { applied: false, reason: 'ALREADY_APPLIED' };

  const kind = p.entity_kind as keyof CreationFields;
  if (p.from_status === null) {
    const fields = (p.detail?.fields ?? {}) as Record<string, unknown>;
    await insertCreationRowTrx(trx, schema, kind, p.entity_id, p.to_status, event.eventId, event.recordedAt, fields);
  } else {
    await updateStatusRowTrx(trx, schema, kind, p.entity_id, p.to_status, event.recordedAt);
  }
  return { applied: true, entityKind: p.entity_kind, entityId: p.entity_id };
}

/** Apply an explicit amendment event; ordinary transitions never enter this path. */
export async function applyEntityAmendedTrx(
  trx: Transaction<Database>, schema: string, event: { eventId: string; recordedAt: string; payload: EntityAmendedPayload },
): Promise<ApplyEntityStateChangedResult> {
  const p = event.payload;
  if (p.entity_kind === 'product') {
    const schemaName = registrySchema();
    const registry = schemaName === undefined ? trx : trx.withSchema(schemaName);
    await registry.updateTable('products').set({ [p.field]: p.new_value } as any).where('id', '=', p.entity_id).execute();
    return { applied: true, entityKind: p.entity_kind, entityId: p.entity_id };
  }
  const kind = p.entity_kind as keyof CreationFields;
  const inserted = await taskmgrTrx(trx, schema).insertInto('task_state_events').values({
    entityKind: p.entity_kind, entityId: p.entity_id, fromStatus: null, toStatus: 'amended',
    recordedAt: event.recordedAt, sourceAt: null, sourceEventId: event.eventId, actor: p.actor,
    detail: toJsonb({ field: p.field, old_value: p.field === 'ownedPaths' ? JSON.parse(p.old_value ?? '[]') : p.old_value, new_value: p.field === 'ownedPaths' ? JSON.parse(p.new_value) : p.new_value, ...(p.owner_exception ? { owner_exception: p.owner_exception } : {}) }),
  } as Insertable<TaskmgrDB['task_state_events']>).onConflict((oc) => oc.columns(['entityKind', 'entityId', 'sourceEventId']).doNothing()).returning('id').execute();
  if (inserted.length === 0) return { applied: false, reason: 'ALREADY_APPLIED' };
  const parentField = p.field === 'project' ? 'projectIdentityId' : p.field === 'prd' ? 'prdIdentityId' : p.field === 'epic' ? 'epicIdentityId' : null;
  const value = parentField === null ? p.new_value : await (async () => {
    const identity = await taskmgrTrx(trx, schema).selectFrom('identity_values').select('id')
      .where('dimension', '=', p.field).where('presence', '=', 'SUPPLIED').where('value', '=', p.new_value).executeTakeFirst();
    return identity?.id ?? null;
  })();
  await taskmgrTrx(trx, schema).updateTable(TABLE_BY_KIND[kind])
    .set({ [parentField ?? p.field]: p.field === 'content' || p.field === 'ownedPaths' ? JSON.parse(p.new_value) : value, updatedAt: event.recordedAt } as any)
    .where('id', '=', p.entity_id).execute();
  return { applied: true, entityKind: p.entity_kind, entityId: p.entity_id };
}
