// src/orchestration/observe/dead-leaf.ts — nc-zen-02: "dead leaf without an event" watchdog.
//
// Incident (E11): the orchestrator sat idle ~5h while 2 leaves were dead. A dead
// leaf writes NO Store event (no leaf_report, no run_end), so Store-only
// detectors never saw it, and the idle poke only says "no working panes". This
// pass names the dead leaves and wakes the OWNING orchestrator, once per
// (leaf run, pane, pane state), restart-safe via an `observation_recorded`
// marker (reason PANE_DEAD_RUN_OPEN, finding observation) written only after a
// successful delivery — same pattern as pane-terminal.ts. It never closes,
// stops or reclaims a pane.
//
// A leaf is DEAD when ALL hold: its run is non-terminal in the Store, it filed no
// leaf_report, and herdr says its pane is `missing` (admitted, not listed),
// `zombie` (listed, `pane get` refused) or `idle`/`done` (agent exited / sitting
// at a prompt) — and nothing moved in the Store for >= deadAfterMs. A `working`,
// `blocked` or `unknown` pane is never flagged (unknown = herdr outage, not death).
import type { StoredEvent } from '#src/store/guard/types.ts';
import { resolveOrchestratorTarget } from './target-resolution.ts';
import { sendPoke, type PokeChannelDeps } from './poke-channel.ts';
import { recordObservation, type ObservationRecordedPayload } from './observation-event.ts';
import type { ObserverConfig, ObserverPokeChannel } from './types.ts';

export const DEFAULT_DEAD_LEAF_AFTER_MS = 10 * 60_000;

export type DeadLeafPaneState = 'missing' | 'zombie' | 'idle' | 'done' | 'blocked' | 'working' | 'dead' | 'unknown';
const DEAD_PANE_STATES: readonly DeadLeafPaneState[] = ['missing', 'zombie', 'dead', 'idle', 'done'];

export const DEFAULT_MAX_PROBES_PER_TICK = 20;
export const DEFAULT_PROBE_CONCURRENCY = 4;
export const DEFAULT_PROBE_TIMEOUT_MS = 5_000;

export interface DeadLeafRecord {
  paneId: string;
  runId: string;
  taskId: string | null;
  ownerRunId: string | null;
  paneState: DeadLeafPaneState;
  /** Latest Store activity (ms) for the leaf/orchestrator; null when none is known. */
  lastActivityAt: number | null;
  /** A run-terminal event exists for the leaf run. */
  terminal: boolean;
  /** A leaf_report event exists for the leaf run. */
  reported: boolean;
}

export interface DeadLeafNotice {
  key: string;
  paneId: string;
  runId: string;
  taskId: string;
  ownerRunId: string | null;
  state: string;
  silentMs: number | null;
  text: string;
}

export interface DeadLeafDeps {
  source: { readLeaves(): Promise<readonly DeadLeafRecord[]> };
  notify?: (notice: DeadLeafNotice & { ownerRunId: string }) => Promise<{ sent: boolean; channel: ObserverPokeChannel | null; error?: string }>;
  fallbackOwnerRunId?: string | null;
  /** Silence required before a leaf is called dead. Default 10 min. */
  deadAfterMs?: number;
  /** Max notices (pokes/marker writes) per tick. Default 5; excess leaves are deferred, >5 per owner batch into one. */
  maxNoticesPerTick?: number;
  /** Marker writer (test seam). Default recordObservation. */
  record?: (payload: ObservationRecordedPayload, now?: () => Date) => Promise<void>;
}

export const deadLeafKey = (runId: string, paneId: string, state: string): string => `dead_leaf:${runId}:${paneId}:${state}`;

export function isDeadLeafMarker(e: { event_type: string; payload: unknown }, key: string): boolean {
  if (e.event_type !== 'observation_recorded') return false;
  const p = e.payload as { finding?: string; reason?: string; message_ids?: unknown } | undefined;
  return p?.finding === 'observation' && p.reason === 'PANE_DEAD_RUN_OPEN' && Array.isArray(p.message_ids) && (p.message_ids as unknown[]).includes(key);
}

