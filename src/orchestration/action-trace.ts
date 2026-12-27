// Explainable Pi action trace, first slice: bounded turn/tool boundary events.
// Raw prompts and tool inputs/outputs are intentionally accepted only to derive
// metadata; they are never persisted. Later slices can add decisions, waits,
// retries, and context snapshots without changing this correlation contract.

import type { SessionWriter } from '#src/store/session-writer.ts';
import { openSessionWriter } from '#src/store/session-writer.ts';
import type { Correlation, EventType, StoredEvent } from '#src/store/guard/types.ts';
import type { Redactable } from '#src/store/guard/redaction.ts';

import { ACTION_TRACE_KINDS } from '#src/store/guard/schema.ts';
export { ACTION_TRACE_KINDS };
export type ActionTraceKind = (typeof ACTION_TRACE_KINDS)[number];

type BoundaryStatus = 'started' | 'completed' | 'failed' | 'cancelled';
export interface ActionTraceOptions {
  agent_id: string;
  host_id: string;
  run_id?: string;
  task_id?: string;
  correlation?: Correlation;
}
export interface ActionTraceFilter {
  session_id?: string;
  run_id?: string;
  task_id?: string;
}
export interface ActionTraceAbsence {
  reason: 'no_action_trace_events';
  missing_kinds: readonly ActionTraceKind[];
}
export interface ActionTraceQuery {
  events: readonly StoredEvent[];
  absence?: ActionTraceAbsence;
}

const DELIVERY = { capability: 'socket_delivered' as const, exactly_once: false as const, source_event_id: null };
const ACTION_KINDS = new Set<string>(ACTION_TRACE_KINDS);

/** Production callers use the same closed vocabulary as the read-side filter. */
export function isActionTraceKind(value: string): value is ActionTraceKind {
  return ACTION_KINDS.has(value);
}

function bounded(value: string, field: string): string {
  if (value.length === 0 || value.length > 256 || /[\r\n]/.test(value)) {
    throw new TypeError(`${field}: required bounded one-line string`);
  }
  return value;
}

function metadata(summary: string | undefined): { supplied: boolean; length: number | null } {
  return summary === undefined ? { supplied: false, length: null } : { supplied: true, length: summary.length };
}

export class ActionTraceRecorder {
  private tail: Promise<void> = Promise.resolve();
  readonly shard: SessionWriter;
  private readonly options: ActionTraceOptions;
  private constructor(shard: SessionWriter, options: ActionTraceOptions) {
    this.shard = shard;
    this.options = options;
    bounded(options.agent_id, 'agent_id');
    bounded(options.host_id, 'host_id');
  }

  static async open(session_id: string, options: ActionTraceOptions): Promise<ActionTraceRecorder> {
    return new ActionTraceRecorder(await openSessionWriter(session_id), options);
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.tail.then(operation);
    this.tail = next.then(() => undefined, () => undefined);
    return next;
  }

  private record(kind: ActionTraceKind, payload: Record<string, unknown>, correlation?: Correlation): Promise<StoredEvent> {
    return this.serial(() => this.shard.append({
      event_type: kind as EventType,
      agent_id: this.options.agent_id,
      host_id: this.options.host_id,
      correlation: { ...(this.options.correlation ?? {}), ...(correlation ?? {}) },
      payload: payload as Redactable,
      delivery: DELIVERY,
      ...(this.options.run_id === undefined ? {} : { run_id: this.options.run_id }),
      ...(this.options.task_id === undefined ? {} : { task_id: this.options.task_id }),
    }));
  }

  turnStart(turn_id: string): Promise<StoredEvent> {
    return this.record('action_turn_start', { turn_id: bounded(turn_id, 'turn_id') });
  }

  turnEnd(turn_id: string, status: Exclude<BoundaryStatus, 'started'>): Promise<StoredEvent> {
    return this.record('action_turn_end', { turn_id: bounded(turn_id, 'turn_id'), status });
  }

  toolCallStart(tool_call_id: string, tool_name: string, input_summary?: string): Promise<StoredEvent> {
    return this.record('action_tool_start', {
      tool_call_id: bounded(tool_call_id, 'tool_call_id'),
      tool_name: bounded(tool_name, 'tool_name'),
      input: metadata(input_summary),
    });
  }

  toolCallEnd(tool_call_id: string, status: Exclude<BoundaryStatus, 'started'>, output_summary?: string, exit_code?: number): Promise<StoredEvent> {
    return this.record('action_tool_end', {
      tool_call_id: bounded(tool_call_id, 'tool_call_id'),
      status,
      output: metadata(output_summary),
      ...(exit_code === undefined ? {} : { exit_code }),
    });
  }

  readCommitted(): Promise<StoredEvent[]> { return this.serial(() => this.shard.readCommitted()); }
  close(): Promise<void> { return this.serial(() => this.shard.close()); }
}

export function queryActionTrace(events: readonly StoredEvent[], filter: ActionTraceFilter = {}): ActionTraceQuery {
  const filtered = events.filter((event) => {
    if (!ACTION_KINDS.has(event.event_type)) return false;
    if (filter.session_id !== undefined && event.session_id !== filter.session_id) return false;
    if (filter.run_id !== undefined && event.run_id !== filter.run_id) return false;
    if (filter.task_id !== undefined && event.task_id !== filter.task_id) return false;
    return true;
  }).sort((a, b) => a.session_seq - b.session_seq);
  if (filtered.length > 0) return { events: filtered };
  return { events: filtered, absence: { reason: 'no_action_trace_events', missing_kinds: ACTION_TRACE_KINDS } };
}
