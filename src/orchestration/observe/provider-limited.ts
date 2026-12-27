// src/orchestration/observe/provider-limited.ts — T07: provider-limit detection over IN-FLIGHT
// leaves + the Observer's `provider_limited` pass.
//
// Owner rule: never silently lose leaves on a provider limit. A leaf whose provider hit a usage /
// rate limit stalls INSIDE its pane (the Store still says admitted/running). This module:
//   * inspectInFlightLeaves — shared by `lifecycle failover --scan` and the Observer: per in-flight
//     leaf, tail the pane + the leaf's lifecycle reports and classify limit text / idle-without-report.
//     A leaf whose limit evidence is present has census status `provider_limited` (leafStatusOf).
//   * processProviderLimited — the Observer tick pass: writes the provider-guard cooldown for each
//     limited provider (short TTL unless a trusted usage probe confirms exhaustion), then
//     either pokes the owning orchestrator ONE line `N leaves stalled on <provider> limit — run
//     lifecycle failover --scan` (mode 'poke', default) or runs the failover scan itself (mode 'auto').
//     Dedupe is Store-derived: one observation_recorded marker (reason PROVIDER_LIMITED) per
//     (owner, provider, set of stalled runs), written only after a successful delivery.
import type { StoredEvent } from '#src/store/guard/types.ts';
import { effectiveTaskState, latestTaskViewsByRun } from '#src/gateway/reads/queries.ts';
import {
  cooldownUntil, detectProviderLimit, isCoolingDown, noteProviderLimit, providerCooldownTtlSeconds, providerUsageLimitStatus,
  type CooldownDeps, type ProviderLimitDetection,
} from '#src/orchestration/dispatch/routing/provider-limit.ts';
import { recordObservation, type ObservationRecordedPayload } from './observation-event.ts';
import type { ObserverPokeChannel } from './types.ts';

export const IN_FLIGHT_STATES: readonly string[] = ['admitted', 'started', 'running'];
export const DEFAULT_IDLE_NO_REPORT_MINUTES = 10;
const IDLE_PANE_STATUSES: readonly string[] = ['idle', 'exited'];
const REPORT_EVENT_TYPES: readonly string[] = ['leaf_report', 'leaf_lifecycle_report'];

export interface LeafInspectIo {
  /** Tail of the leaf pane (`herdr pane read`). A throw means "unreadable", never "limited". */
  readPane(paneId: string): Promise<string>;
  /** runtime status of the pane ('idle' | 'running' | 'exited' | 'unknown'), null when unknown. */
  paneStatus?(paneId: string): Promise<string | null>;
}

export interface LeafStall {
  taskId: string;
  runId: string;
  paneId: string | null;
  provider: string;
  model: string;
  thinking: string;
  ownerRunId: string | null;
  state: string;
  /** limit evidence from the pane tail or a leaf lifecycle report; null when none. */
  detection: ProviderLimitDetection | null;
  detectionSource: 'pane' | 'report' | null;
  /** pane idle/exited, no leaf report for the run, and no Store event for > idleMs. */
  idleNoReport: boolean;
  lastEventAtMs: number | null;
}

/** Census leaf status for a stall: provider_limited when limit evidence exists. */
export function leafStatusOf(stall: Pick<LeafStall, 'detection' | 'idleNoReport'>): 'provider_limited' | 'idle_no_report' | 'working' {
  if (stall.detection !== null) return 'provider_limited';
  return stall.idleNoReport ? 'idle_no_report' : 'working';
}

function stringValues(v: unknown, out: string[], depth = 0): void {
  if (depth > 4) return;
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) stringValues(x, out, depth + 1);
  else if (v !== null && typeof v === 'object') for (const x of Object.values(v as Record<string, unknown>)) stringValues(x, out, depth + 1);
}

const runOf = (e: StoredEvent): string | undefined => e.run_id ?? e.correlation?.run_id ?? undefined;

/** Detection over the leaf lifecycle reports recorded for `runId` (spec: "in leaf lifecycle reports"). */
export function detectLimitInReports(events: readonly StoredEvent[], runId: string): ProviderLimitDetection | null {
  let found: ProviderLimitDetection | null = null;
  for (const e of events) {
    if (!REPORT_EVENT_TYPES.includes(e.event_type)) continue;
    const p = e.payload as Record<string, unknown> | null;
    if (runOf(e) !== runId && p?.['run_id'] !== runId) continue;
    const strings: string[] = [];
    stringValues(p, strings);
    const hit = detectProviderLimit(strings.join('\n'));
    if (hit !== null) found = hit; // latest report wins
  }
  return found;
}

