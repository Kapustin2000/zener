// cli/commands/leaf-report.ts
// the leaf's one-line reporting path via the durable harness mailbox.
//
// WRITE BEFORE DELIVER: the report is recorded durably in the Store (Postgres, committed
// before this call returns) before any delivery attempt. If the broker is down,
// session-not-found, or the channel is unavailable, the Store record already exists and
// the orchestrator finds it by polling.
//
// One-liner for a brief:
//   node cli/harness.ts agents leaf-report \
//     --run-id <run_id> --task-id <task_id> --text <text>
//
// With optional live delivery attempt (broker delivers if up; record survives if down):
//   node cli/harness.ts agents leaf-report \
//     --run-id <run_id> --task-id <task_id> --text <text> --orchestrator-session <session_id>
//
// (owner-flagged real defect, fixed same session: leaf-report was durable-pull-
// only, so the orchestrator only saw a report by polling and required a manual owner prompt
// between waves). With --wake-pane, ALSO fires a broker-independent push via
// `herdr agent prompt <pane> ...` (no --wait,
// so it never blocks). This does not go through pi-intercom or the harness message
// broker at all, so it survives the exact failure this session saw from the broker
// (`unavailable_channel`, lost registration). Best-effort, like --orchestrator-session:
// the durable Store write already happened and stands regardless of wake outcome.
//   node cli/harness.ts agents leaf-report \
//     --run-id <run_id> --task-id <task_id> --text <text> --wake-pane <orchestrator_pane_id>
//
// Orchestrator poll (deterministic, broker-independent):
//   node cli/harness.ts agents leaf-report poll --run-id <run_id>
//
// Orchestrator wait:
//   node cli/harness.ts agents leaf-report wait --run-id <run_id> [--all] [--timeout-s 300] [--live-leaves N] [--ack] --json
//
// Orchestrator consume (mark a report read — terminal, idempotent):
//   node cli/harness.ts agents leaf-report consume \
//     --run-id <run_id> --report-id <report_id>
//
// Exit codes: 0 = record durable (delivery may have failed, surfaced to stderr+JSON)
//             1 = Store write failed (record may not exist — callers must not assume durability)
//             2 = usage error
//             3 = policy refusal (unknown report for consume, etc.)
//             4 = spooled, not recorded (NOT completion evidence; replay required)

import type { Command } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import {
  recordLeafReport,
  ackLeafReportDelivery,
  consumeLeafReport,
  pollUnreadLeafReports,
  listLeafReports,
  LeafReportError,
  validateLeafReportInput,
} from '../../../../src/communication/delivery/leaf-report.ts';
import { listSpooledLeafReports, readSpooledLeafReport, removeSpooledLeafReport, spoolLeafReport, SpoolRefusal } from '../../../../src/communication/delivery/leaf-report-spool.ts';
import { StoreUnavailableError } from '../../../../src/gateway/reads/postgres-reader.ts';
import { createPiIntercomBrokerSenderIfAvailable } from '../../../../src/communication/broker/broker-sender.ts';
import { agentPrompt } from '../../../../src/runtime/herdr/herdr-cli.ts';
import { selectStoreReader } from '../../../../src/gateway/reads/store-reader.ts';
import { resolveOrchestratorTarget } from '../../../../src/orchestration/observe/target-resolution.ts';

export const VALUES = [
  'run-id', 'run-id-prefix', 'timeout-s', 'min-interval-ms', 'max-interval-ms', 'live-leaves', 'task-id', 'text', 'orchestrator-session', 'report-id', 'wake-pane',
] as const;

// Herdr binary override, tests only. Never read anywhere except this one call site;
// production always resolves the real `herdr` binary from PATH.
const HERDR_BIN_OVERRIDE = 'HARNESS_TEST_HERDR_BIN';

function val(f: Map<string, string | true>, n: string): string | undefined {
  const v = f.get(n);
  return typeof v === 'string' ? v : undefined;
}

function storeIsDown(error: unknown): boolean {
  if (error instanceof StoreUnavailableError) {
    if (error.reason !== 'POSTGRES_READ_UNAVAILABLE') return false;
    const cause = error.cause as { code?: string } | undefined;
    // The read layer wraps integrity-gate errors too. Authentication and
    // authorization errors are refusals, never a reason to persist a spool.
    if (cause?.code === '28P01' || cause?.code === '28000' || cause?.code === '42501') return false;
    return true;
  }
  let current: unknown = error;
  for (let i = 0; i < 4 && current && typeof current === 'object'; i++) {
    if ('code' in current && current.code === 'ECONNREFUSED') return true;
    current = 'cause' in current ? current.cause : undefined;
  }
  return false;
}

