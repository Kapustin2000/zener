// cli/commands/status.ts — `harness observe status`: read-only view of task records.
// Reads committed events from the store, NEVER mutates. Record snapshots are
// carried in every lifecycle event payload (written by run/close/retry), so
// status reconstructs each task's latest state without touching any shard.
//
// E9-T7: the store reads and the per-run view reconstruction live in the
// application seam (src/gateway/reads/queries.ts); this command only parses flags
// and renders. The read helpers stay re-exported here because start-harness
// and the stop command import them from this module.

import type { Command, CommandContext, CommandResult } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import {
  latestTaskViewsByRun, readStoreEvents, readStoreEventsDetailed,
} from '../../../../src/gateway/reads/queries.ts';
import type { ScopedReadDisclosure, TaskView } from '../../../../src/gateway/reads/types.ts';
import { effectiveTaskState } from '../../../../src/gateway/reads/queries.ts';
import { StoreUnavailableError } from '../../../../src/gateway/reads/postgres-reader.ts';
import { Db } from '../../../../src/store/index.ts';
import { listEntity } from '../../../../src/gateway/taskmgr/read-entity.ts';

export { latestTaskViews, latestTaskViewsByRun, readStoreEvents } from '../../../../src/gateway/reads/queries.ts';
export type { TaskView } from '../../../../src/gateway/reads/types.ts';

// A value flag's string value, or undefined when absent. Empty strings are a
// usage error at the call site (an empty selector must never silently widen).
function selector(flags: Map<string, string | true>, name: string): string | undefined {
  const v = flags.get(name);
  return typeof v === 'string' ? v : undefined;
}

function describeSelectors(taskId?: string, runId?: string, paneId?: string): string {
  return [taskId !== undefined && `task ${taskId}`, runId !== undefined && `run ${runId}`, paneId !== undefined && `pane ${paneId}`]
    .filter((s): s is string => typeof s === 'string').join(', ');
}

function byTaskThenRun(a: TaskView, b: TaskView): number {
  return a.record.task_id.localeCompare(b.record.task_id) || a.record.run_id.localeCompare(b.record.run_id);
}

// S18-INERT-FLAGS: the flag contract is a single exported constant so the
// test suite can hold the parser to the PROPERTY that no accepted flag is
// silently inert (status.test.ts). A name in these lists is either honoured
// by this command, refused below, or accepted only as dispatcher-owned
// pass-through (--help and --store are honoured by cli/harness.ts main()).
export const STATUS_FLAG_SPEC = {
  value: ['task-id', 'run-id', 'pane-id', 'product'],
  boolean: ['json', 'help', 'dry-run', 'follow'],
} as const;

// S18-INERT-FLAGS: a declared flag this command does not honour is REFUSED
// with the reason, never silently ignored — silent acceptance asserts a
// capability that does not exist. The names stay in the spec so the refusal
// can be specific instead of a generic unknown-flag error that reads like a
// typo. REJECTED over implemented because: status is a read-only snapshot
// (every I/O call on its path is a read), so there is no mutating mode for
// --dry-run to rehearse; and a watch loop would be a new capability invented
// to justify a stray parser entry, not a missing one.
const REFUSED_FLAGS: ReadonlyMap<string, string> = new Map([
  ['dry-run', 'status is a read-only snapshot: it never mutates, so there is no run to rehearse'],
  ['follow', 'status renders one snapshot and exits: no watch mode exists'],
]);