/** Pure decision: which leaves are dead and not yet announced. */
export function decideDeadLeaves(
  leaves: readonly DeadLeafRecord[],
  events: readonly { event_type: string; payload: unknown }[],
  now: number,
  deadAfterMs: number = DEFAULT_DEAD_LEAF_AFTER_MS,
): DeadLeafNotice[] {
  const seen = new Set<string>();
  const out: DeadLeafNotice[] = [];
  for (const leaf of leaves) {
    if (leaf.runId.length === 0 || leaf.terminal || leaf.reported) continue;
    if (!DEAD_PANE_STATES.includes(leaf.paneState)) continue;
    // Absent/refusing pane is conclusive even with no Store timestamp; an idle/done pane needs a known silence.
    const hardDead = leaf.paneState === 'missing' || leaf.paneState === 'zombie' || leaf.paneState === 'dead';
    if (leaf.lastActivityAt === null && !hardDead) continue;
    const silentMs = leaf.lastActivityAt === null ? null : now - leaf.lastActivityAt;
    if (silentMs !== null && silentMs < deadAfterMs) continue;
    const key = deadLeafKey(leaf.runId, leaf.paneId, leaf.paneState);
    if (seen.has(key) || events.some((e) => isDeadLeafMarker(e, key))) continue;
    seen.add(key);
    const task = leaf.taskId ?? 'unknown-task';
    out.push({
      key, paneId: leaf.paneId, runId: leaf.runId, taskId: task, ownerRunId: leaf.ownerRunId, state: leaf.paneState, silentMs,
      text: `dead-leaf: pane ${leaf.paneId} (run ${leaf.runId}, task ${task}) is ${leaf.paneState}, no leaf_report/run_end${silentMs === null ? '' : `, silent ${Math.floor(silentMs / 60_000)}m`}. Re-dispatch or fail the task; Observer does not close panes.`,
    });
  }
  return out;
}

export interface DeadLeafResult { notifiedCount: number; failedCount: number; unroutableCount: number; deferredCount: number }

/** Max outbound notices (pokes + Store marker writes) per tick. rv-t190b: missing leaves were unbounded. */
export const DEFAULT_MAX_NOTICES_PER_TICK = 5;

interface Delivery { notice: DeadLeafNotice & { ownerRunId: string }; notices: DeadLeafNotice[] }

/** Per owner: <= max notices go out individually; more collapse into ONE batch notice (one poke, one marker listing every key). */
function planDeliveries(notices: readonly DeadLeafNotice[], fallback: string | null, max: number, result: DeadLeafResult): Delivery[] {
  const byOwner = new Map<string, DeadLeafNotice[]>();
  for (const n of notices) {
    const owner = n.ownerRunId ?? fallback;
    if (owner === null) { result.unroutableCount++; continue; }
    byOwner.set(owner, [...(byOwner.get(owner) ?? []), n]);
  }
  const out: Delivery[] = [];
  for (const [ownerRunId, group] of byOwner) {
    if (group.length <= max) { for (const n of group) out.push({ notice: { ...n, ownerRunId }, notices: [n] }); continue; }
    const listed = group.slice(0, 20).map((n) => `${n.paneId}(${n.runId}:${n.state})`).join(', ');
    out.push({
      notices: group,
      notice: {
        key: `dead_leaf_batch:${ownerRunId}:${group.map((n) => n.key).join('|')}`, paneId: group[0]!.paneId, runId: group[0]!.runId, taskId: group[0]!.taskId,
        ownerRunId, state: 'batch', silentMs: null,
        text: `dead-leaf: ${group.length} leaves are dead with no leaf_report/run_end: ${listed}${group.length > 20 ? `, +${group.length - 20} more` : ''}. Re-dispatch or fail the tasks; Observer does not close panes.`,
      },
    });
  }
  return out;
}