async function assertLeafAdmission(runId: string): Promise<void> {
  if (/^ORCH-/i.test(runId)) throw new LeafReportError('orchestrator_run', `orchestrator run is not a leaf run ${runId}`);
  const reader = await selectStoreReader();
  for (const sessionId of await reader.listSessions()) {
    const { events } = await reader.readCommitted(sessionId);
    if (events.some((event) => {
      const e = event as { event_type?: string; run_id?: string; payload?: Record<string, unknown> };
      // Real launch admissions (launch.ts / launch-only.ts) carry the leaf run identity under
      // payload.record.run_id; the top-level run_id is the orchestrator recorder's run.
      const record = e.payload?.['record'] as { run_id?: unknown } | undefined;
      return e.event_type === 'child_admitted' && (e.run_id === runId || e.payload?.['run_id'] === runId || record?.run_id === runId);
    })) return;
  }
  throw new LeafReportError('unknown_run', `no admitted leaf run ${runId}`);
}

function unverifiedSuffix(r: { unverified_commit_hashes?: string[] }): string {
  return r.unverified_commit_hashes && r.unverified_commit_hashes.length > 0
    ? ` unverified_commit_hashes=${r.unverified_commit_hashes.join(',')}`
    : '';
}

/** Test seams for `wait`: sleep and jitter source. */
export let waitSleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export let waitRandom: () => number = Math.random;

/** Longest backoff between `wait` rounds: --max-interval-ms, scaled up with many live leaves (x1 per 10 leaves), never above 120 s. */
export function waitIntervalCapMs(maxIntervalMs: number, liveLeaves: number): number {
  return Math.min(120_000, Math.max(maxIntervalMs, maxIntervalMs * Math.ceil(liveLeaves / 10)));
}

