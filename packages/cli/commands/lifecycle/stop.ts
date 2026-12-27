// `harness lifecycle stop`: best-effort operator stop for in-flight wave nodes.
// It closes each known pane and records child_killed. The scheduler is not
// force-killed: an in-flight child may still finish if its pane cannot close.
//
// US014-T47: a task whose RECORD lacks a tab (spawn --launch-only records
// child_admitted BEFORE the tab exists and never re-snapshots) was
// unreachable: stop read the record, found no tab, and printed stopped=- while
// the pane stayed live forever. stop now falls back to the pane recorded in
// that run's pane_lifecycle events — the same committed evidence
// `wave --recover` already trusts (pattern of recoveryTargets in wave.ts;
// nothing private is imported). A pane those events prove already reclaimed is
// never closed again, --protect is honoured for evidence-resolved tabs too,
// and a task with no pane evidence anywhere is REFUSED BY NAME (non-zero) —
// silence is the defect this fixes. A successful stop records the in-flight
// attempt as a retryable failed terminal state.
//
// US014-STOP-PANEID: explicit run/pane selectors. When one task_id spans
// several runs (duplicate admission aliasing one run_id across panes — see
// the task-keyed view can point
// at a DEAD pane while a LIVE pane belongs to a different run and no command
// can name it. stop now selects per (task_id, run_id) — never a silent
// latest-wins collapse — with:
//   --run-id <id>   restrict to one run's panes (record binding or that run's
//                   pane_lifecycle evidence; for a wave run the governing
//                   record is resolved through the pane events' correlation)
//   --pane-id <id>  target exactly one pane, even when the record's task view
//                   points elsewhere
// A task whose panes still match MORE THAN ONE run is REFUSED (exit 3, the
// close.ts ambiguity convention) naming every candidate: closing the wrong
// agent's pane is the failure this prevents. Nothing guessed, nothing
// fabricated: a stopped task is child_killed with its terminal record state and
// — when the pane came from pane events rather than the record — an evidence
// block naming the source run, tab, pane and event ids.
// E9-T7: the store reads and the per-run view reconstruction live in the
// application seam (src/gateway/reads/queries.ts); the pane close + child_killed
// recording is `queries.closeStoppedPane` (payload key-for-key identical to
// the pre-seam code). This command keeps selection, refusals and rendering.
import type { Command } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import type { StoredEvent } from '../../../../src/store/guard/types.ts';
import {
  closeStoppedPane, effectiveTaskState, latestTaskViewsByRun, readStoreEvents,
} from '../../../../src/gateway/reads/queries.ts';
import type { TaskRecord } from '../../../../src/orchestration/core/types.ts';
import { validateLeafRunOwner } from '../../../../src/orchestration/control/admission/scoped-ownership.ts';

// Bounded so a pathological pane-event stream can never push the child_killed
// payload past the Store's payload limit; the LAST evidence ids win.
const MAX_PANE_EVIDENCE_EVENT_IDS = 8;

const IN_FLIGHT = ['admitted', 'started', 'running'];

// Pane evidence for ONE task's ONE run, from committed pane_lifecycle bytes
// alone. `tab_created`/`pane_assigned` carry the real tab/pane; a
// `pane_reclaimed` for a tab is proof that pane is already released. Scoped to
// (task_id, run_id) so two runs sharing a task_id can never hand stop the
// wrong pane (US014-T41's ghost-pane shape).
interface PaneEvidence {
  tab_id: string | null;
  pane_id: string | null;
  evidence_event_ids: string[];
  reclaimed_tabs: ReadonlySet<string>;
}

function recordBindingForRun(events: readonly StoredEvent[], taskId: string, runId: string): { tab_id: string | null; pane_id: string | null } {
  let binding = { tab_id: null as string | null, pane_id: null as string | null };
  for (const ev of events) {
    const payload = ev.payload as Record<string, unknown> | null;
    const record = payload?.record as Record<string, unknown> | undefined;
    if (record?.task_id !== taskId || record?.run_id !== runId) continue;
    binding = {
      tab_id: typeof record.tab_id === 'string' && record.tab_id.length > 0 ? record.tab_id : null,
      pane_id: typeof record.pane_id === 'string' && record.pane_id.length > 0 ? record.pane_id : null,
    };
  }
  return binding;
}