export const status: Command =
  async (ctx) => {
    const parsed = parseFlags(ctx.argv, STATUS_FLAG_SPEC);
    if ('error' in parsed) {
      ctx.stderr(`harness status: ${parsed.error}`);
      return { exitCode: 2 };
    }
    const flags = parsed.parsed.flags;
    // Refusal fires BEFORE any rendering: a refused invocation must produce
    // no records, and the message must name the flag it refused.
    for (const [name, why] of REFUSED_FLAGS) {
      if (flags.has(name)) {
        ctx.stderr(`harness status: refusing --${name}: ${why}`);
        return { exitCode: 2 };
      }
    }
    const taskId = selector(flags, 'task-id');
    const runId = selector(flags, 'run-id');
    const paneId = selector(flags, 'pane-id');
    const productId = selector(flags, 'product');
    for (const [name, value] of [['task-id', taskId], ['run-id', runId], ['pane-id', paneId], ['product', productId]] as const) {
      if (value === '') {
        ctx.stderr(`harness status: --${name} requires a non-empty value`);
        return { exitCode: 2 };
      }
    }
    const json = flags.has('json');
    if (productId !== undefined) {
      if (ctx.productRegistry === undefined) {
        ctx.stderr('harness status: PRODUCT_REGISTRY_REQUIRED: Product isolation requires --registry <path>; the existing unscoped-store fallback is refused');
        return { exitCode: 3 };
      }
      if (ctx.productRegistry.getProduct(productId) === undefined) {
        ctx.stderr(`harness status: PRODUCT_NOT_FOUND: Product id '${productId}' is not registered`);
        return { exitCode: 3 };
      }
    }

    // S18-SCOPED-READ-DISCLOSE: the detailed read returns the SAME events the
    // plain read returned, plus what the product scope withheld and why. The
    // filtering semantics are unchanged — scoping still excludes UNKNOWN and
    // other-product events — but the exclusion is now DISCLOSED, never silent.
    let read: Awaited<ReturnType<typeof readStoreEventsDetailed>>;
    try {
      read = await readStoreEventsDetailed(productId, ctx.eventReader?.());
    } catch (error) {
      if (!(error instanceof StoreUnavailableError)) throw error;
      ctx.stderr(`harness status: STORE_READ_FAILED: ${error.message}`);
      return { exitCode: 1 };
    }
    const events = read.events;
    // Per-run views: runs sharing a task_id are reported SEPARATELY, never
    // collapsed into one silently-picked record (US014-T41, IA-003).
    let views = latestTaskViewsByRun(events);
    if (taskId !== undefined) views = views.filter((v) => v.record.task_id === taskId);
    if (runId !== undefined) views = views.filter((v) => v.record.run_id === runId);
    if (paneId !== undefined) views = views.filter((v) => v.record.pane_id === paneId);
    views.sort(byTaskThenRun);

    if (views.length === 0) {
      if (taskId === undefined && runId === undefined && paneId === undefined) {
        // An empty scoped view is exactly where silence would lie hardest:
        // '(no task records)' must never read as 'this product has no history'.
        if (read.disclosure !== null) discloseScope(ctx, read.disclosure);
        emit(ctx, json, views);
        return { exitCode: 0 };
      }
      if (taskId !== undefined && runId === undefined && paneId === undefined) {
        const hasEvents = events.some((ev) => ev.task_id === taskId || ev.correlation?.task_id === taskId);
        if (hasEvents) {
          ctx.stderr(`harness status: events found for task ${taskId}, but no task record snapshot is recorded`);
          return { exitCode: 1 };
        }
        // Lifecycle events describe spawned attempts; planning creates taskmgr rows
        // before any lifecycle run exists. Resolve that named absence from the same
        // taskmgr read model used by observe dashboard.
        const db = new Db();
        try {
          const task = (await listEntity(db.kyselyDb, 'task', {}, 10000))
            .find((candidate) => candidate.id === taskId);
          if (task === undefined) {
            ctx.stderr(`harness status: no events or record for task ${taskId}`);
            return { exitCode: 1 };
          }
          if (json) ctx.stdout(JSON.stringify({ taskmgr: task, lifecycle: 'no lifecycle runs yet' }));
          else ctx.stdout(
            `task_id=${taskId} status=${String(task.status ?? 'UNKNOWN')} product=${String(task.productId ?? 'UNKNOWN')} ` +
            `provider=${String(task.requiredProvider ?? 'UNKNOWN')} model=${String(task.requiredModel ?? 'UNKNOWN')} ` +
            `thinking=${String(task.requiredThinking ?? 'UNKNOWN')} title=${String(task.title ?? 'UNKNOWN')} — no lifecycle runs yet`,
          );
          return { exitCode: 0 };
        } catch (error) {
          ctx.stderr(`harness status: TASKMGR_READ_FAILED: ${error instanceof Error ? error.message : String(error)}`);
          return { exitCode: 1 };
        } finally { await db.close(); }
      }
      ctx.stderr(`harness status: no record matches ${describeSelectors(taskId, runId, paneId)}`);
      return { exitCode: 1 };
    }
    if (taskId !== undefined && runId === undefined && paneId === undefined) {
      const runCount = new Set(views.map((v) => v.record.run_id)).size;
      if (runCount > 1) {
        ctx.stderr(
          `harness status: note: task ${taskId} resolves to ${runCount} runs; ` +
          'reporting each run separately — pass --run-id to narrow to one',
        );
      }
    }
    if (read.disclosure !== null) discloseScope(ctx, read.disclosure);
    emit(ctx, json, views, spawnEvidenceByRun(events));
    return { exitCode: 0 };
  };