export const leafReport: Command = async (ctx) => {
  const p = parseFlags(ctx.argv, { value: VALUES, boolean: ['json', 'all', 'ack', 'mark-read'] });
  if (p.ok === false) { ctx.stderr(`harness leaf-report: ${p.error}`); return { exitCode: 2 }; }
  const f = p.parsed.flags;
  const mode = p.parsed.positionals[0] ?? 'send';
  const runId = val(f, 'run-id');

  if (runId === undefined && !((mode === 'poll' || mode === 'wait') && f.has('all'))) {
    ctx.stderr('harness leaf-report: missing required flag: --run-id (or use poll/wait --all)');
    return { exitCode: 2 };
  }

  // ── POLL / WAIT MODE — orchestrator reads unread reports ───────────────────
  // `wait` is `poll` that blocks inside ONE process: it re-reads through the reader's
  // incremental catch-up (one scoped tails query per round) with exponential backoff + jitter until an
  // unread report exists or --timeout-s passes, instead of the caller spawning a cold CLI per poll.
  if (mode === 'poll' || mode === 'wait') {
    const readUnread = async (): Promise<Awaited<ReturnType<typeof pollUnreadLeafReports>>> => {
      if (f.has('all')) {
        const reader = await selectStoreReader();
        const runIds = new Set<string>();
        const prefix = val(f, 'run-id-prefix');
        // Leaf reports live in the dedicated shard session, not necessarily in
        // the Store's enumerated run-session index.
        const { events } = await reader.readCommitted('leaf-reports');
        for (const event of events) {
          if (event.event_type !== 'leaf_report') continue;
          const payload = event.payload as Record<string, unknown>;
          const reportRunId = typeof payload.run_id === 'string' ? payload.run_id : event.run_id;
          if (typeof reportRunId === 'string' && (prefix === undefined || reportRunId.startsWith(prefix))) runIds.add(reportRunId);
        }
        const byId = new Map<string, Awaited<ReturnType<typeof pollUnreadLeafReports>>[number]>();
        for (const id of runIds) {
          // One caught-up snapshot for every run (was: one Store catch-up per run id).
          for (const report of await pollUnreadLeafReports({ reader }, id)) byId.set(report.report_id, report);
        }
        return [...byId.values()].sort((a, b) => a.created_at.localeCompare(b.created_at));
      }
      return await pollUnreadLeafReports({}, runId!);
    };
    let reports = await readUnread();
    if (mode === 'wait') {
      const num = (name: string, dflt: number): number | undefined => {
        const raw = val(f, name);
        if (raw === undefined) return dflt;
        const n = Number(raw);
        return Number.isFinite(n) && n > 0 ? n : undefined;
      };
      const timeoutS = num('timeout-s', 300), minMs = num('min-interval-ms', 2_000), maxMs = num('max-interval-ms', 30_000), live = num('live-leaves', 0);
      if (timeoutS === undefined || minMs === undefined || maxMs === undefined || live === undefined) {
        ctx.stderr('harness leaf-report wait: --timeout-s, --min-interval-ms, --max-interval-ms, --live-leaves must be positive numbers');
        return { exitCode: 2 };
      }
      const cap = waitIntervalCapMs(maxMs, live);
      const deadline = Date.now() + timeoutS * 1000;
      let interval = Math.min(minMs, cap);
      while (reports.length === 0 && Date.now() < deadline && ctx.abortSignal?.aborted !== true) {
        await waitSleep(Math.min(Math.round(interval * (0.75 + waitRandom() * 0.5)), Math.max(0, deadline - Date.now())));
        reports = await readUnread();
        interval = Math.min(interval * 2, cap);
      }
    }
    if (f.has('ack') || f.has('mark-read')) {
      for (const report of reports) await consumeLeafReport({}, { reportId: report.report_id, runId: report.run_id });
    }
    if (f.has('json')) {
      ctx.stdout(JSON.stringify(reports));
    } else if (reports.length === 0) {
      ctx.stdout('(no unread leaf reports)');
    } else {
      for (const r of reports) {
        ctx.stdout(`leaf-report: ${r.report_id} task=${r.task_id} run=${r.run_id} text=${r.text.slice(0, 200)}`);
      }
    }
    return { exitCode: 0 };
  }

  // ── LIST MODE — all reports including consumed ─────────────────────────────
  if (mode === 'list') {
    if (runId === undefined) { ctx.stderr('harness leaf-report: list requires --run-id'); return { exitCode: 2 }; }
    const reports = await listLeafReports({}, runId);
    ctx.stdout(f.has('json')
      ? JSON.stringify(reports)
      : reports.length === 0
        ? '(no leaf reports)'
        : reports.map((r) =>
          `${r.report_id} task=${r.task_id} delivery_status=${r.delivery_status} consumed=${r.consumed}${unverifiedSuffix(r)} text=${r.text}`,
        ).join('\n'),
    );
    return { exitCode: 0 };
  }

  // ── CONSUME MODE — orchestrator marks a report read ────────────────────────
  if (mode === 'consume') {
    if (runId === undefined) { ctx.stderr('harness leaf-report: consume requires --run-id'); return { exitCode: 2 }; }
    const reportId = val(f, 'report-id');
    if (reportId === undefined) {
      ctx.stderr('harness leaf-report: consume requires --report-id');
      return { exitCode: 2 };
    }
    try {
      await consumeLeafReport({}, { reportId, runId });
      ctx.stdout(f.has('json')
        ? JSON.stringify({ report_id: reportId, run_id: runId, consumed: true })
        : `report consumed: ${reportId}`,
      );
      return { exitCode: 0 };
    } catch (e) {
      if (e instanceof LeafReportError && e.code === 'unknown_report') {
        ctx.stderr(`harness leaf-report: REFUSED: ${e.message}`);
        return { exitCode: 3 };
      }
      ctx.stderr(`harness leaf-report: ${e instanceof Error ? e.message : String(e)}`);
      return { exitCode: 1 };
    }
  }

  // Replay is explicit: a spool file alone cannot wake or complete a task.
  if (mode === 'replay') {
    if (runId === undefined) { ctx.stderr('harness leaf-report: replay requires --run-id'); return { exitCode: 2 }; }
    try {
      const files = await listSpooledLeafReports(runId);
      for (const file of files) {
        const entry = await readSpooledLeafReport(file, runId);
        validateLeafReportInput({ runId: entry.run_id, taskId: entry.task_id, text: entry.text, workspace: entry.workspace });
        if (entry.workspace !== ctx.cwd) throw new SpoolRefusal('SPOOL_IDENTITY_MISMATCH');
        await assertLeafAdmission(runId);
        await recordLeafReport({ now: ctx.now }, {
          runId, taskId: entry.task_id, text: entry.text, workspace: entry.workspace,
          reportHash: entry.report_hash, createdAt: entry.created_at,
        });
        // Only after a committed row; if unlink fails replay is safe by hash.
        await removeSpooledLeafReport(file);
      }
      ctx.stdout(`leaf report replayed: ${files.length}`);
      return { exitCode: 0 };
    } catch (e) {
      if (e instanceof SpoolRefusal || e instanceof LeafReportError) {
        ctx.stderr(`harness leaf-report: REFUSED: ${e.message}`);
        return { exitCode: 3 };
      }
      ctx.stderr(`harness leaf-report: replay failed: ${e instanceof Error ? e.message : String(e)}`);
      return { exitCode: 1 };
    }
  }

  // ── SEND MODE (default) — leaf files a completion report ──────────────────
  if (mode !== 'send') {
    ctx.stderr(`harness leaf-report: unknown mode ${mode}`);
    return { exitCode: 2 };
  }

  if (runId === undefined) { ctx.stderr('harness leaf-report: send requires --run-id'); return { exitCode: 2 }; }
  const wakePane = val(f, 'wake-pane');
  const ownPane = process.env.HERDR_PANE_ID;
  if (wakePane !== undefined && ownPane !== undefined && wakePane === ownPane) {
    ctx.stderr(`harness leaf-report: REFUSED: --wake-pane targets the leaf's own pane ${wakePane}`);
    return { exitCode: 3 };
  }
  const targetSession = val(f, 'orchestrator-session');
  const ownSession = process.env.PI_SESSION_ID;
  if (targetSession !== undefined && ownSession !== undefined && targetSession === ownSession) {
    ctx.stderr('harness leaf-report: REFUSED: --orchestrator-session targets the sender session');
    return { exitCode: 3 };
  }

  const taskId = val(f, 'task-id');
  const text = val(f, 'text');
  if (taskId === undefined || text === undefined) {
    ctx.stderr('harness leaf-report: --task-id and --text are required');
    return { exitCode: 2 };
  }

  const input = { runId, taskId, text, workspace: ctx.cwd };
  // Validate WITHOUT accessing the Store. Validation/auth refusals must never spool.
  try { validateLeafReportInput(input); await assertLeafAdmission(runId); }
  catch (e) {
    if (e instanceof LeafReportError) {
      ctx.stderr(`harness leaf-report: REFUSED: ${e.message}`);
      return { exitCode: 3 };
    }
    if (storeIsDown(e)) {
      try {
        const file = await spoolLeafReport({ run_id: runId, task_id: taskId, text, workspace: ctx.cwd }, (ctx.now ?? (() => new Date()))());
        ctx.stderr(`harness leaf-report: spooled, not recorded: ${file}`);
        return { exitCode: 4 };
      } catch (spoolError) {
        ctx.stderr(`harness leaf-report: spool failed: ${spoolError instanceof Error ? spoolError.message : String(spoolError)}`);
        return { exitCode: 1 };
      }
    }
    ctx.stderr(`harness leaf-report: Store admission check failed: ${e instanceof Error ? e.message : String(e)}`);
    return { exitCode: 1 };
  }

  // WRITE FIRST — the record is committed to Postgres before any delivery attempt.
  // If this call throws, the record does NOT exist and the caller must not assume durability.
  let report;
  try {
    report = await recordLeafReport(
      { now: ctx.now },
      // Workspace binding: the caller's cwd — the Observer refuses reports bound
      // to any other workspace (T-leaf-report-orchestrator-wake).
      input,
    );
  } catch (e) {
    if (e instanceof LeafReportError && e.code === 'unknown_run') {
      ctx.stderr(`harness leaf-report: REFUSED: ${e.message}`);
      return { exitCode: 3 };
    }
    if (storeIsDown(e)) {
      try {
        const file = await spoolLeafReport({ run_id: runId, task_id: taskId, text, workspace: ctx.cwd }, (ctx.now ?? (() => new Date()))());
        ctx.stderr(`harness leaf-report: spooled, not recorded: ${file}`);
        return { exitCode: 4 };
      } catch (spoolError) {
        ctx.stderr(`harness leaf-report: spool failed: ${spoolError instanceof Error ? spoolError.message : String(spoolError)}`);
        return { exitCode: 1 };
      }
    }
    ctx.stderr(`harness leaf-report: Store write failed: ${e instanceof Error ? e.message : String(e)}`);
    return { exitCode: 1 };
  }

  // WAKE — a SECOND, INDEPENDENT best-effort channel, broker-independent by construction.
  // `herdr agent prompt` shells out directly to Herdr's own terminal-injection primitive;
  // it never touches pi-intercom or the harness message broker, so it survives exactly the
  // failure mode that channel has shown this session (lost registration, unavailable_channel).
  // Exit 0 regardless of wake outcome: the durable Store write already stands on its own.
  let wakeStatus: 'sent' | 'wake_failed' | 'not_attempted' = 'not_attempted';
  let wakeError: string | undefined;
  if (wakePane !== undefined) {
    try {
      const registered = await resolveOrchestratorTarget(runId);
      if (registered.paneId !== null && registered.paneId !== wakePane) {
        ctx.stderr(`harness leaf-report: WARNING: --wake-pane ${wakePane} is not the registered orchestrator pane ${registered.paneId}`);
      }
    } catch {
      ctx.stderr(`harness leaf-report: WARNING: could not verify --wake-pane ${wakePane} against registered orchestrator pane`);
    }
    try {
      const bin = process.env[HERDR_BIN_OVERRIDE];
      await agentPrompt(
        wakePane,
        `leaf-report: ${report.report_id} task=${taskId} run=${runId}`,
        bin === undefined ? {} : { bin },
      );
      wakeStatus = 'sent';
    } catch (e) {
      wakeStatus = 'wake_failed';
      wakeError = e instanceof Error ? e.message : String(e);
    }
  }

  // DELIVER SECOND — best-effort via intercom. If unavailable, the Store record stands.
  // Exit 0 regardless of delivery outcome: durability is the success criterion.
  const orchestratorSession = val(f, 'orchestrator-session');
  let deliveryStatus: 'delivered' | 'delivery_failed' | 'recorded' = 'recorded';
  let deliveryError: string | undefined;

  if (orchestratorSession !== undefined) {
    try {
      const sender = await createPiIntercomBrokerSenderIfAvailable();
      if (sender === undefined) {
        deliveryError = 'broker socket not available';
        deliveryStatus = 'delivery_failed';
      } else {
        const result = await sender.send(orchestratorSession, {
          text: `LEAF REPORT run=${runId} task=${taskId} report_id=${report.report_id}\n${text}`,
          messageId: report.report_id,
        });
        if (result.delivered) {
          deliveryStatus = 'delivered';
        } else {
          deliveryStatus = 'delivery_failed';
          deliveryError = (result as { reason?: string }).reason ?? 'delivery not confirmed by broker';
        }
      }
    } catch (e) {
      deliveryStatus = 'delivery_failed';
      deliveryError = e instanceof Error ? e.message : String(e);
    }

    // Update delivery status in Store bytes — never fabricate delivery.
    if (deliveryStatus === 'delivered' || deliveryStatus === 'delivery_failed') {
      try {
        await ackLeafReportDelivery(
          {},
          { reportId: report.report_id, runId, deliveryStatus },
        );
      } catch {
        // Ack-write failure: base record at 'recorded' is still durable; do not propagate.
      }
    }
  }

  // Output
  if (f.has('json')) {
    ctx.stdout(JSON.stringify({
      report_id: report.report_id,
      run_id: runId,
      task_id: taskId,
      delivery_status: deliveryStatus,
      ...(report.unverified_commit_hashes ? { unverified_commit_hashes: report.unverified_commit_hashes } : {}),
      ...(deliveryError !== undefined ? { delivery_error: deliveryError } : {}),
      wake_status: wakeStatus,
      ...(wakeError !== undefined ? { wake_error: wakeError } : {}),
    }));
  } else {
    ctx.stdout(`leaf report recorded: ${report.report_id} delivery_status=${deliveryStatus} wake_status=${wakeStatus}${unverifiedSuffix(report)}`);
    if (wakeError !== undefined) {
      ctx.stderr(
        `harness leaf-report: wake failed: ${wakeError}; Store record is durable — orchestrator polls with: harness agents leaf-report poll --run-id ${runId}`,
      );
    }
    if (deliveryError !== undefined) {
      ctx.stderr(
        `harness leaf-report: delivery failed: ${deliveryError}; Store record is durable — orchestrator polls with: harness agents leaf-report poll --run-id ${runId}`,
      );
    }
  }

  // Exit 0: the record is durable. Delivery failure is surfaced but not a fatal error.
  return { exitCode: 0 };
};
