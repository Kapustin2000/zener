// src/orchestration/observe/idle-redispatch.ts — orchestrator-idle detection,
// ported from the retired self-watchdog (src/orchestration/self-watchdog.ts +
// cli/commands/agents/watchdog.ts's leafActivity/terminalRunKinds). Reuses the
// reason code ORCHESTRATOR_SILENT (reserved in types.ts since v0) and the
// Observer's existing `observation_recorded` + poke-channel primitives instead
// of the watchdog's separate `self_watchdog_heartbeat` event type and mailbox
// CONTROL_REQUEST enqueue. Dedup is derived from `observation_recorded` rows
// already in the Store (same restart-safety invariant as the mailbox ladder in
// ladder.ts), not from a second event type.
import type { StoredEvent } from '#src/store/guard/types.ts';
import { RUN_TERMINAL_KINDS } from '#src/runtime/census/pane-census.ts';

export type { IdleLeafCensusRecord } from './types.ts';
import type { IdleLeafCensusRecord } from './types.ts';

export function terminalRunKinds(): readonly string[] {
  const kinds: unknown = RUN_TERMINAL_KINDS;
  if (!Array.isArray(kinds) || kinds.length === 0 || kinds.some((kind) => typeof kind !== 'string' || kind.length === 0)) {
    throw new Error('idle-redispatch terminal-run kind guard failed: RUN_TERMINAL_KINDS import is unusable');
  }
  return kinds;
}

/**
 * Ported verbatim (behaviour-preserving) from the deleted
 * `cli/commands/agents/watchdog.ts`'s `leafActivity`: cross-references a
 * leaf's events (by run/task id) against orchestrator-owned events to
 * determine whether the leaf's claim is terminal and when it last moved.
 */
export function leafActivity(events: readonly StoredEvent[], runId: string | null, taskId: string | null): { terminal: boolean; lastActivityAt?: number } {
  const terminalKinds = terminalRunKinds();
  const orchestratorRuns = new Set<string>();
  const orchestratorAgents = new Set<string>();
  for (const event of events) {
    const payload = event.payload !== null && typeof event.payload === 'object' ? event.payload as Record<string, unknown> : {};
    if ((event.event_type === 'agent_registered' || event.event_type === 'run_start') && payload.role === 'orchestrator') {
      const eventRun = event.run_id ?? event.correlation?.run_id;
      if (eventRun !== undefined && eventRun !== null) orchestratorRuns.add(eventRun);
      if (event.agent_id) orchestratorAgents.add(event.agent_id);
    }
  }
  const related = events.filter((event) => {
    if (event.event_type === 'observation_recorded') return false;
    const eventRun = event.run_id ?? event.correlation?.run_id ?? null;
    const eventTask = event.task_id ?? event.correlation?.task_id ?? null;
    const leafEvent = (runId !== null && eventRun === runId) || (taskId !== null && eventTask === taskId);
    const orchestratorEvent = (eventRun !== null && orchestratorRuns.has(eventRun)) || orchestratorAgents.has(event.agent_id);
    return leafEvent || orchestratorEvent;
  });
  const leafRelated = related.filter((event) => {
    const eventRun = event.run_id ?? event.correlation?.run_id ?? null;
    const eventTask = event.task_id ?? event.correlation?.task_id ?? null;
    return (runId !== null && eventRun === runId) || (taskId !== null && eventTask === taskId);
  });
  const terminal = leafRelated.some((event) => terminalKinds.includes(event.event_type));
  const times = related.map((event) => Date.parse(event.recorded_at)).filter((time) => Number.isFinite(time));
  return { terminal, ...(times.length === 0 ? {} : { lastActivityAt: Math.max(...times) }) };
}

/** Counts leaf panes with fresh (within idleAfterMs), non-terminal activity — the same "working" claim self-watchdog derived before deciding idleness. */
export function workingLeafCount(records: readonly IdleLeafCensusRecord[]): number {
  return records.filter((r) => r.working && !r.terminal && r.provider_limited !== true).length;
}

export interface IdleLeafFinding {
  readonly pane_id: string;
  readonly run_id: string | null;
  readonly task_id: string | null;
}