export async function processDeadLeaves(events: readonly StoredEvent[], deps: DeadLeafDeps, now: () => Date = () => new Date()): Promise<DeadLeafResult> {
  const result: DeadLeafResult = { notifiedCount: 0, failedCount: 0, unroutableCount: 0, deferredCount: 0 };
  if (deps.notify === undefined) throw new Error('processDeadLeaves: notify is required (loop.ts supplies the default)');
  const max = Math.max(1, deps.maxNoticesPerTick ?? DEFAULT_MAX_NOTICES_PER_TICK);
  const record = deps.record ?? recordObservation;
  let leaves: readonly DeadLeafRecord[];
  try { leaves = await deps.source.readLeaves(); } catch { result.failedCount++; return result; } // outage never wedges the tick
  const deliveries = planDeliveries(decideDeadLeaves(leaves, events, now().getTime(), deps.deadAfterMs), deps.fallbackOwnerRunId ?? null, max, result);
  for (const [idx, d] of deliveries.entries()) {
    if (idx >= max) { result.deferredCount += d.notices.length; continue; } // unmarked: picked up on a later tick
    try {
      const outcome = await deps.notify(d.notice);
      if (!outcome.sent) { result.failedCount += d.notices.length; continue; } // no marker: retried next tick
      await record({
        finding: 'observation', reason: 'PANE_DEAD_RUN_OPEN', run_id: d.notice.ownerRunId,
        message_ids: d.notices.map((n) => n.key), attempt: 0, channel: outcome.channel,
        evidence_refs: d.notices.slice(0, 20).map((n) => n.paneId),
        detail: d.notices.length === 1
          ? `dead_leaf: task=${d.notice.taskId} pane_state=${d.notice.state} pane=${d.notice.paneId} leaf_run=${d.notice.runId}`
          : `dead_leaf_batch: count=${d.notices.length}`,
      } satisfies ObservationRecordedPayload, now);
      result.notifiedCount += d.notices.length;
    } catch { result.failedCount += d.notices.length; }
  }
  return result;
}

/** Real delivery: the existing poke channel addressed to the owning orchestrator run. */
export function createDeadLeafNotify(config: ObserverConfig, poke: PokeChannelDeps = {}): NonNullable<DeadLeafDeps['notify']> {
  return async (notice) => {
    const resolved = await resolveOrchestratorTarget(notice.ownerRunId);
    const target = { ...config.target, runId: notice.ownerRunId, ...(resolved.paneId !== null ? { paneId: resolved.paneId } : {}) };
    const outcome = await sendPoke(poke, { target, fakePokeSink: config.fakePokeSink }, notice.text);
    return { sent: outcome.sent, channel: outcome.channel, error: outcome.error };
  };
}

// --- Real source composition (census x herdr pane get x Store), IO injected ---

export interface DeadLeafSourceIo {
  /** Census findings for admitted panes: live ones (agent_status from list) and missing ones. */
  admittedLeaves: () => Promise<readonly { pane_id: string; run_id: string | null; task_id: string | null; live: boolean; agentStatus: string | null }[]>;
  /** Fresh `pane get`; rejects when herdr refuses (zombie). */
  paneGet: (paneId: string) => Promise<{ agentStatus: string | null }>;
  activity: (runId: string, taskId: string | null) => { terminal: boolean; lastActivityAt?: number };
  reported: (runId: string) => boolean;
  /** Orchestrator runs are not leaves (an idle orchestrator is the idle detector's business). */
  isOrchestrator: (runId: string) => boolean;
  ownerRunOf: (runId: string) => Promise<string | null> | string | null;
}

export function paneStateFromStatus(raw: string | null): DeadLeafPaneState {
  if (raw === 'exited' || raw === 'closed' || raw === 'missing') return 'dead';
  return raw === 'working' || raw === 'idle' || raw === 'done' || raw === 'blocked' ? raw : 'unknown';
}

export function hasLeafReport(events: readonly { event_type: string; run_id?: string | null; correlation?: { run_id?: string | null } | null; payload: unknown }[], runId: string): boolean {
  return events.some((e) => e.event_type === 'leaf_report' && ((e.run_id ?? e.correlation?.run_id ?? null) === runId || (e.payload as { run_id?: unknown } | null)?.run_id === runId));
}

