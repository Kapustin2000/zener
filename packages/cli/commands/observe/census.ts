// `harness observe census`: reconcile LIVE runtime panes against ADMITTED panes and
// persist the result (US-014 self-hosting enforcement).
//
// Exit codes follow the CLI contract: 0 when the census is clean, 3 when the
// census found an integrity condition (policy refusal — an out-of-band pane or
// an unbacked admission claim), 1 when the runtime could not be read at all.
// A runtime read failure must never be reported as a clean census.
//
// E9-T7: the runtime census call, the Recorder lifecycle and the evidence
// writes live in the application seam (src/gateway/reads/queries.ts). The fail-closed
// rule is preserved verbatim: runPaneCensus PROPAGATES every runtime read
// failure — an unreadable runtime census is never narrowed to an empty one —
// and recordCensusUnavailable persists the pane_census_unavailable condition
// so the failure itself is durable evidence. The CLI maps outcomes to exit
// codes and renders.
import type { StoredEvent } from '../../../../src/store/guard/types.ts';
import type { Command } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import {
  readAllEvents, recordCensusEvidence, recordCensusUnavailable, runPaneCensus,
} from '../../../../src/gateway/reads/queries.ts';
import type { CensusReport } from '../../../../src/gateway/reads/types.ts';
import {
  reconcileAfterRestart, reconcileAttempts,
} from '../../../../src/gateway/maintenance/reconcile.ts';
import type { ReconciliationReport, RestartReconciliationReport } from '../../../../src/gateway/maintenance/types.ts';

import { CENSUS_EVENT_TYPES } from '../../census-event-types.ts';

export type { CensusReport } from '../../../../src/gateway/reads/types.ts';

// E14-T2: the runtime census above answers "is an ADMITTED pane live?". The
// reconciliation report below answers a related but distinct question -
// "is a persisted, still-OPEN Attempt claim (child_admitted/started, never
// terminated) live, proven-absent, or unknowable?" - plus names live panes
// nobody admits at all (`unmanaged`). It is derived, never fetched again: the
// live pane ids come straight out of the SAME successful runtime read that
// produced `report.findings` above, so a second runtime round-trip is never
// made and the two views can never observe two different instants. Every
// finding kind except the two "admitted but not live" kinds names a pane the
// runtime reported as live right now.
const NOT_LIVE_FINDING_KINDS = new Set<CensusReport['findings'][number]['kind']>([
  'admitted_pane_missing', 'reclaim_unrecorded',
]);

// `clean=false` today is driven almost entirely by a
// FROZEN historical backlog (pane claims from 2026-09-14..19 that no supported
// command can ever close), while the actionable content is the handful of
// claims assigned recently. The headline counts do not say which world the
// operator is in, so - exactly like the UNTERMINATED_ABANDONED suffix below -
// the summary NAMES the split instead of leaving one undecipherable number.
// This is presentation only: the freshness window influences NOTHING that
// `clean` depends on, and never reclassifies a finding.
export const CENSUS_GAP_FRESH_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface GapAgeSplit { total: number; last24h: number; older_or_unknown: number }

export function splitFindingsByAssignmentAge(
  findings: readonly CensusReport['findings'][number][], observedAt: string,
  nowMs: number = Date.parse(observedAt),
): GapAgeSplit {
  let last24h = 0;
  for (const f of findings) {
    const assigned = f.assigned_at === undefined || f.assigned_at === null ? NaN : Date.parse(f.assigned_at);
    if (!Number.isNaN(assigned) && !Number.isNaN(nowMs) && nowMs - assigned < CENSUS_GAP_FRESH_WINDOW_MS) last24h += 1;
  }
  return { total: findings.length, last24h, older_or_unknown: findings.length - last24h };
}

function gapAgeLine(report: CensusReport): string[] {
  const missing = splitFindingsByAssignmentAge(report.missing, report.observed_at);
  const unrecorded = splitFindingsByAssignmentAge(report.reclaim_unrecorded, report.observed_at);
  if (missing.total === 0 && unrecorded.total === 0) return [];
  return [
    `gap_age missing last24h=${missing.last24h} older_or_unknown=${missing.older_or_unknown} ` +
    `reclaim_unrecorded last24h=${unrecorded.last24h} older_or_unknown=${unrecorded.older_or_unknown} ` +
    `(age = recorded_at of the pane_assigned claim, window ${CENSUS_GAP_FRESH_WINDOW_MS / 3600000}h; ` +
    'presentation only — clean is unchanged)',
  ];
}

function livePaneIdsFromReport(report: CensusReport): string[] {
  return report.findings
    .filter((f) => !NOT_LIVE_FINDING_KINDS.has(f.kind))
    .map((f) => f.pane_id);
}

