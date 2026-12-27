// cli/commands/agents/registry-query.ts — direct store query for
// `harness agents list` / `harness agents context`.
//
// Replaces the deleted src/evidence/registry derive/registry provenance
// system (owner FINAL DECISION: losing provenance detail is accepted). Reads
// committed events via the same direct store-read seam status/stop/usage
// already use (src/gateway/reads/queries.ts) and derives one plain record
// per run_id — no provenance tags, no alias resolution, no agent_registered
// role/capabilities. `--id`/lookup resolves run_id ONLY.

import type { StoredEvent } from '../../../../src/store/guard/types.ts';
import type { AgentRecord, AgentStatus } from './types.ts';

export type { AgentRecord, AgentStatus } from './types.ts';

const CHILD_LIFECYCLE_KINDS = [
  'child_admitted', 'child_started', 'child_completed', 'child_failed', 'child_killed',
] as const;

function isLifecycleKind(kind: string): boolean {
  return (CHILD_LIFECYCLE_KINDS as readonly string[]).includes(kind);
}

function statusStateOf(kind: string): string {
  return kind.startsWith('child_') ? kind.slice('child_'.length) : kind;
}

function nonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

function plainObject(v: unknown): Record<string, unknown> | undefined {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function correlationField(e: StoredEvent, field: string): string | undefined {
  const c = e.correlation as Record<string, unknown> | undefined;
  const v = c ? c[field] : undefined;
  return nonEmptyString(v) ? v : undefined;
}

function taskIdOf(e: StoredEvent): string | undefined {
  if (nonEmptyString(e.task_id)) return e.task_id;
  return correlationField(e, 'task_id');
}

/** run_id, else correlation.run_id, else session_id — the same run-key rule the deleted registry used. */
export function runKeyOf(e: StoredEvent): string {
  if (nonEmptyString(e.run_id)) return e.run_id;
  const c = correlationField(e, 'run_id');
  if (c !== undefined) return c;
  return e.session_id;
}

function byChronology(events: readonly StoredEvent[]): StoredEvent[] {
  return [...events].sort((a, b) => {
    const da = Date.parse(a.recorded_at);
    const db = Date.parse(b.recorded_at);
    if (db !== da) return da - db;
    return a.session_seq - b.session_seq;
  });
}

function argvFlag(argv: readonly string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  if (i < 0 || i + 1 >= argv.length) return undefined;
  const v = argv[i + 1] as string;
  return nonEmptyString(v) ? v : undefined;
}

// The ONLY argv flags ever parsed out of a committed child_admitted argv —
// same restriction as the deleted derive.ts (never the prompt prose).
function lastAdmissionArgv(admissions: readonly StoredEvent[]): readonly string[] | undefined {
  for (let i = admissions.length - 1; i >= 0; i--) {
    const raw = plainObject((admissions[i] as StoredEvent).payload)?.argv;
    if (Array.isArray(raw) && raw.every((a) => typeof a === 'string')) return raw as readonly string[];
  }
  return undefined;
}

export interface ListFilter {
  status?: string;
  task_id?: string;
}

export interface TaskStatusEntry {
  task_id: string;
  status: AgentStatus;
  status_as_of: string;
}

export interface AgentContext {
  run_id: string;
  status: AgentStatus | null;
  status_as_of: string | null;
  tasks: readonly TaskStatusEntry[];
}

function groupByRun(events: readonly StoredEvent[]): Map<string, StoredEvent[]> {
  const groups = new Map<string, StoredEvent[]>();
  for (const e of events) {
    const key = runKeyOf(e);
    const g = groups.get(key);
    if (g) g.push(e);
    else groups.set(key, [e]);
  }
  return groups;
}

function deriveRecord(runId: string, events: readonly StoredEvent[]): AgentRecord {
  const chrono = byChronology(events);
  const admissions = chrono.filter((e) => e.event_type === 'child_admitted');
  const lifecycle = chrono.filter((e) => isLifecycleKind(e.event_type));
  const last = lifecycle.length > 0 ? (lifecycle[lifecycle.length - 1] as StoredEvent) : undefined;
  const status: AgentStatus | null = last
    ? { state: statusStateOf(last.event_type), from_event_id: last.event_id }
    : null;
  const statusAsOf = last?.recorded_at ?? null;

  const argv = lastAdmissionArgv(admissions);
  const provider = argv ? (argvFlag(argv, '--provider') ?? null) : null;
  const model = argv ? (argvFlag(argv, '--model') ?? null) : null;
  const thinking = argv ? (argvFlag(argv, '--thinking') ?? null) : null;

  let taskId: string | null = null;
  for (const e of admissions) {
    if (nonEmptyString(e.task_id)) { taskId = e.task_id; break; }
  }

  const lastEvent = chrono[chrono.length - 1] as StoredEvent;
  return {
    run_id: runId,
    session_id: (chrono[0] as StoredEvent).session_id,
    task_id: taskId,
    provider,
    model,
    thinking,
    status,
    status_as_of: statusAsOf,
    last_event_at: lastEvent.recorded_at,
  };
}

/** All agent records, one per run_id, sorted by run_id, optionally filtered. */
export function listAgentRecords(events: readonly StoredEvent[], filter: ListFilter = {}): AgentRecord[] {
  const groups = groupByRun(events);
  const records: AgentRecord[] = [];
  for (const [runId, group] of groups) records.push(deriveRecord(runId, group));
  records.sort((a, b) => a.run_id.localeCompare(b.run_id));
  return records.filter((r) => {
    if (filter.status !== undefined && r.status?.state !== filter.status) return false;
    if (filter.task_id !== undefined && r.task_id !== filter.task_id) return false;
    return true;
  });
}

/** One run's context: status plus per-task last-lifecycle-event statuses. `id` resolves a run_id only. */
export function getAgentContext(events: readonly StoredEvent[], id: string): AgentContext | undefined {
  const group = events.filter((e) => runKeyOf(e) === id);
  if (group.length === 0) return undefined;
  const record = deriveRecord(id, group);
  const chrono = byChronology(group);
  const lifecycle = chrono.filter((e) => isLifecycleKind(e.event_type));
  const perTaskLast = new Map<string, StoredEvent>();
  for (const e of lifecycle) {
    const t = taskIdOf(e);
    if (t === undefined) continue;
    perTaskLast.set(t, e); // chrono order: last write per task wins
  }
  const tasks: TaskStatusEntry[] = [...perTaskLast.keys()].sort().map((t) => {
    const e = perTaskLast.get(t) as StoredEvent;
    return {
      task_id: t,
      status: { state: statusStateOf(e.event_type), from_event_id: e.event_id },
      status_as_of: e.recorded_at,
    };
  });
  return { run_id: id, status: record.status, status_as_of: record.status_as_of, tasks };
}
