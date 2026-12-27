// harness/events/usage-producer.ts — turn Pi's persisted provider usage into real
// `usage_recorded` events. Erasable-types only (stripped by Node by default).
//
// SOURCES (both programmatic; terminal chrome is never a source):
// 1. `pi_session_jsonl`      — Pi persists provider-reported usage on assistant
//    messages: ~/.pi/agent/sessions/<project>/<ts>_<session_id>.jsonl, entries
//    {type:"message", message:{role:"assistant", provider, model, usage:{
//    input, output, cacheRead, cacheWrite, reasoning, totalTokens, cost{...}}}}.
//    Token counts originate from the provider response (pi-ai
//    api/openai-completions.js `parseChunkUsage` maps prompt_tokens /
//    completion_tokens / prompt_tokens_details / completion_tokens_details);
//    `totalTokens` is Pi's arithmetic sum of those components; `cost` is Pi's
//    rate-table computation (`calculateCost`) — rate-derived, never billing.
// 2. `pi_rpc_session_stats`  — RPC `get_session_stats` response
//    (docs/rpc.md): {data:{tokens:{input,output,cacheRead,cacheWrite,total},
//    cost:number}}. Cumulative, Pi-side. NOTE: carries NO reasoning tokens and
//    NO provider/model — caller must supply provider/model identity out of band.
//
// ANTI-FALSE-ZERO POLICY (the entire point of this module):
// pi-ai's `parseChunkUsage` zero-fills provider fields that may be absent
// (`rawUsage.prompt_tokens || 0`, `prompt_tokens_details?.cached_tokens ?? 0`,
// ...). Therefore a 0 read back from the session JSONL is INDISTINGUISHABLE
// from "provider did not report this field". Pi's own code calls these
// "malformed zero-usage responses" (agent-session.js). So this producer
// classifies observed zeros as UNKNOWN — a zero might be a real measurement,
// but from this source we cannot know, and UNKNOWN never lies. Only strictly
// positive safe integers are EXACT. `duration` is UNKNOWN always: no source
// carries a measured duration, and estimating one would fabricate data.
// UNKNOWN and ABSENT are never zero; zero is a measurement we cannot make here.
//
// Cost is APPROXIMATE only (rule 'pi_rate_table' + pricing_version). The schema
// makes EXACT cost unrepresentable; this module never constructs one.
//
// Recording is NOT governing: nothing here feeds a scheduler. Do not wire it.

import { createInterface as readLines } from 'node:readline';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  usageMeasurementFromUnknown,
} from './schema.ts';
import type { UsageRecordedPayload, UsageMeasurement, UsageCost, UsageSource, StoredEvent, Correlation, Delivery } from './types.ts';
import type { PiUsage, PiSessionUsageEntry, SessionScan, UsageIdentity, RpcSessionStatsData, ProduceOptions, ProduceResult, CensusBucket, CensusResult } from './types.ts';
import { openSessionWriter } from '#src/store/session-writer.ts';
import type { Redactable } from './redaction.ts';

// Version of the rate table that produced APPROXIMATE costs. Pi computes cost
// from the model catalog shipped in this pi-coding-agent release; records keep
// the version so an old record is never silently reinterpreted when rates change.
export const PRICING_VERSION = 'pi-coding-agent@0.83.0';

const DELIVERY: Delivery = {
  capability: 'socket_delivered',
  exactly_once: false, // producer re-runs append duplicates — exactly-once NOT claimed
  source_event_id: null,
};

export class UsageProducerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageProducerError';
  }
}

interface RawTimestamped { timestamp?: unknown }

function asFiniteNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

// ISO8601 from an entry: prefer the ISO string timestamp, fall back to epoch-ms.
function entryTimestamp(rec: RawTimestamped, msg: RawTimestamped): string | null {
  if (typeof rec.timestamp === 'string' && !Number.isNaN(Date.parse(rec.timestamp))) {
    return rec.timestamp;
  }
  const ms = asFiniteNumber(msg.timestamp);
  if (ms !== null && ms >= 0) return new Date(ms).toISOString();
  return null;
}