/** One line per classified attempt / unmanaged pane, distinctly labelled. */
export function formatReconciliation(reconciliation: ReconciliationReport): string[] {
  const c = reconciliation.counts;
  const lines = [
    `reconcile live=${c.live} absent=${c.absent} unmanaged=${c.unmanaged} unknown=${c.unknown}` +
    (reconciliation.census_ok ? '' : ` census_error=${reconciliation.census_error ?? ''}`),
  ];
  for (const a of reconciliation.attempts) {
    lines.push(`  reconcile:${a.classification} task=${a.task_id ?? '-'} run=${a.run_id ?? '-'} ` +
      `pane=${a.pane_id ?? '-'} :: ${a.evidence.reason}`);
  }
  for (const p of reconciliation.unmanaged_panes) {
    lines.push(`  reconcile:unmanaged pane=${p.pane_id} :: live runtime pane with no admitting ` +
      `claim (${p.evidence}); NOT an error, NOT reclaimed, NOT acted on`);
  }
  return lines;
}

export const VALUE_FLAGS = ['run-id', 'task-id', 'scope-cwd', 'workspace', 'exempt'] as const;
export const BOOL_FLAGS = ['json', 'no-record', 'all-cwd', 'verbose', 'after-restart'] as const;

// A census can only reconcile runtime pane IDs with admissions in the selected
// Store root. Runtime pane data carries no admitting-store identity, so a pane
// admitted in another Store root is indistinguishable from an unadmitted pane.
export const CENSUS_STORE_SCOPE_NOTE =
  'verdict scoped to THIS store; a pane admitted in another store root cannot be distinguished from an unadmitted pane';

function restartReasonCounts(report: RestartReconciliationReport): Record<string, number> {
  const reasons: Record<string, number> = {};
  for (const run of report.runs) {
    reasons[run.evidence.reason] = (reasons[run.evidence.reason] ?? 0) + 1;
  }
  return reasons;
}

export function formatRestartReconciliation(report: RestartReconciliationReport): string[] {
  const lines = [
    `restart source=${report.source} interrupted=${report.counts.interrupted} ` +
    `interrupted_no_pane_evidence=${report.counts.interrupted_no_pane_evidence} ` +
    `unknown=${report.counts.unknown}`,
  ];
  for (const [reason, count] of Object.entries(restartReasonCounts(report))) {
    lines.push(`  restart:${reason} count=${count}`);
  }
  return lines;
}

export function formatReport(
  report: CensusReport, verbose = false, reconciliation?: ReconciliationReport,
): string[] {
  const lines = [
    `census observed_at=${report.observed_at} live=${report.live_pane_count} ` +
    `admitted=${report.admitted_pane_count} out_of_band=${report.out_of_band.length} ` +
    `missing=${report.missing.length} reclaim_unrecorded=${report.reclaim_unrecorded.length}` +
    (report.viewer_run_id === undefined ? '' : ` foreign_scope=${report.findings.filter((finding) => finding.kind === 'foreign_scope').length} viewer_run_id=${report.viewer_run_id}`) +
    ` clean=${report.clean}`,
    `census_scope=${CENSUS_STORE_SCOPE_NOTE}`,
    ...gapAgeLine(report),
  ];
  // Historical reclaim gaps are counted in the summary but not listed line by
  // line: burying a live violation under hundreds of stale rows hides evidence.
  for (const finding of report.findings) {
    if (finding.kind === 'reclaim_unrecorded' && !verbose) continue;
    lines.push(`  ${finding.kind} pane=${finding.pane_id} run=${finding.run_id ?? '-'} ` +
      `agent=${finding.agent ?? '-'} :: ${finding.detail}`);
  }
  // E14-T2: the startup-reconciliation view, ADDED after the existing census
  // lines above (never replacing them). Distinct from the findings above -
  // this classifies persisted OPEN attempt claims, not admitted panes.
  if (reconciliation !== undefined) {
    lines.push(...formatReconciliation(reconciliation));
    // The COUNT KEYS are a contract with zener-board's nuxt shared/view/operator-dashboard.ts,
    // which reads UNTERMINATED_LIVE/UNTERMINATED_ABANDONED by name - so they are not
    // renamed. What was misleading is the HUMAN line: ABANDONED sat next to LIVE as though
    // both were actionable, and the investigation
    // established that all of them are historical open claims from 2026-09-14..18 with no
    // surviving process and no pane. Reading the total as current backlog is the error this
    // suffix prevents; an unexplained number that never moves stops being information.
    const abandoned = reconciliation.unterminated.counts.UNTERMINATED_ABANDONED;
    lines.push(`UNTERMINATED_LIVE=${reconciliation.unterminated.counts.UNTERMINATED_LIVE} ` +
      `UNTERMINATED_ABANDONED=${abandoned} ` +
      `unterminated_total=${reconciliation.unterminated.total}` +
      (abandoned > 0 ? `  (ABANDONED = historical open claims, not live resources; LIVE is the actionable gauge)` : ''));
  }
  return lines;
}