export interface InspectOptions { nowMs: number; idleMs?: number; parentRun?: string; maxPanes?: number }

/** Inspect every in-flight, non-orchestrator leaf run. Pane read failures degrade to "no pane evidence". */
export async function inspectInFlightLeaves(events: readonly StoredEvent[], io: LeafInspectIo, opts: InspectOptions): Promise<LeafStall[]> {
  const idleMs = opts.idleMs ?? DEFAULT_IDLE_NO_REPORT_MINUTES * 60_000;
  const owners = new Map<string, string>();
  const lastEvent = new Map<string, number>();
  const reported = new Set<string>();
  for (const e of events) {
    if (e.event_type === 'lineage_link') {
      const p = e.payload as Record<string, unknown>;
      if (typeof p['child_run_id'] === 'string' && typeof p['parent_run_id'] === 'string') owners.set(p['child_run_id'], p['parent_run_id']);
    }
    const r = runOf(e);
    if (r !== undefined) {
      const t = Date.parse(e.recorded_at);
      if (Number.isFinite(t)) lastEvent.set(r, Math.max(lastEvent.get(r) ?? 0, t));
      if (REPORT_EVENT_TYPES.includes(e.event_type)) reported.add(r);
    }
  }
  const out: LeafStall[] = [];
  const views = latestTaskViewsByRun(events).filter((v) =>
    IN_FLIGHT_STATES.includes(effectiveTaskState(v)) && !/^ORCH-/i.test(v.record.run_id));
  for (const v of views) {
    const runId = v.record.run_id;
    const ownerRunId = owners.get(runId) ?? null;
    if (opts.parentRun !== undefined && ownerRunId !== opts.parentRun) continue;
    if (opts.maxPanes !== undefined && out.length >= opts.maxPanes) break;
    const paneId = v.record.pane_id !== null && v.record.pane_id.length > 0 ? v.record.pane_id : null;
    let detection: ProviderLimitDetection | null = null;
    let detectionSource: LeafStall['detectionSource'] = null;
    let status: string | null = null;
    if (paneId !== null) {
      try { detection = detectProviderLimit(await io.readPane(paneId)); } catch { detection = null; }
      if (detection !== null) detectionSource = 'pane';
      try { status = io.paneStatus === undefined ? null : await io.paneStatus(paneId); } catch { status = null; }
    }
    if (detection === null) {
      detection = detectLimitInReports(events, runId);
      if (detection !== null) detectionSource = 'report';
    }
    const last = lastEvent.get(runId) ?? null;
    const idleNoReport = paneId !== null && status !== null && IDLE_PANE_STATUSES.includes(status)
      && !reported.has(runId) && last !== null && opts.nowMs - last > idleMs;
    out.push({
      taskId: v.task_id, runId, paneId, provider: v.record.provider, model: v.record.model, thinking: v.record.thinking,
      ownerRunId, state: effectiveTaskState(v), detection, detectionSource, idleNoReport, lastEventAtMs: last,
    });
  }
  return out;
}

/** Writes the cooldown for a detected limit (only if the provider is not already cooling). */
export function noteDetectedLimit(stall: Pick<LeafStall, 'provider' | 'detection' | 'taskId' | 'runId'>, deps: CooldownDeps = {}): ReturnType<typeof noteProviderLimit> {
  if (stall.detection === null || isCoolingDown(stall.provider, deps)) return null;
  return noteProviderLimit(stall.provider, providerCooldownTtlSeconds(stall.provider, stall.detection, deps), `limit ${stall.detection.kind} task=${stall.taskId} run=${stall.runId}`, deps);
}

// --- Observer pass --------------------------------------------------------------------------

export type ProviderFailoverMode = 'off' | 'poke' | 'auto';

export interface ProviderLimitedDeps {
  mode: ProviderFailoverMode;
  /** Stalled leaves visible in this tick's snapshot (real wiring: inspectInFlightLeaves). */
  source: (events: readonly StoredEvent[]) => Promise<readonly LeafStall[]>;
  /** One-line delivery to the owning orchestrator run. */
  notify: (ownerRunId: string, text: string) => Promise<{ sent: boolean; channel: ObserverPokeChannel | null; error?: string }>;
  /** mode 'auto': run `lifecycle failover --scan --parent-run <owner>`. */
  autoFailover?: (ownerRunId: string) => Promise<{ ok: boolean; detail: string }>;
  fallbackOwnerRunId?: string | null;
  cooldown?: CooldownDeps;
  /** Marker writer; defaults to recordObservation (Store). Test seam. */
  record?: (payload: ObservationRecordedPayload, now?: () => Date) => Promise<void>;
}

