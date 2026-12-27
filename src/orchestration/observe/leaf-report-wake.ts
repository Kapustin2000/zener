// src/orchestration/observe/leaf-report-wake.ts — T-leaf-report-orchestrator-wake:
// a durably recorded `leaf_report` event wakes the orchestrator exactly once,
// under the Observer tick's existing leader lock. Mirrors lifecycle-report.ts's
// restart-safe processed-marker pattern: dedup is keyed on the report event's
// own `event_id` via an `observation_recorded` marker (finding
// `leaf_report_wake`, reason LEAF_REPORT_WAKE) — no new ledger, no in-memory
// state, a restarted Observer re-derives the same answer.
//
// WORKSPACE BINDING (binding invariant): a leaf_report only wakes the
// orchestrator when its payload carries a `workspace` string equal to the
// Observer's own workspace. A report with a missing binding, or bound to
// another workspace (e.g. /tmp/out-of-workspace), is REFUSED BY NAME — the
// marker records `refused: workspace_binding_missing` /
// `refused: workspace_binding_mismatch` — and never wakes anything. Out-of-
// workspace artifact changes can therefore never count as completion evidence.
//
// The integrity condition this closes (`leaf_report_orchestrator_wake_missing`)
// was: leaf_report events were durable Store rows but nothing woke the
// orchestrator — the waker observed only operator-mailbox rows, so the owner
// bridged notifications by hand.
import type { StoredEvent } from '#src/store/guard/types.ts';
import { recordObservation, type ObservationRecordedPayload } from './observation-event.ts';
import type { ObserverPokeChannel } from './types.ts';
export type { LeafReportWakeDeps, LeafReportWakeResult } from './types.ts';
import type { LeafReportWakeDeps, LeafReportWakeResult } from './types.ts';

interface ReportEvent {
  event_id: string;
  run_id: string;
  payload: { report_id?: unknown; run_id?: unknown; task_id?: unknown; workspace?: unknown; text?: unknown; created_at?: unknown };
}

function isWakeMarker(e: StoredEvent, reportEventId: string): boolean {
  if (e.event_type !== 'observation_recorded') return false;
  const p = e.payload as { finding?: string; message_ids?: unknown } | undefined;
  return p?.finding === 'leaf_report_wake' && Array.isArray(p.message_ids) && (p.message_ids as unknown[]).includes(reportEventId);
}

export async function processLeafReportWakes(
  events: readonly StoredEvent[],
  deps: LeafReportWakeDeps,
  now?: () => Date,
): Promise<LeafReportWakeResult> {
  let wokenCount = 0;
  let refusedCount = 0;
  let failedCount = 0;
  const reports = events.filter((e): e is StoredEvent & ReportEvent => e.event_type === 'leaf_report');
  const pending = new Map<string, Array<{ report: StoredEvent & ReportEvent; reportId: string; runId: string; taskId: string }>>();
  for (const report of reports) {
    if (events.some((e) => isWakeMarker(e, report.event_id))) continue;
    const reportId = typeof report.payload.report_id === 'string' ? report.payload.report_id : 'unknown';
    const runId = typeof report.payload.run_id === 'string' && report.payload.run_id.length > 0 ? report.payload.run_id : 'unknown';
    const taskId = typeof report.payload.task_id === 'string' ? report.payload.task_id : 'unknown';
    const workspace = report.payload.workspace;
    if (typeof workspace !== 'string' || workspace.length === 0) {
      await recordMarker(deps, { runId, eventId: report.event_id, detail: `refused: workspace_binding_missing report_id=${reportId}` }, now);
      refusedCount++;
      continue;
    }
    if (workspace !== deps.workspace) {
      await recordMarker(deps, { runId, eventId: report.event_id, detail: `refused: workspace_binding_mismatch report_id=${reportId} reported=${workspace} expected=${deps.workspace}` }, now);
      refusedCount++;
      continue;
    }
    const batch = pending.get(runId) ?? [];
    batch.push({ report, reportId, runId, taskId });
    pending.set(runId, batch);
  }

  // The report rows are the durable queue: do not mark a deferred report, so
  // every tick (and a restarted Observer) can re-derive the pending batch.
  for (const batch of pending.values()) {
    const first = batch[0]!;
    const nowMs = (now?.() ?? new Date()).getTime();
    const createdTimes = batch.map(({ report }) => Date.parse(String(report.payload.created_at ?? report.recorded_at ?? ''))).filter(Number.isFinite);
    const oldestAt = createdTimes.length > 0 ? Math.min(...createdTimes) : nowMs;
    const ageMs = Math.max(0, nowMs - oldestAt);
    const debounceMs = deps.debounceMs ?? 45_000;
    if (ageMs < debounceMs) continue;
    if (deps.targetWorking && ageMs < 10 * 60_000) {
      try {
        if (await deps.targetWorking(first.runId)) continue;
      } catch {
        // Fail closed while status is unknown; the 10-minute ceiling still applies.
        continue;
      }
    }
    const ids = batch.map((item) => item.reportId);
    const tasks = [...new Set(batch.map((item) => item.taskId))];
    try {
      const outcome = await deps.wake({
        reportId: first.reportId, reportIds: ids, runId: first.runId,
        taskId: first.taskId, taskIds: tasks, eventId: first.report.event_id,
        text: batch.map((item) => typeof item.report.payload.text === 'string' ? item.report.payload.text : '').join('\\n'),
      });
      for (const item of batch) {
        const detail = outcome.sent
          ? `woken report_id=${item.reportId} batch=${batch.length} channel=${outcome.channel}`
          : `failed: wake_not_sent report_id=${item.reportId} channel=${outcome.channel}${outcome.error ? ` error=${outcome.error}` : ''}`;
        await recordMarker(deps, { runId: item.runId, eventId: item.report.event_id, detail }, now);
      }
      if (outcome.sent) wokenCount += batch.length; else failedCount += batch.length;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      for (const item of batch) {
        try { await recordMarker(deps, { runId: item.runId, eventId: item.report.event_id, detail: `failed: wake_threw report_id=${item.reportId} error=${reason}` }, now); }
        catch { /* preserve isolation: marker-write failure must not wedge the tick */ }
      }
      failedCount += batch.length;
    }
  }
  return { wokenCount, refusedCount, failedCount };
}

async function recordMarker(
  deps: LeafReportWakeDeps,
  input: { runId: string; eventId: string; detail: string },
  now?: () => Date,
): Promise<void> {
  await recordObservation({
    finding: 'leaf_report_wake', reason: 'LEAF_REPORT_WAKE', run_id: input.runId,
    message_ids: [input.eventId], attempt: 0, channel: null,
    evidence_refs: [input.eventId], detail: input.detail,
  } satisfies ObservationRecordedPayload, now);
}