// S18-SCOPED-READ-DISCLOSE: name the excluded remainder ON THE RECORD, in two
// buckets that must never be collapsed: events with NO product_id are product
// UNKNOWN — attributable to NO product, the queried one included — while
// excluded other-product events carry a DIFFERENT named product_id. Unknown is
// never inferred to belong to the queried product; that inference is the same
// defect this disclosure exists to end, pointed the other way.
function discloseScope(ctx: CommandContext, d: ScopedReadDisclosure): void {
  ctx.stderr(
    `harness status: product scope '${d.product_id}': excluded_unknown=${d.excluded_unknown} ` +
    `(committed events with no product_id — product UNKNOWN, attributable to no product, this one included) ` +
    `excluded_other_product=${d.excluded_other_product} ` +
    '(committed events belonging to a different product); neither is shown',
  );
}

// zb-t02: the displayed state matches the Store fold — a run_end verdict
// (run_outcome, e.g. 'voided') governs a run whose record snapshot is still
// non-terminal, so a voided run is never displayed as `state=admitted` again.
function displayState(v: TaskView): string {
  return effectiveTaskState(v);
}

// S1106: the Z2 spawn_evidence stored on a run's child_admitted (module, cwd_realpath,
// agent source + definition hash, parent run). Read-only, latest admission per run wins.
function spawnEvidenceByRun(events: readonly { event_type?: string; run_id?: unknown; correlation?: { run_id?: unknown }; payload?: unknown }[]): Map<string, Record<string, unknown>> {
  const byRun = new Map<string, Record<string, unknown>>();
  for (const ev of events) {
    if (ev.event_type !== 'child_admitted') continue;
    const runId = typeof ev.run_id === 'string' ? ev.run_id : ev.correlation?.run_id;
    const payload = ev.payload as Record<string, unknown> | null | undefined;
    const se = payload?.['spawn_evidence'];
    if (typeof runId === 'string' && se !== null && typeof se === 'object') byRun.set(runId, se as Record<string, unknown>);
  }
  return byRun;
}

function spawnEvidenceLine(se: Record<string, unknown>): string {
  const field = (v: unknown): string => (typeof v === 'string' && v.length > 0 ? v : '-');
  const chunks = Array.isArray(se['definition_hash_chunks']) ? se['definition_hash_chunks'].map(String).join('') : undefined;
  const srcSha = Array.isArray(se['agent_source_sha256_chunks']) ? se['agent_source_sha256_chunks'].map(String).join('') : undefined;
  return `  spawn_evidence module=${field(se['module'])} cwd_realpath=${field(se['cwd_realpath'])} ` +
    `agent_source=${field(se['agent_source_path'])} agent_id=${field(se['agent_id'])} definition_hash=${chunks === undefined || chunks.length === 0 ? '-' : chunks} ` +
    `parent_run=${field(se['parent_run'])}` +
    (se['core'] === undefined && se['project_type'] === undefined && se['agent_source_sha256_chunks'] === undefined ? '' :
      ` core=${field(se['core'])} project_type=${field(se['project_type'])} agent_source_sha256=${srcSha === undefined || srcSha.length === 0 ? '-' : srcSha}`);
}

function emit(ctx: CommandContext, json: boolean, views: readonly TaskView[], spawnByRun: ReadonlyMap<string, Record<string, unknown>> = new Map()): void {
  if (json) {
    ctx.stdout(JSON.stringify(views.map((v) => ({
      task_id: v.record.task_id,
      run_id: v.record.run_id,
      session_id: v.record.session_id,
      state: displayState(v),
      run_outcome: v.run_outcome,
      attempt: v.record.attempt,
      provider: v.record.provider,
      model: v.record.model,
      thinking: v.record.thinking,
      tab_id: v.record.tab_id,
      pane_id: v.record.pane_id,
      updated_at: v.record.updated_at,
      last_event_at: v.last_event_at,
      last_event_type: v.last_event_type,
      spawn_evidence: spawnByRun.get(v.record.run_id) ?? null,
    }))));
    return;
  }
  if (views.length === 0) {
    ctx.stdout('(no task records)');
    return;
  }
  for (const v of views) {
    ctx.stdout(
      `task_id=${v.record.task_id} run_id=${v.record.run_id} state=${displayState(v)} attempt=${v.record.attempt} ` +
      `provider=${v.record.provider} model=${v.record.model} ` +
      `tab_id=${v.record.tab_id ?? '-'} pane_id=${v.record.pane_id ?? '-'} ` +
      `last_event=${v.last_event_type}@${v.last_event_at}`,
    );
    const se = spawnByRun.get(v.record.run_id);
    if (se !== undefined) ctx.stdout(spawnEvidenceLine(se));
  }
}