export interface ProviderLimitedResult { limitedLeaves: number; poked: number; autoRuns: number; failedCount: number; unroutableCount: number }

export const providerLimitedKey = (owner: string, provider: string, runIds: readonly string[]): string =>
  `provider_limited:${owner}:${provider}:${[...runIds].sort().join('+')}`;

export const providerLimitedText = (n: number, provider: string): string =>
  `${n} ${n === 1 ? 'leaf' : 'leaves'} stalled on ${provider} limit — run lifecycle failover --scan`;

const resetWakeKey = (owner: string, provider: string, resetAt: number): string =>
  `provider_reset_wake:${owner}:${provider}:${resetAt}`;

const scheduledResetSource = (provider: string, detection: ProviderLimitDetection, requestedAt: number, guardUntil: number, cooldown?: CooldownDeps): string => {
  if (guardUntil > requestedAt) return 'provider_guard_existing';
  if (detection.kind !== 'http_429' && detection.kind !== 'rate_limit'
    && providerUsageLimitStatus(provider, cooldown)?.limitReached === true) return 'usage_probe';
  return 'fallback_short';
};

function scheduledReset(event: StoredEvent): { key: string; owner: string; provider: string; resetAt: number } | null {
  if (event.event_type !== 'observation_recorded') return null;
  const p = event.payload as { reason?: string; run_id?: string; message_ids?: unknown; detail?: string };
  if (p.reason !== 'PROVIDER_LIMITED' || typeof p.run_id !== 'string' || !Array.isArray(p.message_ids)) return null;
  const key = p.message_ids.find((x): x is string => typeof x === 'string' && x.startsWith('provider_reset_wake:'));
  const match = typeof p.detail === 'string' ? /scheduled reset_at=(\d+) provider=([^ ]+)/.exec(p.detail) : null;
  return key && match ? { key, owner: p.run_id, provider: match[2]!, resetAt: Number(match[1]) } : null;
}