// --- classification -----------------------------------------------------------

// A strictly positive safe integer is an EXACT provider-reported count.
// ZERO is UNKNOWN from these sources: pi-ai zero-fills unreported provider
// fields, so an observed 0 cannot be told apart from an unreported field
// (see header). Absent / malformed / negative / non-integer → UNKNOWN.
export function classifyCount(value: unknown): UsageMeasurement {
  const n = asFiniteNumber(value);
  if (n !== null && Number.isSafeInteger(n) && n >= 0) {
    if (n > 0) return { classification: 'EXACT', value: n };
    return { classification: 'UNKNOWN' }; // observed zero is indistinguishable from unreported
  }
  return usageMeasurementFromUnknown(value);
}

// Cost is rate-derived by Pi. APPROXIMATE with the pricing version, or UNKNOWN.
// A negative or non-finite cost is malformed → UNKNOWN, never clamped to zero.
export function classifyCost(value: unknown): UsageCost {
  const n = asFiniteNumber(value);
  if (n !== null && n >= 0) {
    return { classification: 'APPROXIMATE', value: n, rule: 'pi_rate_table', pricing_version: PRICING_VERSION };
  }
  return { classification: 'UNKNOWN' };
}

function identityFields(id: UsageIdentity): Pick<UsageRecordedPayload, 'provider' | 'model' | 'task_id' | 'run_id'> {
  for (const [k, v] of Object.entries(id)) {
    if (typeof v !== 'string' || v.length === 0 || v.length > 256 || /[\r\n]/.test(v)) {
      throw new UsageProducerError(`${k}: required bounded one-line string (<=256 chars, no newlines)`);
    }
  }
  return { provider: id.provider, model: id.model, task_id: id.task_id, run_id: id.run_id };
}

// One assistant message's usage → schema-valid UsageRecordedPayload.
export function usagePayloadFromSessionEntry(
  entry: PiSessionUsageEntry,
  identity: UsageIdentity,
): UsageRecordedPayload {
  return {
    ...identityFields(identity),
    input_tokens: classifyCount(entry.usage.input),
    output_tokens: classifyCount(entry.usage.output),
    cache_read_tokens: classifyCount(entry.usage.cacheRead),
    cache_write_tokens: classifyCount(entry.usage.cacheWrite),
    reasoning_tokens: classifyCount(entry.usage.reasoning),
    total_tokens: classifyCount(entry.usage.totalTokens),
    duration: { classification: 'UNKNOWN' }, // no measured duration exists in any source
    source: 'pi_session_jsonl',
    cost: classifyCost(
      (entry.usage.cost !== null && typeof entry.usage.cost === 'object' && !Array.isArray(entry.usage.cost))
        ? (entry.usage.cost as { total?: unknown }).total
        : undefined),
  };
}

// // The proven-absence payload: every measurement UNKNOWN, cost UNKNOWN. This is
// the ONLY sanctioned way to record "nothing could be observed" (US014-T44/A6
// launch wiring): never zeros (pi-ai zero-fills unreported provider fields, so
// 0 is not claimable from these sources), never an estimate, never a prorated
// share of account quota. `source` names the CHANNEL whose observability was
// evaluated — 'pi_session_jsonl' = the per-message session-file channel — not
// proof that a file was read; the caller must leave delivery.source_event_id
// null when no source entry was observed. A proven UNKNOWN with a fixed path is
// an acceptable outcome; a fabricated number is not.
export function unknownUsagePayload(
  identity: UsageIdentity,
  source: UsageSource = 'pi_session_jsonl',
): UsageRecordedPayload {
  return {
    ...identityFields(identity),
    input_tokens: { classification: 'UNKNOWN' },
    output_tokens: { classification: 'UNKNOWN' },
    cache_read_tokens: { classification: 'UNKNOWN' },
    cache_write_tokens: { classification: 'UNKNOWN' },
    reasoning_tokens: { classification: 'UNKNOWN' },
    total_tokens: { classification: 'UNKNOWN' },
    duration: { classification: 'UNKNOWN' }, // no measured duration exists in any source
    source,
    cost: { classification: 'UNKNOWN' },
  };
}

