// `harness planning wave`: schedule a dependency-aware DAG for a taskmgr product.
// THIN ADAPTER (Epic 9 seam): parse flags → read the product's task graph from
// taskmgr → build a RunRequest → call the application seam (harness/app) →
// render → map the outcome to an exit code. The scheduler invocation,
// Recorder lifecycle, and `--recover` (run+pane cleanup, US014-T37/IA-006)
// live behind the seam; this file owns flags, rendering, and exit codes (B3).
//
// Decision: the `--graph <file>` JSON path is deleted (0 real
// consumers). `--product` reading from taskmgr is now the only source; the
// `--taskmgr-db` flag is gone since there is no other mode to opt out of.
//
// Exit codes: 0 ok · 1 operational failure / failed tasks / recovery refusal
// · 2 usage/validation. No `3` on this command.
import path from 'node:path';
import { createPaneOutputSource } from '../../../../src/communication/intercom/pane-output-source.ts';
import type { Command, CommandContext, CommandResult } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import { createProcessIntercomSource } from '#cli/bridges/intercom-source.ts';
import { protocolIntercom } from '../../../../src/communication/intercom/protocol-channel.ts';
import { parseMaxConcurrency } from '../../../../src/gateway/composition/local-harness.ts';
import { createProductionLocalHarness } from '../../../../src/gateway/composition/production.ts';
import type { Clock, TaskOutcome, TaskRequest } from '../../../../src/gateway/contract.ts';
import type { ProductRegistry } from '../../../../src/gateway/contract.ts';
import { inheritedEnv } from '../../../../src/config/env.ts';
import { Db } from '../../../../src/store/index.ts';
import { taskmgrSchema } from '../../../../src/store/repositories/taskmgr/schema.ts';
import { readTaskmgrWaveRequests } from '#cli/bridges/taskmgr-wave-graph.ts';
import { preflightWorkspace } from '../../../../src/gateway/composition/workspace-preflight.ts';

export const WAVE_FLAG_SPEC = {
  value: ['parent-session', 'product', 'agent-file', 'workspace', 'run-id', 'task-id', 'protect', 'max-concurrency', 'protocol-dir', 'taskmgr-schema'],
  boolean: ['json', 'recover', 'auto-refill', 'abort-on-workspace-missing'],
} as const;

async function recover(ctx: CommandContext, f: Map<string, string | true>): Promise<CommandResult> {
  const runId = f.get('run-id');
  if (typeof runId !== 'string' || !runId) {
    ctx.stderr('harness wave: --recover requires --run-id <run_id>');
    return { exitCode: 2 };
  }
  const taskFilter = f.get('task-id');
  const taskId = typeof taskFilter === 'string' && taskFilter ? taskFilter : undefined;
  const protectedTabs = typeof f.get('protect') === 'string'
    ? (f.get('protect') as string).split(',').filter(Boolean)
    : [];
  const harness = createProductionLocalHarness({
    dbEnv: inheritedEnv(),
    cwd: ctx.cwd,
    ...(ctx.executor !== undefined ? { runtime: { executor: ctx.executor } } : {}),
    clock: { now: ctx.now ?? (() => new Date()) },
  });
  const outcome = await harness.cancelRun(runId, {
    ...(taskId !== undefined ? { taskId } : {}),
    protectedTabs,
  });
  if (outcome.kind === 'invalid') {
    ctx.stderr(`harness wave: ${outcome.reason}`);
    return { exitCode: 2 };
  }
  if (outcome.kind === 'failed') {
    ctx.stderr(`harness wave: ${outcome.detail}`);
    return { exitCode: 1 };
  }
  for (const failure of outcome.failedClose) {
    ctx.stderr(`harness wave: recover ${failure.taskId}: ${failure.error}`);
  }
  const failed = outcome.failedClose.map((x) => x.taskId);
  if (f.has('json')) {
    ctx.stdout(JSON.stringify({
      recovery: 'run+pane', run_id: outcome.runId,
      recovered: outcome.recovered, failed,
    }));
  } else {
    ctx.stdout(`recovered=${outcome.recovered.join(',') || '-'} failed=${failed.join(',') || '-'}`);
  }
  return { exitCode: failed.length === 0 ? 0 : 1 };
}