function paneEvidenceForRun(events: readonly StoredEvent[], taskId: string, runId: string): PaneEvidence | undefined {
  let tab: string | null = null;
  let pane: string | null = null;
  let evidenceEventIds: string[] = [];
  const reclaimed = new Set<string>();
  for (const ev of events) {
    if (ev.event_type !== 'pane_lifecycle') continue;
    if (ev.run_id !== runId && ev.correlation?.run_id !== runId) continue;
    const top = typeof ev.task_id === 'string' && ev.task_id.length > 0 ? ev.task_id : ev.correlation?.task_id;
    if (top !== taskId) continue;
    const payload = ev.payload as Record<string, unknown> | null;
    if (payload?.['transition'] === 'pane_reclaimed' && typeof payload?.['tab_id'] === 'string') {
      reclaimed.add(payload['tab_id'] as string);
      continue;
    }
    const t = payload?.['tab_id'];
    const p = payload?.['pane_id'];
    if (typeof t !== 'string' || t.length === 0 || typeof p !== 'string' || p.length === 0) continue;
    tab = t;
    pane = p;
    evidenceEventIds = [...evidenceEventIds, ev.event_id].slice(-MAX_PANE_EVIDENCE_EVENT_IDS);
  }
  if (tab === null) return undefined;
  return { tab_id: tab, pane_id: pane, evidence_event_ids: evidenceEventIds, reclaimed_tabs: reclaimed };
}

// A value flag's string value, or undefined when absent. Empty strings are a
// usage error at the call site (an empty selector must never silently widen).
function selector(flags: Map<string, string | true>, name: string): string | undefined {
  const v = flags.get(name);
  return typeof v === 'string' ? v : undefined;
}

// One closeable pane candidate for a (task_id, run_id) identity. `record` is
// the GOVERNING record: the latest per-run record the pane correlates to
// (US014-T41 selection discipline). It is transitioned to terminal failed
// state when embedded in child_killed; stop never fabricates a pane identity.
interface Target {
  task_id: string;
  run_id: string;         // the run whose record/evidence produced the pane
  tab_id: string | null;
  pane_id: string | null;
  record: TaskRecord;
  /** Original pane binding before pane projection overlays it. */
  recordBinding: { tab_id: string | null; pane_id: string | null };
  evidence: PaneEvidence | undefined;
}

function targetLine(t: Target): string {
  return `  task_id=${t.record.task_id} run_id=${t.run_id} state=${t.record.state} tab_id=${t.tab_id ?? '-'} pane_id=${t.pane_id ?? '-'} updated_at=${t.record.updated_at}`;
}

export const STOP_FLAG_SPEC = { value: ['task-id', 'run-id', 'pane-id', 'protect', 'parent-run'], boolean: ['json'] } as const;