export const census: Command = async (ctx) => {
  const parsed = parseFlags(ctx.argv, { value: VALUE_FLAGS, boolean: BOOL_FLAGS });
  if ('error' in parsed) { ctx.stderr(`harness census: ${parsed.error}`); return { exitCode: 2 }; }
  const flags = parsed.parsed.flags;
  const get = (name: string): string | undefined => {
    const v = flags.get(name);
    return typeof v === 'string' ? v : undefined;
  };

  const runId = get('run-id');
  if (!flags.has('no-record') && runId === undefined && !flags.has('after-restart')) {
    ctx.stderr('harness census: --run-id is required unless --no-record is set');
    return { exitCode: 2 };
  }

  // Default scope is this repository checkout: the control plane owns its own
  // panes and must not claim panes belonging to other projects.
  const scopeCwd = flags.has('all-cwd') ? undefined : (get('scope-cwd') ?? ctx.cwd);
  const workspace = get('workspace');
  const exempt = (get('exempt') ?? '').split(',').map((s) => s.trim()).filter((s) => s.length > 0);
  const events = (await readAllEvents(undefined, ctx.eventReader?.(), CENSUS_EVENT_TYPES)) as unknown as StoredEvent[];
  if (flags.has('after-restart')) {
    const restart = reconcileAfterRestart(events);
    if (flags.has('json')) {
      // Keep the operator-facing machine output bounded even for a large store;
      // the text view names each evidence class, while this is a summary.
      ctx.stdout(JSON.stringify({
        source: restart.source,
        counts: restart.counts,
        reason_counts: restartReasonCounts(restart),
      }));
    } else {
      for (const line of formatRestartReconciliation(restart)) ctx.stdout(line);
    }
    return { exitCode: 0 };
  }
  let report: CensusReport;
  try {
    report = await runPaneCensus({ executor: ctx.executor }, {
      events,
      scope: {
        ...(scopeCwd === undefined ? {} : { cwd: scopeCwd }),
        ...(workspace === undefined ? {} : { workspace_id: workspace }),
      },
      exemptPaneIds: exempt,
      ...(runId === undefined ? {} : { viewerRunId: runId }),
      ...(ctx.now === undefined ? {} : { observedAt: ctx.now().toISOString() }),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    // Record the failure when we can: an unreadable runtime is itself evidence.
    if (runId !== undefined) {
      await recordCensusUnavailable(
        { ...(ctx.now === undefined ? {} : { now: ctx.now }) },
        { runId, detail },
      );
    }
    ctx.stderr(`harness census: runtime pane read failed: ${detail}`);
    // E14-T2: the runtime census verdict prints NOTHING on stdout here (no
    // Store-backed verdict may be printed without a successful read) - but a
    // failed read must still make persisted OPEN attempts visible as UNKNOWN,
    // never silently absent. reconcileAttempts is fail-closed by construction:
    // a throwing reader can only ever produce `unknown`, never `absent`. This
    // is additional stderr, appended after the line above; it changes neither
    // stdout (still empty) nor the exit code (still 1).
    const failed = await reconcileAttempts(events, () => { throw error; });
    if (failed.attempts.length > 0) {
      ctx.stderr(`harness census: reconciliation unknown=${failed.counts.unknown} ` +
        `live=${failed.counts.live} absent=${failed.counts.absent} ` +
        `unmanaged=${failed.counts.unmanaged} (runtime unreadable: every open attempt is ` +
        `UNKNOWN, none is reported absent)`);
    }
    return { exitCode: 1 };
  }

  if (!flags.has('no-record') && runId !== undefined) {
    // The census RAN, but its evidence must also be persistable: a store that
    // cannot be opened or written is an operational failure (exit 1), never a
    // crash and never a printed verdict that no Store bytes back up.
    try {
      await recordCensusEvidence(
        { ...(ctx.now === undefined ? {} : { now: ctx.now }) },
        { runId, report, ...(get('task-id') === undefined ? {} : { taskId: get('task-id') as string }) },
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      ctx.stderr(`harness census: failed to record census: ${detail}`);
      return { exitCode: 1 };
    }
  }

  // E14-T2: derive live pane ids from the SAME successful census read above
  // (no second runtime round-trip, no second chance to disagree with it).
  // This can never throw, so `reconciliation.census_ok` is always true here -
  // a throwing read was already handled and returned above.
  const reconciliation = await reconcileAttempts(events, () => livePaneIdsFromReport(report));

  if (flags.has('json')) {
    ctx.stdout(JSON.stringify({
      ...report,
      census_scope: {
        store: 'THIS_STORE',
        note: CENSUS_STORE_SCOPE_NOTE,
        other_store_admission_indistinguishable: true,
      },
      reconciliation,
    }));
  }
  else for (const line of formatReport(report, flags.has('verbose'), reconciliation)) ctx.stdout(line);

  return { exitCode: report.clean ? 0 : 3 };
};