export const wave: Command = async (ctx) => {
  const parsed = parseFlags(ctx.argv, WAVE_FLAG_SPEC);
  if ('error' in parsed) { ctx.stderr(`harness wave: ${parsed.error}`); return { exitCode: 2 }; }
  const f = parsed.parsed.flags;
  if (f.has('recover')) return recover(ctx, f);
  const parent = f.get('parent-session');
  const product = f.get('product');
  const taskmgrSchemaFlag = f.get('taskmgr-schema');
  if (typeof parent !== 'string' || !parent || typeof product !== 'string' || product.length === 0) {
    ctx.stderr('harness wave: --product and --parent-session are required');
    return { exitCode: 2 };
  }
  if (typeof f.get('agent-file') !== 'string' || f.get('agent-file') === '') {
    ctx.stderr('harness wave: --agent-file is required (the leaf agent definition every task is launched with)');
    return { exitCode: 2 };
  }
  if (typeof taskmgrSchemaFlag === 'string' && !/^[a-z_][a-z0-9_]*$/.test(taskmgrSchemaFlag)) {
    ctx.stderr('harness wave: invalid --taskmgr-schema'); return { exitCode: 2 };
  }
  // US014-T42 surface: a supplied cap is validated HERE so a bad cap is a
  // usage error that records nothing, never a silent clamp. Absence resolves
  // to the safe default inside the seam.
  const capRaw = f.get('max-concurrency');
  if (typeof capRaw === 'string') {
    const parsedCap = parseMaxConcurrency(capRaw);
    if ('code' in parsedCap) {
      ctx.stderr(`harness wave: --max-concurrency refused: ${parsedCap.code}: ${parsedCap.detail}`);
      return { exitCode: 2 };
    }
  }
  let tasks: TaskRequest[];
  const db = new Db();
  try {
    const schema = typeof taskmgrSchemaFlag === 'string' ? taskmgrSchemaFlag : taskmgrSchema();
    tasks = await readTaskmgrWaveRequests(db, schema, product, String(f.get('workspace') ?? ctx.cwd));
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    ctx.stderr(`harness wave: taskmgr graph ${detail.startsWith('TASK_GRAPH_') ? 'refused' : 'failed'}: ${detail}`);
    return { exitCode: detail.startsWith('TASK_GRAPH_') ? 2 : 1 };
  } finally { await db.close(); }
  const registry = (ctx as CommandContext & { productRegistry?: ProductRegistry }).productRegistry;
  // no store root to resolve for a Product any more;
  // an unregistered productId still refuses (independent of any store path).
  if (product && registry !== undefined && registry.getProduct(String(product)) === undefined) {
    ctx.stderr(`harness wave: store refused: PRODUCT_NOT_FOUND: Product id '${String(product)}' is not registered`);
    return { exitCode: 2 };
  }
  // S9-T59 (S9-PANE-SOURCE-IS-THE-BLOCKER): an exact protocol channel is
  // configured IFF a protocol directory is supplied. In that case the lossy
  // pane channel must NEVER feed protocol classification (a recorded run had
  // pane debris classified AFTER a real child_completed, destroying the
  // result as POLICY_GATE marker_mismatch). The pane source is dropped from
  // the protocol path entirely — diagnostics-by-pane stays available through
  // `herdr pane read` and the pane-lifecycle evidence, never through the
  // scheduler's message routing. Without --protocol-dir behaviour is
  // byte-identical: the pane remains the only observation source.
  // Agent definition file for every task of the wave (taskmgr tasks carry none of their own).
  const agentFileFlag = f.get('agent-file');
  const defaultAgentFile = typeof agentFileFlag === 'string' && agentFileFlag.length > 0
    ? path.resolve(ctx.cwd, agentFileFlag) : undefined;
  const protocolDirFlag = f.get('protocol-dir');
  const protocolDir = typeof protocolDirFlag === 'string' && protocolDirFlag.length > 0
    ? path.resolve(ctx.cwd, protocolDirFlag) : undefined;
  const now = ctx.now ?? (() => new Date());
  const clock: Clock = { now };
  // A missing Herdr workspace is a deployment/configuration failure, not a
  // task failure. Check it once before Recorder.open/startRun can admit even
  // one task; otherwise a five-task wave turns one typo into five retryable
  // child_failed attempts.  The default policy is skip-and-report: callers
  // get every skipped task and can correct the workspace without recovery.
  // `--abort-on-workspace-missing` retains a strict policy surface for a
  // mixed-workspace future without changing today's one-workspace request.
  // The CLI's default workspace is the process workspace. `ctx.cwd` may be a
  // test/embedder filesystem root and is not necessarily a Herdr workspace id.
  const workspace = String(f.get('workspace') ?? process.cwd());
  {
    const workspacePreflight = await preflightWorkspace(workspace, ctx.executor);
    if (workspacePreflight.kind === 'missing') {
      const skipped = tasks.map((task) => ({ task_id: task.taskId, reason_code: 'WORKSPACE_MISSING', workspace }));
      const policy = f.has('abort-on-workspace-missing') ? 'abort' : 'skip-and-report';
      if (f.has('json')) ctx.stdout(JSON.stringify({ outcome: 'workspace_missing', policy, skipped }));
      else ctx.stdout(`outcome=workspace_missing policy=${policy} workspace=${workspace} skipped=${tasks.map((task) => task.taskId).join(',')}`);
      return { exitCode: 1 };
    }
    if (workspacePreflight.kind === 'unavailable') {
      ctx.stderr(`harness wave: workspace preflight failed: WORKSPACE_PREFLIGHT_FAILED: ${workspacePreflight.detail}`);
      return { exitCode: 1 };
    }
  }
  const runId = `wave-${clock.now().toISOString().replace(/[-:.]/g, '')}`;
  // US014-T37 (:49): the shard belongs to the WAVE RUN. Per-task attribution
  // lives in each event's correlation.
  const session = runId;
  const harness = createProductionLocalHarness({
    dbEnv: inheritedEnv(),
    cwd: ctx.cwd,
    runtime: {
      ...(ctx.executor !== undefined ? { executor: ctx.executor } : {}),
      ...(ctx.listPanes !== undefined ? { listPanes: ctx.listPanes } : {}),
      ...(ctx.readPane !== undefined ? { readPane: ctx.readPane } : {}),
    },
    intercom: (() => {
      const parentSource = ctx.intercom ?? createProcessIntercomSource();
      return protocolDir === undefined ? parentSource : protocolIntercom(parentSource, protocolDir, tasks.map((task) => task.taskId));
    })(),
    // Tests and non-pane callers may inject stdin explicitly. The real wave
    // path observes each launched child through its own pane, while retaining
    // stdin as an honest parent_relay source if it speaks first. When an
    // exact protocol channel (--protocol-dir) is configured the pane source
    // is NOT wired: see the S9-T59 note above — pane bytes must never be
    // protocol-classified while the exact channel exists.
    ...(ctx.intercom === undefined && protocolDir === undefined
      ? { paneOutputSource: (paneId: string) => createPaneOutputSource(paneId,
          ctx.readPane === undefined ? {} : { readPane: ctx.readPane }) } : {}),
    clock,
  });
  try {
    const outcome = await harness.startRun({
      runId,
      parentSession: parent,
      ...(typeof product === 'string' && product.length > 0 ? { productId: product } : {}),
      ...(defaultAgentFile === undefined ? {} : { defaultAgentFile }),
      workspace,
      mode: 'scheduled',
      surface: 'wave',
      ...(f.has('auto-refill') ? { autoRefill: true } : {}),
      ...(capRaw !== undefined ? { maxConcurrency: String(capRaw) } : {}),
      ...(protocolDir === undefined ? {} : { protocolDir }),
      tasks,
    });
    if (outcome.kind === 'invalid') {
      ctx.stderr(`harness wave: ${outcome.reason}`);
      return { exitCode: 2 };
    }
    const tasksOutcome = outcome as Extract<typeof outcome, { readonly tasks: readonly TaskOutcome[] }>;
    const view = tasksOutcome.tasks[0]?.scheduler;
    if (view === undefined) {
      ctx.stderr(`harness wave: operational failure: scheduler returned no result`);
      return { exitCode: 1 };
    }
    if (f.has('json')) ctx.stdout(JSON.stringify({ run_id: runId, session_id: session, ...view.result }));
    else ctx.stdout(`run_id=${runId} session_id=${session} outcome=${view.outcome} completed=${view.completed.join(',')} failed=${view.failed.join(',')}`);
    return outcome.kind === 'completed' ? { exitCode: 0 } : { exitCode: 1 };
  } catch (e) {
    ctx.stderr(`harness wave: operational failure: ${e instanceof Error ? e.message : String(e)}`);
    return { exitCode: 1 };
  }
};
