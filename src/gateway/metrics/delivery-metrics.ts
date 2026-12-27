import type { StoredEvent, UsageRecordedPayload, UsageMeasurement, UsageCost } from '#src/store/guard/types.ts';
import type {
  LatencyDistribution,
  FunnelDropOffDetail,
  NamedMeasurement,
  DeliveryMetrics,
} from './types.ts';
export type { LatencyDistribution, UsageCoverage, FunnelDropOffDetail, NamedMeasurement, DeliveryMetrics } from './types.ts';

type Admission = { event: StoredEvent; key: string; task_id: string | null; run_id: string | null };
const required = <T>(value: T | undefined, label: string): T => {
  if (value === undefined) throw new Error(`${label} missing`);
  return value;
};
const payload = (e: StoredEvent): Record<string, unknown> =>
  e.payload !== null && typeof e.payload === 'object' ? e.payload as Record<string, unknown> : {};
const text = (v: unknown): string | null => typeof v === 'string' && v.length > 0 ? v : null;
const identity = (e: StoredEvent): { task_id: string | null; run_id: string | null } => ({
  task_id: text(e.task_id) ?? text(e.correlation?.task_id) ?? text(payload(e)['task_id']),
  run_id: text(e.run_id) ?? text(e.correlation?.run_id) ?? text(payload(e)['run_id']),
});
const keyOf = (e: StoredEvent): string => {
  const i = identity(e);
  return i.run_id ?? (i.task_id === null ? `event:${e.event_id}` : `task:${i.task_id}`);
};
const time = (e: StoredEvent): number | null => { const t = Date.parse(e.recorded_at); return Number.isFinite(t) ? t : null; };
const hasIdentity = (e: StoredEvent, a: Admission): boolean => {
  const i = identity(e);
  // A run id separates duplicate attempts of one task. Fall back to task id
  // only for historical events that genuinely lack a run identity.
  return a.run_id !== null ? i.run_id === a.run_id
    : a.task_id !== null && i.task_id === a.task_id;
};
const terminal = (e: StoredEvent): boolean =>
  e.event_type === 'child_completed' || e.event_type === 'child_failed' || e.event_type === 'child_killed' ||
  (e.event_type === 'pane_lifecycle' && payload(e)['transition'] === 'pane_reclaimed');
const completion = (e: StoredEvent): boolean => e.event_type === 'child_completed';
const materialisation = (e: StoredEvent): boolean => e.event_type === 'pane_lifecycle' &&
  (payload(e)['transition'] === 'tab_created' || payload(e)['transition'] === 'pane_assigned');
const distribution = (samples: number[], unknown: number): LatencyDistribution => {
  const sorted = [...samples].sort((a, b) => a - b);
  return { samples_ms: sorted, unknown, min_ms: sorted[0] ?? null, max_ms: sorted.at(-1) ?? null,
    median_ms: sorted.length === 0 ? null : sorted.length % 2 === 1 ? required(sorted[(sorted.length - 1) / 2], 'median sample') :
      (required(sorted[sorted.length / 2 - 1], 'median lower sample') + required(sorted[sorted.length / 2], 'median upper sample')) / 2 };
};
const measurementClass = (v: unknown, field: string): 'EXACT' | 'APPROXIMATE' | 'UNKNOWN' => {
  // UsageCost deliberately has no EXACT representation. A raw/bypassed
  // payload claiming exact currency is malformed evidence, not exact cost.
  if (field !== 'cost' && v !== null && typeof v === 'object' && (v as Record<string, unknown>)['classification'] === 'EXACT') return 'EXACT';
  if (v !== null && typeof v === 'object' && (v as Record<string, unknown>)['classification'] === 'APPROXIMATE') return 'APPROXIMATE';
  return 'UNKNOWN';
};