export function orchestratorRunIds(events: readonly { event_type: string; run_id?: string | null; correlation?: { run_id?: string | null } | null; payload: unknown }[]): Set<string> {
  const out = new Set<string>();
  for (const e of events) {
    if (e.event_type !== 'agent_registered' && e.event_type !== 'run_start') continue;
    if ((e.payload as { role?: unknown } | null)?.role !== 'orchestrator') continue;
    const r = e.run_id ?? e.correlation?.run_id ?? null;
    if (r !== null) out.add(r);
  }
  return out;
}

export interface DeadLeafSourceLimits {
  /** Max `pane get` probes per tick; leaves beyond the cap are `unknown` (never flagged) this tick. Default 20. */
  maxProbesPerTick?: number;
  /** Max concurrent probes. Default 4. */
  probeConcurrency?: number;
  /** Per-probe timeout in ms; a timeout is `unknown` (outage), not `zombie`. Default 5000. */
  probeTimeoutMs?: number;
}

const PROBE_TIMEOUT = Symbol('probe-timeout');

async function probeWithTimeout(io: DeadLeafSourceIo, paneId: string, timeoutMs: number): Promise<DeadLeafPaneState> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof PROBE_TIMEOUT>((resolve) => { timer = setTimeout(() => resolve(PROBE_TIMEOUT), timeoutMs); });
  try {
    const r = await Promise.race([io.paneGet(paneId).then((v) => ({ v }), () => ({ refused: true as const })), timeout]);
    if (r === PROBE_TIMEOUT) return 'unknown';
    return 'refused' in r ? 'zombie' : paneStateFromStatus(r.v.agentStatus);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

export function createDeadLeafSource(io: DeadLeafSourceIo, limits: DeadLeafSourceLimits = {}): DeadLeafDeps['source'] {
  const maxProbes = limits.maxProbesPerTick ?? DEFAULT_MAX_PROBES_PER_TICK;
  const concurrency = Math.max(1, limits.probeConcurrency ?? DEFAULT_PROBE_CONCURRENCY);
  const timeoutMs = limits.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  // Round-robin cursor over admitted pane ids: with more live leaves than the probe cap, the
  // tail is probed on later ticks instead of starving (nc-zen-02b residual risk).
  let cursor = 0;
  return {
    async readLeaves() {
      const found = (await io.admittedLeaves()).filter((f) => f.run_id !== null && !io.isOrchestrator(f.run_id));
      const states = new Map<number, DeadLeafPaneState>();
      const toProbe: number[] = [];
      const liveIdx = found.flatMap((f, i) => (f.live ? [i] : []));
      found.forEach((f, i) => { if (!f.live) states.set(i, 'missing'); });
      const start = liveIdx.length === 0 ? 0 : cursor % liveIdx.length;
      liveIdx.forEach((_, k) => {
        const i = liveIdx[(start + k) % liveIdx.length]!;
        if (toProbe.length < maxProbes) toProbe.push(i); else states.set(i, 'unknown');
      });
      if (liveIdx.length > maxProbes) cursor = start + maxProbes;
      let next = 0;
      const worker = async (): Promise<void> => {
        while (next < toProbe.length) {
          const i = toProbe[next++]!;
          states.set(i, await probeWithTimeout(io, found[i]!.pane_id, timeoutMs));
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, toProbe.length) }, worker));
      const out: DeadLeafRecord[] = [];
      for (const [i, f] of found.entries()) {
        const runId = f.run_id as string;
        const a = io.activity(runId, f.task_id);
        out.push({
          paneId: f.pane_id, runId, taskId: f.task_id, ownerRunId: await io.ownerRunOf(runId),
          paneState: states.get(i) ?? 'unknown', lastActivityAt: a.lastActivityAt ?? null, terminal: a.terminal, reported: io.reported(runId),
        });
      }
      return out;
    },
  };
}