export async function processProviderLimited(
  events: readonly StoredEvent[], deps: ProviderLimitedDeps, now?: () => Date,
): Promise<ProviderLimitedResult> {
  const result: ProviderLimitedResult = { limitedLeaves: 0, poked: 0, autoRuns: 0, failedCount: 0, unroutableCount: 0 };
  if (deps.mode === 'off') return result;
  let stalls: readonly LeafStall[];
  try { stalls = await deps.source(events); } catch { result.failedCount++; return result; }
  const limited = stalls.filter((s) => s.detection !== null);
  result.limitedLeaves = limited.length;
  for (const s of limited) noteDetectedLimit(s, deps.cooldown);
  const groups = new Map<string, { owner: string; provider: string; runIds: string[] }>();
  for (const s of limited) {
    const owner = s.ownerRunId ?? deps.fallbackOwnerRunId ?? null;
    if (owner === null) { result.unroutableCount++; continue; }
    const g = groups.get(`${owner}\u0000${s.provider}`) ?? { owner, provider: s.provider, runIds: [] };
    g.runIds.push(s.runId);
    groups.set(`${owner}\u0000${s.provider}`, g);
  }
  for (const g of groups.values()) {
    const key = providerLimitedKey(g.owner, g.provider, g.runIds);
    const seen = events.some((e) => e.event_type === 'observation_recorded'
      && (e.payload as { reason?: string; message_ids?: unknown }).reason === 'PROVIDER_LIMITED'
      && Array.isArray((e.payload as { message_ids?: unknown }).message_ids)
      && ((e.payload as { message_ids: unknown[] }).message_ids).includes(key));
    if (seen) continue;
    try {
      let channel: ObserverPokeChannel | null = null;
      let detail = `provider_limited: provider=${g.provider} leaves=${g.runIds.length} mode=${deps.mode}`;
      if (deps.mode === 'auto' && deps.autoFailover !== undefined) {
        const r = await deps.autoFailover(g.owner);
        if (!r.ok) { result.failedCount++; continue; }
        result.autoRuns++;
        detail += ` auto_failover=${r.detail.slice(0, 200)}`;
      } else {
        const o = await deps.notify(g.owner, providerLimitedText(g.runIds.length, g.provider));
        if (!o.sent) { result.failedCount++; continue; }
        channel = o.channel;
        result.poked++;
      }
      await (deps.record ?? recordObservation)({
        finding: 'observation', reason: 'PROVIDER_LIMITED', run_id: g.owner,
        message_ids: [key], attempt: 0, channel, evidence_refs: g.runIds, detail,
      } satisfies ObservationRecordedPayload, now);
    } catch { result.failedCount++; }
  }

  // Reset wakes are Store-derived durable schedules, not process timers: a
  // restart resumes them from observation_recorded. Fire one minute after the
  // provider reset; if the provider is still limited, re-arm from its latest
  // reset evidence instead of waking into the same limit.
  const nowSec = Math.floor((now?.().getTime() ?? Date.now()) / 1000);
  const schedules = events.map(scheduledReset).filter((x): x is NonNullable<typeof x> => x !== null);
  const limitedByKey = new Map<string, LeafStall[]>();
  for (const s of limited) {
    const owner = s.ownerRunId ?? deps.fallbackOwnerRunId;
    if (owner === undefined || owner === null) continue;
    const k = `${owner}\u0000${s.provider}`;
    limitedByKey.set(k, [...(limitedByKey.get(k) ?? []), s]);
  }
  for (const schedule of schedules) {
    if (nowSec < schedule.resetAt + 60) continue;
    const alreadyFired = events.some((e) => e.event_type === 'observation_recorded'
      && (e.payload as { reason?: string; finding?: string; message_ids?: unknown }).reason === 'PROVIDER_LIMITED'
      && ['poke', 'resolved'].includes((e.payload as { finding?: string }).finding ?? '')
      && Array.isArray((e.payload as { message_ids?: unknown }).message_ids)
      && ((e.payload as { message_ids: unknown[] }).message_ids).includes(schedule.key));
    if (alreadyFired) continue;
    const current = limitedByKey.get(`${schedule.owner}\u0000${schedule.provider}`) ?? [];
    if (current.length > 0) {
      const detection = current[0]!.detection!;
      const guardUntil = cooldownUntil(schedule.provider, deps.cooldown);
      const requestedAt = nowSec + providerCooldownTtlSeconds(schedule.provider, detection, deps.cooldown);
      const until = Math.max(guardUntil, requestedAt);
      const resetSource = scheduledResetSource(schedule.provider, detection, requestedAt, guardUntil, deps.cooldown);
      const key = resetWakeKey(schedule.owner, schedule.provider, until);
      try {
        const record = deps.record ?? recordObservation;
        await record({ finding: 'observation', reason: 'PROVIDER_LIMITED', run_id: schedule.owner,
          message_ids: [key], attempt: 0, channel: null, evidence_refs: current.map((s) => s.runId),
          detail: `scheduled reset_at=${until} provider=${schedule.provider} reset_source=${resetSource}`,
        } satisfies ObservationRecordedPayload, now);
        await record({ finding: 'resolved', reason: 'PROVIDER_LIMITED', run_id: schedule.owner,
          message_ids: [schedule.key], attempt: 0, channel: null, evidence_refs: [], detail: 'scheduled wake re-armed while provider remains limited',
        } satisfies ObservationRecordedPayload, now);
      } catch { result.failedCount++; }
      continue;
    }
    try {
      const wake = await deps.notify(schedule.owner, 'limit reset, continue, take full cap');
      if (!wake.sent) { result.failedCount++; continue; }
      await (deps.record ?? recordObservation)({ finding: 'poke', reason: 'PROVIDER_LIMITED', run_id: schedule.owner,
        message_ids: [schedule.key], attempt: 1, channel: wake.channel, evidence_refs: [], detail: 'scheduled provider reset wake delivered',
      } satisfies ObservationRecordedPayload, now);
      result.poked++;
    } catch { result.failedCount++; }
  }
  for (const [groupKey, members] of limitedByKey) {
    const [owner, provider] = groupKey.split('\u0000') as [string, string];
    const active = schedules.some((s) => s.owner === owner && s.provider === provider && nowSec < s.resetAt + 60);
    if (active) continue;
    const detection = members[0]!.detection!;
    const guardUntil = cooldownUntil(provider, deps.cooldown);
    const requestedAt = nowSec + providerCooldownTtlSeconds(provider, detection, deps.cooldown);
    const resetAt = Math.max(guardUntil, requestedAt);
    const resetSource = scheduledResetSource(provider, detection, requestedAt, guardUntil, deps.cooldown);
    const key = resetWakeKey(owner, provider, resetAt);
    if (schedules.some((s) => s.key === key)) continue;
    try {
      await (deps.record ?? recordObservation)({ finding: 'observation', reason: 'PROVIDER_LIMITED', run_id: owner,
        message_ids: [key], attempt: 0, channel: null, evidence_refs: members.map((s) => s.runId),
        detail: `scheduled reset_at=${resetAt} provider=${provider} reset_source=${resetSource}`,
      } satisfies ObservationRecordedPayload, now);
    } catch { result.failedCount++; }
  }
  return result;
}
