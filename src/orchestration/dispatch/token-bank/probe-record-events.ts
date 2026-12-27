// I/O boundary for probe-then-record. The pure decision logic stays
// in probe-record.ts (no I/O, no clock); this file is the only place that
// touches the Store: it appends the durable event kind
// `provider_probe_recorded` and replays those events back into the
// ProviderProbeRecord snapshot that admission consults.
//
// Decision: probe-then-record WITHOUT pre-reservation.
// The probe records ARE the availability signal — no ProviderCapacity/
// reservation input is required to gate on them.
import type { SessionWriter } from '#src/store/session-writer.ts';
import type { StoredEvent, Delivery } from '#src/store/guard/types.ts';
import {
  recordProviderProbe, isProviderProbeUnavailable,
} from './probe-record.ts';
import type { ProviderProbeRecord, ProviderProbeResult, ProbeObservationInput } from './types.ts';
export type { ProbeObservationInput } from './types.ts';

const DELIVERY: Delivery = { capability: 'socket_delivered', exactly_once: false, source_event_id: null };

/**
 * Append one probe observation as durable Store evidence. This is a raw,
 * append-only ModelRequestObserved fact ("provider X's real attempt ended
 * with result Y at this moment") — never a mutated snapshot. Two concurrent
 * observations never race on a read-modify-write because writing does not
 * read prior state first; the snapshot is derived entirely on read (see
 * readProviderProbeRecords).
 */
export async function writeProviderProbeObservation(shard: SessionWriter, input: ProbeObservationInput): Promise<StoredEvent> {
  return await shard.append({
    event_type: 'provider_probe_recorded',
    agent_id: 'token-bank-probe',
    host_id: 'localhost',
    payload: { provider: input.provider, outcome: input.result.kind },
    delivery: DELIVERY,
    ...(input.runId === undefined ? {} : { run_id: input.runId }),
    ...(input.taskId === undefined ? {} : { task_id: input.taskId }),
  });
}

function outcomeFromPayload(payload: unknown): ProviderProbeResult['kind'] | null {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const outcome = (payload as Record<string, unknown>).outcome;
  return outcome === 'success' || outcome === 'no_credit' || outcome === 'unavailable' ? outcome : null;
}

/**
 * Replays every `provider_probe_recorded` event, in event order, through the
 * pure recordProviderProbe fold to produce the latest-per-provider
 * availability snapshot. Malformed or foreign events are skipped, never
 * guessed at — this mirrors the existing event-replay pattern used by
 * launch.ts's nextAttempt() over child_admitted/child_failed.
 */
export function readProviderProbeRecords(events: readonly unknown[]): readonly ProviderProbeRecord[] {
  let records: readonly ProviderProbeRecord[] = [];
  for (const raw of events) {
    if (raw === null || typeof raw !== 'object') continue;
    const event = raw as Record<string, unknown>;
    if (event.event_type !== 'provider_probe_recorded') continue;
    const outcome = outcomeFromPayload(event.payload);
    const payload = event.payload as Record<string, unknown> | null;
    const provider = payload === null || typeof payload !== 'object' ? undefined : payload.provider;
    if (typeof provider !== 'string' || provider.trim() === '' || outcome === null) continue;
    records = recordProviderProbe(records, provider, { kind: outcome }).records;
  }
  return records;
}

/**
 * Decision: the admission gate consults probe records
 * directly, with no ProviderCapacity/reservation input. This is the ONE
 * predicate an admission gate needs: replay the Store's probe observations
 * for `provider` and ask whether the latest one marks it unavailable.
 */
export function providerProbeUnavailableFromEvents(events: readonly unknown[], provider: string): boolean {
  return isProviderProbeUnavailable(readProviderProbeRecords(events), provider);
}
