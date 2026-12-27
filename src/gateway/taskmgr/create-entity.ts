// The `create` half of the old harness/application/taskmgr/repository.ts, split out per the
// Layering rule: business/policy rules (parent-identity resolution, the three named policy
// refusals) live here in application/, with no SQL of their own; every database access goes
// through src/store/repositories/taskmgr/*.ts (typed Kysely builder) or
// src/store/repositories/registry-sql.ts (`product_registry`, which predates and keeps its
// own raw-pg-client style — this lane doesn't own or convert it). Field names, defaults, and
// the returned row shape are byte-identical to the original `create()` — CLI callers print
// these rows, so their keys are the camelCase column names since migration
// 20260924180000_camelcase_columns (owner decision C1) — EXCEPT the `product` default status, fixed below (TASK cli-bugs.2): the
// original default was uppercase 'ACTIVE', which the `product_registry` CHECK constraint
// (registry-sql.ts) has never accepted, so every `product create` without an explicit
// `--status` failed at insert. `--status` is validated against the same lowercase set in
// cli/commands/taskmgr.ts before this module is reached.
//
// project/prd/epic/story/task creation is now
// EVENT-FIRST. This function no longer writes those five tables directly — it resolves parent
// identities (read-only), appends exactly one `entity_state_changed` event through the harness's
// single append path (Recorder, backed by the same LeasedSessionWriter/event_stream every other
// producer uses), then runs one synchronous projector catch-up step so the row exists before
// this call returns (read-after-write for the CLI's unchanged output contract). `product` is
// unchanged: it is not an taskmgr entity, so it is not part of this event.
import type { Db } from '#src/store/index.ts';
import type { EntityFields } from './types.ts';
export type { EntityFields } from './types.ts';
import { taskmgrSchema } from '#src/store/repositories/taskmgr/schema.ts';
import { identityId } from '#src/store/repositories/taskmgr/identity.ts';
import { insertProductRegistryRow } from '#src/store/repositories/registry-sql.ts';
import { Recorder } from '#src/orchestration/core/recorder.ts';
import { catchUpProjectorFor } from './projector.ts';
import { now, newTaskmgrEventId } from './ids.ts';
import { showEntity } from './read-entity.ts';
import type { EntityStateChangedKind, EntityStateChangedPayload } from '#src/store/guard/types.ts';
import { validateContent } from './content.ts';

/**
 * TASK TDS-PROJECTOR-POISON-20260928-1: `detail.fields` keys that the read model's NOT NULL
 * columns (prisma schema Project/Prd/Epic/Story/Task + apply-event.ts's `f.x!` reads) require on
 * a CREATION event. createEntity validates these BEFORE opening the Recorder, so a malformed
 * create is refused with a named reason code and appends NO event — previously the event was
 * recorded first and the projector then threw on it forever (the poison-event wedge this task
 * fixes; see projector.ts's POISON-EVENT ISOLATION note).
 */
const REQUIRED_CREATE_FIELDS: Record<string, readonly string[]> = {
  project: ['productId', 'name'],
  prd: ['name', 'problem', 'solution', 'successCriteria', 'outOfScope'],
  epic: ['name'],
  story: ['title'],
  task: ['productId', 'title'],
};

/**
 * Matches the CLI's `err.policy===true` / reason-code dispatch (cli/commands/taskmgr.ts):
 * refused, exit 3, reason_code === the message. The reason code names the FIRST missing field
 * (`MISSING_REQUIRED_FIELD:<field>`), so the refusal is a named absence, never a silent one.
 */
function refuseMissingRequiredFields(kind: string, fields: Record<string, unknown>): void {
  const missing = (REQUIRED_CREATE_FIELDS[kind] ?? []).filter((f) => {
    const v = fields[f];
    return typeof v !== 'string' || v.trim() === '';
  });
  if (missing.length > 0) throw policyError(`MISSING_REQUIRED_FIELD:${missing[0]}`);
}

/** Matches the CLI's `err.policy===true` / reason-code dispatch (cli/commands/taskmgr.ts). */
function policyError(code: string): Error {
  return Object.assign(new Error(code), { policy: true });
}

/** One session per CLI invocation — a taskmgr mutation is not an orchestration run, so it gets its own, short-lived session id, exactly like bind-session.ts's one-off `child_pi_session_binding` append. */
function taskmgrSessionId(kind: string, entityId: string | undefined): string {
  return `taskmgr-${kind}-${entityId ?? 'unknown'}-${newTaskmgrEventId()}`;
}