// --- source 1: session JSONL scan --------------------------------------------

// Stream a Pi session JSONL and collect assistant messages carrying usage.
// Handles a live, still-growing file: a trailing partial line is counted as
// malformed evidence, never fatal. Read-only; never modifies the session file.
export async function scanSessionFile(sessionPath: string): Promise<SessionScan> {
  if (!fs.existsSync(sessionPath)) {
    throw new UsageProducerError(`session file not found: ${sessionPath}`);
  }
  const scan: SessionScan = { entries: [], assistantMessages: 0, assistantWithoutUsage: 0, malformedLines: 0, lines: 0 };
  const rl = readLines({ input: fs.createReadStream(sessionPath, { encoding: 'utf8' }), crlfDelay: Infinity });
  let lineNo = 0;
  for await (const line of rl) {
    lineNo += 1;
    if (line.length === 0) continue;
    let rec: unknown;
    try { rec = JSON.parse(line); } catch { scan.malformedLines += 1; continue; }
    if (rec === null || typeof rec !== 'object' || Array.isArray(rec)) continue;
    const o = rec as Record<string, unknown>;
    if (o.type !== 'message' || o.message === null || typeof o.message !== 'object' || Array.isArray(o.message)) continue;
    const m = o.message as Record<string, unknown>;
    if (m.role !== 'assistant') continue;
    scan.assistantMessages += 1;
    const usage = m.usage;
    if (usage === null || typeof usage !== 'object' || Array.isArray(usage)) {
      scan.assistantWithoutUsage += 1; // provider/Pi persisted no usage: UNKNOWN, not zero
      continue;
    }
    const provider = typeof m.provider === 'string' && m.provider.length > 0 ? m.provider : '(unknown-provider)';
    const model = typeof m.model === 'string' && m.model.length > 0 ? m.model : '(unknown-model)';
    const entryId = typeof o.id === 'string' && o.id.length > 0 ? o.id : null;
    scan.entries.push({
      line: lineNo,
      entry_id: entryId,
      source_at: entryTimestamp(o as RawTimestamped, m as RawTimestamped),
      provider, model,
      usage: usage as PiUsage,
    });
  }
  scan.lines = lineNo;
  return scan;
}

// Emit one `usage_recorded` event per assistant usage entry, through the
// one-writer shard (redaction inside the shard writer, fsync per append).
// Re-running appends a new snapshot — recording is append-only, not deduped.
export async function produceUsageEvents(opts: ProduceOptions): Promise<ProduceResult> {
  const scan = await scanSessionFile(opts.sessionPath);
  const shard = await openSessionWriter(opts.sessionId);
  const events: StoredEvent[] = [];
  try {
    const cap = typeof opts.limit === 'number' && Number.isInteger(opts.limit) && opts.limit >= 0
      ? opts.limit
      : scan.entries.length;
    for (const entry of scan.entries.slice(0, cap)) {
      const payload = usagePayloadFromSessionEntry(entry, opts.identity);
      events.push(await shard.append({
        event_type: 'usage_recorded',
        agent_id: opts.agent_id,
        host_id: opts.host_id,
        correlation: opts.correlation ?? { run_id: opts.identity.run_id, task_id: opts.identity.task_id },
        payload: payload as unknown as Redactable,
        delivery: { ...DELIVERY, source_event_id: entry.entry_id },
        run_id: opts.identity.run_id,
        task_id: opts.identity.task_id,
        ...(entry.source_at !== null ? { source_at: entry.source_at } : {}),
      }));
    }
  } finally {
    await shard.close();
  }
  return { scan, events };
}