/**
 * Owner-verified 2026-09-29 (false ORCHESTRATOR_SILENT mid-wave): a working
 * leaf records Store events only at lifecycle boundaries (admission, complete,
 * leaf-report), so Store-event freshness alone misclassifies any leaf that
 * codes quietly for longer than idleAfterMs as idle. "Working" is therefore
 * non-terminal AND (store-fresh OR herdr answers `pane get` for the pane). A
 * pane listed by `herdr pane list` but refused by `pane get` is the observed
 * zombie shape (wB:pP after a herdr server restart) and must NOT count as
 * working — the freshness clause alone was what guarded against exactly that.
 */
export function idleLeafRecord(
  finding: IdleLeafFinding,
  activity: { terminal: boolean; lastActivityAt?: number },
  opts: { idleAfterMs: number; now: number; paneAnswers: boolean; providerLimited?: boolean },
): IdleLeafCensusRecord {
  const fresh = activity.lastActivityAt !== undefined && opts.now - activity.lastActivityAt < opts.idleAfterMs;
  return {
    pane_id: finding.pane_id,
    working: !activity.terminal && (fresh || opts.paneAnswers),
    terminal: activity.terminal,
    ...(opts.providerLimited === true ? { provider_limited: true } : {}),
    ...(activity.lastActivityAt === undefined ? {} : { last_activity_at: activity.lastActivityAt }),
  };
}

export interface OrchestratorIdleInput {
  readonly events: readonly StoredEvent[];
  readonly workingLeafCount: number;
  readonly now: number;
  readonly idleAfterMs: number;
  readonly runId: string;
  readonly orchestratorAgentIds?: readonly string[];
}

export interface OrchestratorIdleResult {
  readonly idle: boolean;
  readonly lastOrchestratorActivityAt: number | null;
  readonly dispatchId: string | null;
}

/**
 * Pure idle derivation, ported from self-watchdog.ts's `runSelfWatchdog` core
 * arithmetic: idle iff there is zero working leaf activity AND the
 * orchestrator's own last event is older than `idleAfterMs`. `dispatchId` is a
 * once-per-window dedupe key, same shape as the original
 * `self-watchdog:${runId}:${window}`.
 */
export function deriveOrchestratorIdle(input: OrchestratorIdleInput): OrchestratorIdleResult {
  const { events, workingLeafCount: working, now, idleAfterMs, runId, orchestratorAgentIds } = input;
  const orchestratorIds = new Set(orchestratorAgentIds ?? events
    .filter((event) => event.event_type === 'agent_registered' && event.payload && typeof event.payload === 'object' && (event.payload as Record<string, unknown>).role === 'orchestrator')
    .map((event) => event.agent_id));
  const activity = events
    .filter((event) => event.event_type !== 'observation_recorded' && (event.run_id ?? event.correlation?.run_id) === runId && (orchestratorIds.size === 0 || orchestratorIds.has(event.agent_id)))
    .map((event) => Date.parse(event.recorded_at))
    .filter((time) => Number.isFinite(time));
  const lastOrchestratorActivityAt = activity.length ? Math.max(...activity) : null;
  const activityAge = lastOrchestratorActivityAt === null ? Infinity : now - lastOrchestratorActivityAt;
  // A run that already reached a terminal kind cannot receive mail (the mailbox
  // refuses terminal_run), so nudging it only pokes a pane nobody is driving.
  const terminalKinds = terminalRunKinds();
  const runTerminal = events.some((event) => (event.run_id ?? event.correlation?.run_id) === runId && terminalKinds.includes(event.event_type));
  const idle = !runTerminal && working === 0 && activityAge >= idleAfterMs;
  const window = Math.floor(now / idleAfterMs);
  const dispatchId = idle ? `observer-idle:${runId}:${window}` : null;
  return { idle, lastOrchestratorActivityAt, dispatchId };
}

/**
 * Restart-safe dedupe: true once an `observation_recorded` row already exists
 * for this window's `dispatchId` (finding=poke, reason=ORCHESTRATOR_SILENT).
 * Mirrors self-watchdog's `duplicate` check, which read its own
 * `self_watchdog_heartbeat` events for the same `dispatch_id` — here there is
 * no second event type, only `observation_recorded`.
 */
export function alreadyPokedForWindow(observationEvents: readonly { payload: unknown }[], dispatchId: string): boolean {
  return observationEvents.some((e) => {
    const payload = e.payload as { reason?: string; finding?: string; message_ids?: string[] } | undefined;
    return payload?.reason === 'ORCHESTRATOR_SILENT' && payload?.finding === 'poke' && Array.isArray(payload.message_ids) && payload.message_ids.includes(dispatchId);
  });
}
