// packages/cli/commands/observe/snapshot.ts — `harness observe snapshot --json`: one read-only
// export of the STATE tables (products, projects, prds, epics, stories, tasks, agents,
// agent_executions + identity_values) for the Zener UIs. Never reads event_stream, never calls
// readAllEvents, never runs a projector, never writes. Contract:
import type { Command } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import { Db } from '../../../../src/store/index.ts';
import { listEntity } from '../../../../src/gateway/taskmgr/read-entity.ts';
import { taskmgrSchema } from '../../../../src/store/repositories/taskmgr/schema.ts';
import { executionsSchema } from '../../../../src/store/repositories/executions/schema.ts';
import { listExecutions } from '../../../../src/store/repositories/executions/list.ts';
import { buildSnapshot } from '../../../tui/zener/snapshot-build.ts';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { validateSnapshot } from '../../../tui/zener/snapshot-validate.ts';
import type { ExtrasDecision } from '../../../tui/zener/snapshot-types.ts';

export const SNAPSHOT_FLAG_SPEC = { value: ['out', 'decisions', 'slice'], boolean: ['json', 'help'] } as const;
const LIMIT = 100000;
const HELP = `harness observe snapshot — read-only state snapshot for Zener UIs (state tables only)

Usage: node packages/cli/harness.ts observe snapshot --json [--out FILE]
  --json      print the snapshot JSON to stdout (default output)
  --out FILE  write the snapshot to FILE atomically (tmp + rename); stdout stays empty
  --slice ID  per-product SLICE: only that product's scope, with its COMPLETE task list (no bound); core stays. Used by the UI when a product is open
  --decisions FILE  owner-decisions file (zener-extras/1 or a JSON array) merged into core.ownerDecisions; not a Store read
`;

export const snapshot: Command = async (ctx) => {
  const parsed = parseFlags(ctx.argv, SNAPSHOT_FLAG_SPEC);
  if ('error' in parsed) { ctx.stderr(`harness observe snapshot: ${parsed.error}`); return { exitCode: 2 }; }
  const flags = parsed.parsed.flags;
  if (flags.has('help')) { ctx.stdout(HELP); return { exitCode: 0 }; }
  const started = Date.now();
  const db = new Db();
  try {
    const kdb = db.kyselyDb;
    const [products, projects, prds, epics, stories, tasks, identityRows, executions] = await Promise.all([
      listEntity(kdb, 'product', {}, LIMIT), listEntity(kdb, 'project', {}, LIMIT), listEntity(kdb, 'prd', {}, LIMIT),
      listEntity(kdb, 'epic', {}, LIMIT), listEntity(kdb, 'story', {}, LIMIT), listEntity(kdb, 'task', {}, LIMIT),
      kdb.selectFrom('identity_values').select(['id', 'value']).where('presence', '=', 'SUPPLIED').execute(),
      listExecutions(kdb, executionsSchema()),
    ]);
    const truncatedReads = Object.entries({ products, projects, prds, epics, stories, tasks }).filter(([, v]) => v.length >= LIMIT).map(([k]) => k);
    let decisions: ExtrasDecision[] | null = null;
    const decFile = flags.get('decisions');
    if (typeof decFile === 'string') {
      const raw = JSON.parse(await readFile(decFile, 'utf8')) as unknown;
      decisions = Array.isArray(raw) ? (raw as ExtrasDecision[]) : ((raw as { ownerDecisions?: ExtrasDecision[] }).ownerDecisions ?? []);
    }
    const identity = new Map<string, string>();
    for (const r of identityRows) if (r.value !== null) identity.set(String(r.id), r.value);
    const sliceFlag = flags.get('slice');
    const sliceProduct = typeof sliceFlag === 'string' ? sliceFlag : undefined;
    if (sliceProduct !== undefined && !products.some((p) => (p as { id?: unknown }).id === sliceProduct)) {
      ctx.stderr(`harness observe snapshot: unknown product '${sliceProduct}' (known: ${products.map((p) => String((p as { id?: unknown }).id)).join(', ')})`);
      return { exitCode: 2 };
    }
    const snap = buildSnapshot({
      products, projects, prds, epics, stories, tasks, identity,
      agents: [], // agent catalog left the engine (agents are files); field kept for the snapshot contract
      executions, decisions, now: ctx.now?.() ?? new Date(),
      source: { schema: taskmgrSchema() }, buildMs: Date.now() - started, truncatedReads,
    }, { sliceProduct });
    const problems = validateSnapshot(snap);
    if (problems.length > 0) { ctx.stderr(`harness observe snapshot: SNAPSHOT_CONTRACT_VIOLATION: ${problems.slice(0, 5).join('; ')}`); return { exitCode: 1 }; }
    const text = JSON.stringify(snap);
    const out = flags.get('out');
    if (typeof out === 'string') { const tmp = `${out}.tmp`; await writeFile(tmp, text + '\n'); await rename(tmp, out); }
    else ctx.stdout(text);
    return { exitCode: 0 };
  } catch (error) {
    ctx.stderr(`harness observe snapshot: SNAPSHOT_READ_FAILED: ${error instanceof Error ? error.message : String(error)}`);
    return { exitCode: 1 };
  } finally { await db.close(); }
};
