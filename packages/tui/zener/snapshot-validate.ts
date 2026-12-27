// Contract validator: structural checks of a v1.1 snapshot. Used by the CLI before writing and by the tests.
import { SNAPSHOT_SCHEMA } from './snapshot-types.ts';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
export function validateSnapshot(x: unknown): string[] {
  const errs: string[] = [];
  if (!isObj(x)) return ['snapshot is not an object'];
  const need = (cond: boolean, msg: string): void => { if (!cond) errs.push(msg); };
  need(x.schema === SNAPSHOT_SCHEMA, `schema must be ${SNAPSHOT_SCHEMA}`);
  need(typeof x.schemaMinor === 'number', 'schemaMinor must be a number');
  need(typeof x.generatedAt === 'string' && ISO.test(x.generatedAt), 'generatedAt must be ISO-8601 UTC');
  for (const k of ['source', 'rules', 'totals', 'unassigned', 'executions', 'freshness', 'activity', 'core', 'scopes']) need(isObj(x[k]), `${k} must be an object`);
  for (const k of ['products', 'projects', 'tasks', 'attention', 'agents']) need(Array.isArray(x[k]), `${k} must be an array`);
  if (errs.length > 0) return errs;
  const products = x.products as Array<Record<string, unknown>>; const scopes = x.scopes as Record<string, Record<string, unknown>>;
  for (const p of products) { need(typeof p.id === 'string', 'product.id'); need(isObj(p.taskCounts) && isObj(p.openCounts), `product ${String(p.id)} counts`); }
  for (const p of x.projects as Array<Record<string, unknown>>) {
    need(typeof p.id === 'string' && isObj(p.taskCounts) && isObj(p.needsAttention) && Array.isArray(p.running), `project ${String(p.id)} fields`);
    need(p.runningSource === 'executions' || p.runningSource === 'dispatched-tasks', `project ${String(p.id)} runningSource`);
    need(p.productId === null || typeof p.productId === 'string', `project ${String(p.id)} productId nullable string`);
  }
  for (const t of x.tasks as Array<Record<string, unknown>>) { need(typeof t.id === 'string' && typeof t.status === 'string' && ISO.test(String(t.updatedAt)), `task ${String(t.id)} fields`); need(t.productId === null || typeof t.productId === 'string', `task ${String(t.id)} productId`); }
  for (const [id, sc] of Object.entries(scopes)) {
    need(sc.productId === id, `scope ${id} productId`);
    for (const k of ['totals', 'openCounts', 'needsAttention', 'executions', 'freshness', 'activity']) need(isObj(sc[k]), `scope ${id}.${k}`);
    for (const k of ['groups', 'tasks', 'attention', 'running', 'agents', 'projectIds']) need(Array.isArray(sc[k]), `scope ${id}.${k}`);
    for (const t of (sc.tasks as Array<Record<string, unknown>>)) need(t.productId === id, `scope ${id}: task ${String(t.id)} belongs to ${String(t.productId)} (scope isolation)`);
  }
  if (x.slice !== null && x.slice !== undefined) { need(typeof x.slice === 'string' && Object.keys(scopes).join() === x.slice, 'a slice carries exactly its own scope'); for (const sc of Object.values(scopes)) need(sc.tasksComplete === true && sc.tasksTruncated === false, 'a slice has the complete task list'); }
  need(isObj(x.orphaned) && Array.isArray((x.orphaned as Record<string, unknown>).groups), 'orphaned.groups must be an array');
  if (isObj(x.orphaned)) for (const g of ((x.orphaned as Record<string, unknown>).groups as Array<Record<string, unknown>>)) { need(typeof g.missingProjectId === 'string' && Array.isArray(g.prds) && Array.isArray(g.epics) && Array.isArray(g.stories) && isObj(g.taskCounts), `orphan group ${String(g.missingProjectId)} fields`); }
  const core = x.core as Record<string, unknown>;
  need(Array.isArray(core.products) && Array.isArray(core.stuck) && Array.isArray(core.warnings), 'core arrays');
  need(core.budgets === null || Array.isArray(core.budgets), 'core.budgets nullable array'); need(core.ownerDecisions === null || Array.isArray(core.ownerDecisions), 'core.ownerDecisions nullable array');
  return errs;
}