export async function createEntity(db: Db, kind: string, a: EntityFields): Promise<Record<string, unknown> | undefined> {
  const t = now();
  const kdb = db.kyselyDb;

  if (kind === 'product') {
    await insertProductRegistryRow(db.pool, {
      productId: a['product-id'],
      repositoryPath: a['repository-path'],
      remote: a.remote || '',
      stateRoot: a['state-root'],
      status: a.status || 'active',
      policy: {},
    });
    return { ...a, createdByEventId: a['source-event-id'] || newTaskmgrEventId(), createdAt: t, updatedAt: t };
  }

  // Every other kind lives in the taskmgr schema; resolved lazily, after the 'product' branch
  // above has already returned, so a `product create` never touches (or even resolves) the
  // taskmgr schema at all — it writes only the product registry.
  taskmgrSchema(); // validates the schema (and refuses production under test) before any write
  const entityId = a[`${kind}-id`];
  let fields: Record<string, unknown>;
  let toStatus: string;
  const content = a.content === undefined ? undefined : await validateContent(kind as 'prd'|'epic'|'story'|'task', a.content);

  if (kind === 'project') {
    toStatus = a.status || 'ACTIVE';
    fields = { productId: a['product-id'], name: a.name, description: a.description, content };
  } else if (kind === 'prd') {
    const p = await identityId(kdb, 'project', a['project-id']);
    if (a['project-id'] && !p) throw policyError('PARENT_NOT_FOUND');
    toStatus = a.status || 'DRAFT';
    fields = {
      projectIdentityId: p, name: a.name, problem: a.problem, solution: a.solution,
      successCriteria: a['success-criteria'], outOfScope: a['out-of-scope'], content,
    };
  } else if (kind === 'epic') {
    const p = await identityId(kdb, 'project', a['project-id']);
    const d = await identityId(kdb, 'prd', a['prd-id']);
    if ((a['project-id'] && !p) || (a['prd-id'] && !d)) throw policyError('PARENT_NOT_FOUND');
    toStatus = a.status || 'DRAFT';
    fields = { projectIdentityId: p, prdIdentityId: d, name: a.name, description: a.description, content };
  } else if (kind === 'story') {
    const er = a['epic-id'];
    if (!er && !a['epic-absence-reason']) throw policyError('UNKNOWN_EPIC_WITHOUT_ABSENCE_REASON');
    if (er && a['epic-absence-reason']) throw policyError('SUPPLIED_EPIC_WITH_ABSENCE_REASON');
    const p = await identityId(kdb, 'project', a['project-id']);
    const d = await identityId(kdb, 'prd', a['prd-id']);
    const e = await identityId(kdb, 'epic', er);
    if ((a['project-id'] && !p) || (a['prd-id'] && !d) || (er && !e)) throw policyError('PARENT_NOT_FOUND');
    toStatus = a.status || 'DRAFT';
    fields = {
      projectIdentityId: p, prdIdentityId: d, epicIdentityId: e,
      epicAbsenceReason: er ? null : (a['epic-absence-reason'] ?? null),
      title: a.title, description: a.description, content,
    };
  } else if (kind === 'task') {
    const s = await identityId(kdb, 'story', a['story-id']);
    if (a['story-id'] && !s) throw policyError('PARENT_NOT_FOUND');
    toStatus = a.status || 'proposed';
    fields = {
      // The RHS reads the renamed `--task-card` flag; the `briefPath` key on the LEFT is the
      // entity_state_changed event's `detail.fields` name and is intentionally unchanged (event
      // payload shape is a separate concern from the DB column — see the Phase 4C item 2 DB
      // migration's own comment).
      productId: a['product-id'], storyIdentityId: s, title: a.title, description: a.description ?? null, briefPath: a['task-card'] ?? null,
      priority: a.priority ? Number(a.priority) : null,
      requiredProvider: a['required-provider'] ?? null, requiredModel: a['required-model'] ?? null,
      requiredThinking: a['required-thinking'] ?? null,
      ownedPaths: a['owned-paths'] === undefined ? undefined : a['owned-paths'].split(',').map((path) => path.trim()),
      checkCommand: a['check-command-json'] ?? null, reversibility: a.reversibility ?? null,
      estimatedCost: a['estimated-cost'] ?? null, content,
    };
  } else {
    throw new Error(`internal error: unsupported taskmgr kind ${kind}`);
  }

  // Validate BEFORE any write: no Recorder session, no event_stream append, for a create that
  // could never project (TASK TDS-PROJECTOR-POISON-20260928-1 red-first contract).
  refuseMissingRequiredFields(kind, fields);

  const payload: EntityStateChangedPayload = {
    entity_kind: kind as EntityStateChangedKind,
    entity_id: entityId!,
    from_status: null,
    to_status: toStatus,
    actor: a.actor!,
    detail: { fields, ...(a['validated-owner-exception'] ? { owner_exception: JSON.parse(a['validated-owner-exception']) } : {}) },
  };
  const recorder = await Recorder.open(taskmgrSessionId(kind, entityId), { agent_id: a.actor!, host_id: 'taskmgr-cli' });
  let eventId: string;
  try {
    eventId = (await recorder.record({ event_type: 'entity_state_changed', payload })).event_id;
  } finally {
    await recorder.close();
  }
  await catchUpProjectorFor(kdb, eventId);

  return showEntity(kdb, kind, entityId!);
}
