import type { Kysely } from 'kysely';
import type { EntityTransitionFields } from './types.ts';
export type { EntityTransitionFields } from './types.ts';
import type { Database } from '#src/store/index.ts';
import { Recorder } from '#src/orchestration/core/recorder.ts';
import { catchUpProjectorFor } from './projector.ts';
import { HIERARCHY_EDGES, type HierarchyKind } from './hierarchy-status.ts';
import { taskmgrSchema } from '#src/store/repositories/taskmgr/schema.ts';
import { newTaskmgrEventId } from './ids.ts';
import { listEntity, showEntity } from './read-entity.ts';
import type { EntityStateChangedKind, EntityStateChangedPayload } from '#src/store/guard/types.ts';

const TERMINAL = new Set(['DONE', 'VOID', 'ABANDONED']);
export function isTerminalEntityStatus(kind: string, status: string): boolean {
  const normalized = status.toUpperCase();
  if (kind === 'task') return ['COMPLETED', 'FAILED', 'ABANDONED'].includes(normalized);
  return (kind === 'project' || kind === 'prd' || kind === 'epic' || kind === 'story') && (TERMINAL.has(normalized) || normalized === 'ARCHIVED');
}
function policyError(code: string): Error { return Object.assign(new Error(code), { policy: true }); }

async function nonTerminalDescendants(db: Kysely<Database>, kind: string, id: string): Promise<boolean> {
  // Child foreign keys store the supplied identity's numeric surrogate, while CLI ids are text.
  // Resolve the parent once so the hierarchy guard cannot silently miss live children.
  const identity = await db.withSchema(taskmgrSchema()).selectFrom('identity_values').select('id').where('dimension', '=', kind).where('presence', '=', 'SUPPLIED').where('value', '=', id).executeTakeFirst();
  const parentIdentity = identity?.id === undefined ? undefined : String(identity.id);
  const [prds, epics, stories, tasks] = await Promise.all([
    listEntity(db, 'prd', {}, 10000),
    listEntity(db, 'epic', {}, 10000), listEntity(db, 'story', {}, 10000), listEntity(db, 'task', {}, 10000),
  ]);
  const descendants: Array<{ kind: string; status: unknown }> = kind === 'prd'
    ? await (async () => {
      // Identity surrogates are numeric; entity rows carry text ids, so map them explicitly.
      const rows = await db.withSchema(taskmgrSchema()).selectFrom('identity_values').select(['id', 'dimension', 'value']).where('presence', '=', 'SUPPLIED').where('dimension', 'in', ['epic', 'story']).execute();
      const surrogate = (dim: string, value: unknown) => String(rows.find((r) => r.dimension === dim && r.value === value)?.id);
      const prdEpics = epics.filter((x) => String(x.prdIdentityId) === parentIdentity);
      const epicSurrogates = new Set(prdEpics.map((e) => surrogate('epic', e.id)));
      const prdStories = stories.filter((s) => String(s.prdIdentityId) === parentIdentity || epicSurrogates.has(String(s.epicIdentityId)));
      const storySurrogates = new Set(prdStories.map((s) => surrogate('story', s.id)));
      return [
        ...prdEpics.map((x) => ({ kind: 'epic', status: x.status })),
        ...prdStories.map((x) => ({ kind: 'story', status: x.status })),
        ...tasks.filter((t) => storySurrogates.has(String(t.storyIdentityId))).map((x) => ({ kind: 'task', status: x.status })),
      ];
    })()
    : kind === 'epic'
    ? stories.filter((x) => String(x.epicIdentityId) === parentIdentity).map((x) => ({ kind: 'story', status: x.status }))
    : kind === 'story'
      ? tasks.filter((x) => String(x.storyIdentityId) === parentIdentity).map((x) => ({ kind: 'task', status: x.status }))
      : [
        ...prds.filter((x) => String(x.projectIdentityId) === parentIdentity).map((x) => ({ kind: 'prd', status: x.status })),
        ...epics.filter((x) => String(x.projectIdentityId) === parentIdentity).map((x) => ({ kind: 'epic', status: x.status })),
        ...stories.filter((x) => String(x.projectIdentityId) === parentIdentity).map((x) => ({ kind: 'story', status: x.status })),
        ...tasks.filter((x) => {
          const story = stories.find((s) => s.id === x.storyIdentityId);
          return story !== undefined && (String(story.projectIdentityId) === parentIdentity || (story.epicIdentityId !== null && epics.some((e) => String(e.id) === String(story.epicIdentityId) && String(e.projectIdentityId) === parentIdentity)));
        }).map((x) => ({ kind: 'task', status: x.status })),
      ];
  return descendants.some((x) => !isTerminalEntityStatus(x.kind, String(x.status)));
}

export async function transitionEntity(db: Kysely<Database>, kind: HierarchyKind, a: EntityTransitionFields): Promise<Record<string, unknown> | undefined> {
  const id = a[`${kind}-id`];
  if (!id) throw policyError(`${kind.toUpperCase()}_NOT_FOUND`);
  const current = await showEntity(db, kind, id);
  if (!current) throw policyError(`${kind.toUpperCase()}_NOT_FOUND`);
  const to = a.to?.toUpperCase();
  if (!to || !(HIERARCHY_EDGES[kind][String(current.status)] ?? []).includes(to)) throw policyError('ILLEGAL_TRANSITION');
  if (isTerminalEntityStatus(kind, to) && await nonTerminalDescendants(db, kind, id)) throw policyError(`${kind.toUpperCase()}_HAS_NON_TERMINAL_CHILDREN`);
  if (a.detail) {
    let detail: unknown; try { detail = JSON.parse(a.detail); } catch { throw policyError('INVALID_DETAIL'); }
    if (detail && typeof detail === 'object' && !Array.isArray(detail) && (detail as Record<string, unknown>).field === 'description') throw policyError('DESCRIPTION_AMENDMENT_REQUIRES_AMEND');
  }
  const payload: EntityStateChangedPayload = { entity_kind: kind as EntityStateChangedKind, entity_id: id, from_status: String(current.status), to_status: to, actor: a.actor!, detail: a.detail ? JSON.parse(a.detail) : {} };
  const recorder = await Recorder.open(`taskmgr-${kind}-${id}-${newTaskmgrEventId()}`, { agent_id: a.actor!, host_id: 'taskmgr-cli' });
  let eventId: string;
  try { eventId = (await recorder.record({ event_type: 'entity_state_changed', payload })).event_id; } finally { await recorder.close(); }
  await catchUpProjectorFor(db, eventId);
  return { event_id: eventId, entity: await showEntity(db, kind, id) };
}
