// The `list`/`show` dispatch from the old harness/application/taskmgr/repository.ts, split per
// the layering rule: table routing by `kind` lives here (no SQL), delegating to
// src/store/repositories/taskmgr/*.ts. `kind==='product'` routes to the product registry
// (src/store/repositories/registry-kysely.ts, table `product_registry`) instead of a taskmgr
// table — products aren't a taskmgr entity. This replaces an earlier, untested crash path
// (`NOT_A_TABLE`) where `product` had no branch here at all.
import { sql, type Kysely } from 'kysely';
import type { Database } from '#src/store/index.ts';
import { qschema, taskmgrSchema } from '#src/store/repositories/taskmgr/schema.ts';
import { listProjects, getProjectById } from '#src/store/repositories/taskmgr/project.ts';
import { listPrds, getPrdById } from '#src/store/repositories/taskmgr/prd.ts';
import { listEpics, getEpicById } from '#src/store/repositories/taskmgr/epic.ts';
import { listStories, getStoryById } from '#src/store/repositories/taskmgr/story.ts';
import { listTasks, getTaskById } from '#src/store/repositories/taskmgr/task.ts';
import { listProductRegistry, getProductRegistryById } from '#src/store/repositories/registry-kysely.ts';
import type { EntityListFilters } from '#src/store/repositories/taskmgr/list-filters.ts';

const NOT_A_TABLE = () => new TypeError(`Cannot destructure property 'table' of 'cols(...)' as it is undefined.`);

async function productEntityIds(db: Kysely<Database>, kind: 'prd' | 'epic' | 'story', productId: string): Promise<Set<string>> {
  const s = qschema();
  const projects = sql.raw(`${s}."projects"`);
  const prds = sql.raw(`${s}."prds"`);
  const epics = sql.raw(`${s}."epics"`);
  const stories = sql.raw(`${s}."stories"`);
  const identities = sql.raw(`${s}."identity_values"`);
  const projectOf = (identityColumn: string, entityAlias = 'e') => sql`exists (select 1 from ${identities} pi join ${projects} p on p."id" = pi."value" where pi."id" = ${sql.raw(`${entityAlias}."${identityColumn}"`)} and pi."dimension" = 'project' and pi."presence" = 'SUPPLIED' and p."productId" = ${productId} and p."deletedAt" is null)`;
  const prdProject = (prdIdentity: ReturnType<typeof sql.raw>) => sql`exists (select 1 from ${identities} ri join ${prds} pr on pr."id" = ri."value" where ri."id" = ${prdIdentity} and ri."dimension" = 'prd' and ri."presence" = 'SUPPLIED' and ${projectOf('projectIdentityId', 'pr')})`;
  const query = kind === 'prd'
    ? sql<{ id: string }>`select e."id" from ${prds} e where ${projectOf('projectIdentityId')}`
    : kind === 'epic'
      ? sql<{ id: string }>`select e."id" from ${epics} e where ${projectOf('projectIdentityId')} or ${prdProject(sql.raw('e."prdIdentityId"'))}`
      : sql<{ id: string }>`select e."id" from ${stories} e where ${projectOf('projectIdentityId')} or ${prdProject(sql.raw('e."prdIdentityId"'))} or exists (select 1 from ${identities} ei join ${epics} ep on ep."id" = ei."value" where ei."id" = e."epicIdentityId" and ei."dimension" = 'epic' and ei."presence" = 'SUPPLIED' and (${projectOf('projectIdentityId', 'ep')} or ${prdProject(sql.raw('ep."prdIdentityId"'))}))`;
  const result = await query.execute(db);
  return new Set(result.rows.map((row) => row.id));
}

export async function listEntity(
  db: Kysely<Database>,
  kind: string,
  filters: EntityListFilters,
  limit: number,
): Promise<Record<string, unknown>[]> {
  if (kind === 'product') return listProductRegistry(db, filters, limit) as unknown as Promise<Record<string, unknown>[]>;
  const schema = taskmgrSchema();
  if (kind === 'project') return listProjects(db, schema, filters, limit) as unknown as Promise<Record<string, unknown>[]>;
  if ((kind === 'prd' || kind === 'epic' || kind === 'story') && filters.productId !== undefined) {
    const ids = await productEntityIds(db, kind, filters.productId);
    const rows = kind === 'prd'
      ? await listPrds(db, schema, { ...filters, productId: undefined }, limit, ids)
      : kind === 'epic'
        ? await listEpics(db, schema, { ...filters, productId: undefined }, limit, ids)
        : await listStories(db, schema, { ...filters, productId: undefined }, limit, ids);
    return rows as unknown as Record<string, unknown>[];
  }
  if (kind === 'prd') return listPrds(db, schema, filters, limit) as unknown as Promise<Record<string, unknown>[]>;
  if (kind === 'epic') return listEpics(db, schema, filters, limit) as unknown as Promise<Record<string, unknown>[]>;
  if (kind === 'story') return listStories(db, schema, filters, limit) as unknown as Promise<Record<string, unknown>[]>;
  if (kind === 'task') return listTasks(db, schema, filters, limit) as unknown as Promise<Record<string, unknown>[]>;
  throw NOT_A_TABLE();
}

export async function showEntity(db: Kysely<Database>, kind: string, key: string): Promise<Record<string, unknown> | undefined> {
  if (kind === 'product') return getProductRegistryById(db, key) as unknown as Promise<Record<string, unknown> | undefined>;
  const schema = taskmgrSchema();
  if (kind === 'project') return getProjectById(db, schema, key) as unknown as Promise<Record<string, unknown> | undefined>;
  if (kind === 'prd') return getPrdById(db, schema, key) as unknown as Promise<Record<string, unknown> | undefined>;
  if (kind === 'epic') return getEpicById(db, schema, key) as unknown as Promise<Record<string, unknown> | undefined>;
  if (kind === 'story') return getStoryById(db, schema, key) as unknown as Promise<Record<string, unknown> | undefined>;
  if (kind === 'task') return getTaskById(db, schema, key) as unknown as Promise<Record<string, unknown> | undefined>;
  throw NOT_A_TABLE();
}