export const stop: Command = async (ctx) => {
  const p = parseFlags(ctx.argv, STOP_FLAG_SPEC);
  if ('error' in p) { ctx.stderr(`harness stop: ${p.error}`); return { exitCode: 2 }; }
  const f = p.parsed.flags;
  const requested = selector(f, 'task-id');
  const runSel = selector(f, 'run-id');
  const paneSel = selector(f, 'pane-id');
  const actorRunId = selector(f, 'parent-run');
  for (const [name, value] of [['task-id', requested], ['run-id', runSel], ['pane-id', paneSel]] as const) {
    if (value === '') { ctx.stderr(`harness stop: --${name} requires a non-empty value`); return { exitCode: 2 }; }
  }
  const protectedTabs = typeof f.get('protect') === 'string' ? (f.get('protect') as string).split(',').filter(Boolean) : [];
  const events = await readStoreEvents(undefined, ctx.eventReader?.());

  // Per-run views (US014-T41): runs sharing a task_id are DISTINCT candidates,
  // never collapsed to a latest winner. Selection is by explicit selector or
  // by nothing at all (bare stop) — a task matching several runs is refused
  // below, never guessed.
  const views = latestTaskViewsByRun(events);
  const viewByKey = new Map(views.map((v) => [`${v.task_id}\u0000${v.record.run_id}`, v] as const));
  const targets = new Map<string, Target>(); // key: task \0 run
  for (const v of views) {
    if (!IN_FLIGHT.includes(effectiveTaskState(v))) continue;
    if (requested !== undefined && v.task_id !== requested) continue;
    if (runSel !== undefined && v.record.run_id !== runSel) continue;
    const evidence = paneEvidenceForRun(events, v.task_id, v.record.run_id);
    const recordTab = v.record.tab_id !== null && v.record.tab_id.length > 0 ? v.record.tab_id : null;
    const recordPane = v.record.pane_id !== null && v.record.pane_id.length > 0 ? v.record.pane_id : null;
    targets.set(`${v.task_id}\u0000${v.record.run_id}`, {
      task_id: v.task_id,
      run_id: v.record.run_id,
      tab_id: recordTab ?? evidence?.tab_id ?? null,
      pane_id: recordPane ?? evidence?.pane_id ?? null,
      record: v.record,
      recordBinding: recordBindingForRun(events, v.task_id, v.record.run_id),
      evidence,
    });
  }

  // Pane-evidence targets for runs with no record view of their own — the
  // orphaned-pane shape (US014-STOP-PANEID / dup-admission F3): a wave run's
  // pane_lifecycle events bind a LIVE pane while every record snapshot for the
  // task carries a different (aliased) run id and a dead pane. The governing
  // record is the latest record for the run the pane events correlate to;
  // without an IN-FLIGHT governing record there is nothing stop may honestly
  // kill, so the pane is refused BY NAME — never closed unrecorded.
  for (const ev of events) {
    if (ev.event_type !== 'pane_lifecycle') continue;
    const topTask = typeof ev.task_id === 'string' && ev.task_id.length > 0 ? ev.task_id : ev.correlation?.task_id;
    const topRun = typeof ev.run_id === 'string' && ev.run_id.length > 0 ? ev.run_id : ev.correlation?.run_id;
    if (typeof topTask !== 'string' || topTask.length === 0 || typeof topRun !== 'string' || topRun.length === 0) continue;
    if (requested !== undefined && topTask !== requested) continue;
    if (runSel !== undefined && topRun !== runSel) continue;
    const key = `${topTask}\u0000${topRun}`;
    if (targets.has(key)) continue;
    const evidence = paneEvidenceForRun(events, topTask, topRun);
    if (evidence === undefined) continue;
    // A HEALTHY scheduler task's pane events carry the wave run id while the
    // record snapshot carries the child run id — one pane, one candidate: the
    // binding is already covered. Only a DIFFERENT pane binding for the same
    // task (the duplicate-admission defect) is a distinct run candidate.
    const alreadyBound = [...targets.values()].some((t) =>
      t.task_id === topTask && t.tab_id === evidence.tab_id && t.pane_id === evidence.pane_id);
    if (alreadyBound) continue;
    // The pane events' correlated run names the governing child record.
    let corrRun: string | undefined;
    for (const e2 of events) {
      if (e2.event_type !== 'pane_lifecycle') continue;
      if (e2.run_id !== topRun && e2.correlation?.run_id !== topRun) continue;
      const t2 = typeof e2.task_id === 'string' && e2.task_id.length > 0 ? e2.task_id : e2.correlation?.task_id;
      if (t2 !== topTask) continue;
      const c = e2.correlation?.run_id;
      if (typeof c === 'string' && c.length > 0) corrRun = c;
    }
    const governing = corrRun !== undefined ? viewByKey.get(`${topTask}\u0000${corrRun}`) : undefined;
    if (governing === undefined || !IN_FLIGHT.includes(effectiveTaskState(governing))) {
      const state = governing !== undefined
        ? ` (run ${corrRun} is state ${effectiveTaskState(governing)})`
        : corrRun !== undefined
        ? ` (run ${corrRun} has no in-flight record snapshot)`
        : ' (pane events carry no correlated run)';
      ctx.stderr(`harness stop: ${topTask}: pane ${evidence.pane_id ?? evidence.tab_id} from run ${topRun} has no in-flight record to stop${state} — not closed`);
      continue;
    }
    targets.set(key, {
      task_id: topTask,
      run_id: topRun,
      tab_id: evidence.tab_id,
      pane_id: evidence.pane_id,
      record: governing.record,
      recordBinding: recordBindingForRun(events, topTask, governing.record.run_id),
      evidence,
    });
  }

  // --pane-id narrows to exactly one pane binding, even when the record's
  // task view points elsewhere (US014-STOP-PANEID).
  const selectable = paneSel !== undefined
    ? [...targets.values()].filter((t) => t.pane_id === paneSel)
    : [...targets.values()];
  const sorted = selectable.sort((a, b) =>
    a.task_id.localeCompare(b.task_id) || a.run_id.localeCompare(b.run_id));
  const hasPane = (t: Target) => t.tab_id !== null;

  if (sorted.length === 0) {
    ctx.stderr(paneSel !== undefined
      ? `harness stop: no pane_lifecycle evidence or record binds pane ${paneSel} to an in-flight task`
      : 'harness stop: no in-flight task found');
    return { exitCode: 1 };
  }

  // Ambiguity is REFUSED, never guessed (US014-STOP-PANEID req 1; close.ts
  // convention exit 3): a task matching panes in more than one run, or a pane
  // claimed by more than one record, closes NOTHING until the caller names the
  // run or pane explicitly.
  if (requested !== undefined && paneSel === undefined) {
    const runs = new Set(sorted.filter(hasPane).map((t) => t.run_id));
    if (runs.size > 1) {
      ctx.stderr(`harness stop: REFUSED — task ${requested} matches panes in ${runs.size} runs; ` +
        'refusing to pick one (closing the wrong agent\'s pane is the failure this prevents). ' +
        'Re-run with --run-id or --pane-id naming exactly one:');
      for (const t of sorted) ctx.stderr(targetLine(t));
      return { exitCode: 3 };
    }
  }
  if (paneSel !== undefined && sorted.length > 1) {
    ctx.stderr(`harness stop: REFUSED — pane ${paneSel} is claimed by ${sorted.length} records; ` +
      'refusing to pick one. Narrow with --run-id (and --task-id) until exactly one remains:');
    for (const t of sorted) ctx.stderr(targetLine(t));
    return { exitCode: 3 };
  }
  // Bare stop (no selectors): per-task ambiguity still refuses — by name,
  // never by guessing — while unambiguous tasks proceed.
  const ambiguousTasks = new Set<string>();
  if (requested === undefined && paneSel === undefined) {
    const runsByTask = new Map<string, Set<string>>();
    for (const t of sorted) {
      if (!hasPane(t)) continue;
      const runs = runsByTask.get(t.task_id) ?? new Set<string>();
      runs.add(t.run_id);
      runsByTask.set(t.task_id, runs);
    }
    for (const [task, runs] of runsByTask) {
      if (runs.size > 1) {
        ambiguousTasks.add(task);
        ctx.stderr(`harness stop: REFUSED — task ${task} matches panes in ${runs.size} runs ` +
          `(${[...runs].sort().join(', ')}); refusing to pick one — re-run with --run-id or --pane-id for this task`);
      }
    }
  }

  const stopped: string[] = [];
  for (const t of sorted) {
    if (ambiguousTasks.has(t.task_id)) continue; // refusal already named above
    // The record's own tab wins; the run's pane_lifecycle events are the
    // fallback for a record that predates its tab (US014-T47).
    if (t.tab_id === null) {
      ctx.stderr(`harness stop: ${t.task_id}: no tab in the record and no pane_lifecycle evidence for run ${t.run_id} — nothing to close`);
      continue;
    }
    if (t.evidence !== undefined && t.evidence.reclaimed_tabs.has(t.tab_id)) {
      ctx.stderr(`harness stop: ${t.task_id}: pane for tab ${t.tab_id} already reclaimed (pane_lifecycle pane_reclaimed) — not closed again`);
      continue;
    }
    if (protectedTabs.includes(t.tab_id)) { ctx.stderr(`harness stop: protected tab for ${t.task_id}`); continue; }
    const ownerError = validateLeafRunOwner(events, t.run_id, actorRunId);
    if (ownerError !== null) { ctx.stderr(`harness stop: ${t.task_id}: ${ownerError}`); continue; }
    try {
      await closeStoppedPane(
        { ...(ctx.executor === undefined ? {} : { executor: ctx.executor }) },
        {
          taskId: t.task_id,
          runId: t.run_id,
          // latestTaskViewsByRun projects pane evidence onto the view; restore
          // the persisted binding so closeStoppedPane can identify evidence
          // sourced outside the record and preserve the honest snapshot.
          record: { ...t.record, ...t.recordBinding },
          tabId: t.tab_id,
          paneId: t.pane_id,
          protectedTabIds: protectedTabs,
          ...(t.recordBinding.tab_id === t.tab_id
            ? {}
            : { evidencePaneEventIds: t.evidence?.evidence_event_ids ?? [] }),
        },
      );
    }
    catch (e) { ctx.stderr(`harness stop: ${t.task_id}: ${e instanceof Error ? e.message : String(e)}`); continue; }
    stopped.push(t.task_id);
  }
  if (f.has('json')) ctx.stdout(JSON.stringify({ stopped, semantics: 'best_effort_pane_close' })); else ctx.stdout(`stopped=${stopped.join(',') || '-'} semantics=best_effort_pane_close`);
  return { exitCode: stopped.length ? 0 : 1 };
};