/** Pure report over recorded events; no store, clock, or runtime access. */
export function measureDelivery(events: readonly StoredEvent[]): DeliveryMetrics {
  const admissions: Admission[] = events.filter(e => e.event_type === 'child_admitted')
    .map(event => { const i = identity(event); return { event, key: keyOf(event), ...i }; });
  // Index once, retaining both identity dimensions. An admission with a run id
  // matches only run-id events; historical admissions without one match by task
  // id. Keeping separate buckets preserves hasIdentity's exact semantics,
  // including duplicate admissions and events that carry both ids.
  const byRunId = new Map<string, StoredEvent[]>();
  const byTaskId = new Map<string, StoredEvent[]>();
  for (const event of events) {
    const i = identity(event);
    if (i.run_id !== null) {
      const bucket = byRunId.get(i.run_id);
      if (bucket) bucket.push(event); else byRunId.set(i.run_id, [event]);
    }
    if (i.task_id !== null) {
      const bucket = byTaskId.get(i.task_id);
      if (bucket) bucket.push(event); else byTaskId.set(i.task_id, [event]);
    }
  }
  const eventsFor = (a: Admission): readonly StoredEvent[] => {
    const candidates = a.run_id !== null ? (byRunId.get(a.run_id) ?? [])
      : a.task_id !== null ? (byTaskId.get(a.task_id) ?? []) : [];
    // Retain the canonical predicate at the indexed boundary so future
    // identity changes cannot silently alter metric membership.
    return candidates.filter(e => hasIdentity(e, a));
  };
  const stages = (kind: StoredEvent['event_type']): Set<string> => new Set(
    admissions.flatMap(a => eventsFor(a).filter(e => e.event_type === kind).map(() => a.key)),
  );
  const started = stages('child_started');
  const completed = stages('child_completed');
  const verified = new Set<string>();
  for (const a of admissions) {
    if (eventsFor(a).some(e => e.event_type === 'child_completed' &&
      (payload(e)['verified'] === true || payload(e)['record'] !== undefined))) verified.add(a.key);
  }
  const terminalFor = (a: Admission): StoredEvent[] => eventsFor(a).filter(terminal);
  const endedByRunEnd = (a: Admission): boolean => eventsFor(a).some(e => e.event_type === 'run_end');
  const none = admissions.filter(a => terminalFor(a).length === 0);
  // This is the recorded-event counterpart of census' unterminated total.
  // A runtime pane census is intentionally not inferred from timestamps or
  // materialisation events: those bytes cannot prove that a pane is live.
  const unterminated = none.filter(a => !endedByRunEnd(a));
  const unterminatedLive: NamedMeasurement = {
    value: null, classification: 'NAMED',
    reason: 'runtime pane state is not present in recorded events; liveness cannot be determined from recorded bytes alone',
  };
  const killedAfter = admissions.filter(a => terminalFor(a).some(e => e.event_type === 'child_killed') &&
    eventsFor(a).some(completion)).length;
  const killedWithout = admissions.filter(a => terminalFor(a).some(e => e.event_type === 'child_killed') &&
    !eventsFor(a).some(completion)).length;
  const taskAdmissions = new Map<string, Admission[]>();
  for (const a of admissions) if (a.task_id !== null) taskAdmissions.set(a.task_id, [...(taskAdmissions.get(a.task_id) ?? []), a]);
  const duplicateTaskIds = [...taskAdmissions].filter(([, as]) => as.length > 1).map(([id]) => id);
  const readmitted = [...taskAdmissions].filter(([, as]) => as.some((a, n) => n > 0 &&
    as.slice(0, n).some(previous => events.some(e => e.event_type === 'child_killed' && hasIdentity(e, previous))))).map(([id]) => id);
  const usageEvents = events.filter(e => e.event_type === 'usage_recorded');
  const fieldNames = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'reasoning_tokens', 'total_tokens', 'duration', 'cost'];
  const fields: Record<string, Record<'EXACT' | 'APPROXIMATE' | 'UNKNOWN', number>> = {};
  for (const name of fieldNames) fields[name] = { EXACT: 0, APPROXIMATE: 0, UNKNOWN: 0 };
  for (const e of usageEvents) for (const name of fieldNames) required(fields[name], `usage field ${name}`)[measurementClass(payload(e)[name], name)] += 1;
  const latencyFor = (target: (e: StoredEvent) => boolean): LatencyDistribution => {
    const samples: number[] = []; let unknown = 0;
    for (const a of admissions) { const at = time(a.event); const found = eventsFor(a).filter(target).map(time).filter((v): v is number => v !== null).sort((x, y) => x - y)[0];
      if (at === null || found === undefined || found < at) unknown += 1; else samples.push(found - at); }
    return distribution(samples, unknown);
  };
  const dropOff = [admissions.length - started.size, started.size - completed.size, completed.size - verified.size];
  const dropOffDetails: FunnelDropOffDetail[] = [
    admissions.length === 0
      ? { stage: 'admitted_to_started', value: null, classification: 'UNKNOWN', reason: 'no admissions were observed; absence is UNKNOWN, not zero' }
      : { stage: 'admitted_to_started', value: required(dropOff[0], 'admitted-to-started drop-off'), classification: 'MEASURED', reason: 'admissions and starts are observed' },
    completed.size > started.size
      ? { stage: 'started_to_completed', value: required(dropOff[1], 'started-to-completed drop-off'), classification: 'NAMED', reason: 'completed events exceed observed starts because launch-only children are never observed starting' }
      : started.size === 0
        ? { stage: 'started_to_completed', value: null, classification: 'UNKNOWN', reason: 'no starts were observed; absence is UNKNOWN, not zero' }
        : { stage: 'started_to_completed', value: required(dropOff[1], 'started-to-completed drop-off'), classification: 'MEASURED', reason: 'starts and completions are observed' },
    completed.size === 0
      ? { stage: 'completed_to_verified', value: null, classification: 'UNKNOWN', reason: 'no completions were observed; absence is UNKNOWN, not zero' }
      : { stage: 'completed_to_verified', value: required(dropOff[2], 'completed-to-verified drop-off'), classification: 'MEASURED', reason: 'completions and verification are observed' },
  ];
  return {
    funnel: { admitted: admissions.length, started: started.size, completed: completed.size, verified: verified.size,
      drop_off: dropOff, drop_off_details: dropOffDetails },
    terminal_coverage: { admissions: admissions.length, reached_terminal: admissions.length - none.length, reached_none: none.length,
      none_task_ids: none.map(a => a.task_id).filter((v): v is string => v !== null),
      unterminated_total: unterminated.length,
      unterminated_abandoned_or_unknown: unterminated.length,
      unterminated_live: unterminatedLive },
    reclaim: { killed_after_completion: killedAfter, killed_without_completion: killedWithout },
    duplication: { duplicate_task_ids: duplicateTaskIds, readmitted_after_kill_task_ids: readmitted },
    usage: { runs_with_usage_recorded: new Set(usageEvents.map(keyOf)).size, fields },
    latency: { admitted_to_materialisation: latencyFor(materialisation), admitted_to_terminal: latencyFor(terminal) },
  };
}
