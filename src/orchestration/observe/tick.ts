// src/orchestration/observe/tick.ts — one Observer tick: v0 scope is
// MAILBOX_UNACKED + poke ladder ONLY (PART 2 step 2 of the ADR).
//
// Mailbox source (measured fact, ADR §Mailbox source): the mailbox is
// event-sourced today (operator_message / message_ack via
// listOperatorMessages/readPendingMessages); the SQL operator_mailbox table
// has 0 rows and no code references. v0 reads through the existing
// event-sourced functions; the SQL-table authority is a later task.
import { listOperatorMessages } from '#src/communication/mailbox/operator-mailbox.ts';
import { readAllEvents } from '#src/gateway/reads/queries.ts';
import { resolveOrchestratorTarget } from './target-resolution.ts';
import { deriveLadderState, isPokeDue, shouldNotify } from './ladder.ts';
import { recordObservation, type ObservationRecordedPayload } from './observation-event.ts';
import { pokeText, sendPoke, type PokeChannelDeps } from './poke-channel.ts';
import { alreadyPokedForWindow, deriveOrchestratorIdle, terminalRunKinds, workingLeafCount, type IdleLeafCensusRecord } from './idle-redispatch.ts';
import { decideHerdrIdle, idlePokeText, IdleTracker } from './herdr-idle.ts';
import { processLeafReportWakes, type LeafReportWakeDeps } from './leaf-report-wake.ts';
import { processPaneTerminal, type PaneTerminalDeps } from './pane-terminal.ts';
import { processDeadLeaves } from './dead-leaf.ts';
import { processProviderLimited } from './provider-limited.ts';
import { processPowerGuard } from './power-guard.ts';
import { currentFollowedRunIds, resolveFollowedRuns } from './follow-resolution.ts';
import type { StoredEvent } from '#src/store/guard/types.ts';
import type { ObserverConfig, ObserverTickResult, IdleRedispatchDeps, TickDeps } from './types.ts';
export type { IdleRedispatchDeps, TickDeps } from './types.ts';

export type ObserverTickOutcome = ObserverTickResult & { paneTerminalNotified: number; deadLeafNotified?: number };

/** Runs one Observer tick. Caller (the CLI loop) holds leadership; this function assumes it already does. */
export async function runObserverTick(config: ObserverConfig, deps: TickDeps = {}): Promise<ObserverTickOutcome> {
  const nowMs = (deps.now ?? Date.now)();
  const nowDate = deps.now !== undefined ? () => new Date(deps.now!()) : undefined;
  const pinned = config.target.runId !== undefined;

  // Read the full Store snapshot once, up front: follow resolution, the
  // mailbox ladder and idle redispatch all
  // derive from this same snapshot.
  const events = await readAllEvents();
  const storedEvents = events as unknown as StoredEvent[];

  let followedRunIds: string[];
  if (pinned) {
    // PINNED MODE (debugging, --run-id): unchanged v0 behavior — no follow
    // resolution, no follow_run_changed bookkeeping.
    followedRunIds = [config.target.runId as string];
  } else {
    // FOLLOW MODE: follow every live admitted+assigned orchestrator. Durable
    // add/drop markers make set membership restart-safe.
    const candidates = resolveFollowedRuns(storedEvents);
    const next = new Set(candidates.map((c) => c.runId));
    const previous = currentFollowedRunIds(storedEvents);
    for (const runId of new Set([...previous, ...next])) {
      if (previous.has(runId) === next.has(runId)) continue;
      const candidate = candidates.find((c) => c.runId === runId);
      await recordObservation({
        finding: 'follow_run_changed', reason: 'FOLLOW_RUN', run_id: runId,
        message_ids: [runId], attempt: 0, channel: null,
        evidence_refs: candidate ? [candidate.admissionEventId, candidate.paneAssignedEventId] : [],
        detail: JSON.stringify({ from_run_id: previous.has(runId) ? runId : 'none', to_run_id: next.has(runId) ? runId : 'none' }),
      } satisfies ObservationRecordedPayload, nowDate);
    }
    followedRunIds = [...next];
  }
  const followedRunId = followedRunIds.length === 1 ? followedRunIds[0]! : null;

  const poked: { messageId: string; attempt: number; channel: import('./types.ts').ObserverPokeChannel }[] = [];
  const notified: { messageId: string; attempt: number }[] = [];
  let idleNudged = false;
  let unackedCount = 0;

  for (const runId of followedRunIds) {
    unackedCount += await runFollowedRunWork(runId, config, deps, events, nowMs, nowDate, poked, notified, (v) => { idleNudged ||= v; });
  }


  // T-leaf-report-orchestrator-wake: leaf_report wakes, under this same leader
  // lock and NOT scoped to followedRunId — a leaf report names its own run_id,
  // and the workspace binding gates whether it may wake anything at all.
  let leafReportsWoken = 0;
  let leafReportsWakeRefused = 0;
  if (deps.leafReportWakes) {
    const wakeResult = await processLeafReportWakes(storedEvents, deps.leafReportWakes, nowDate);
    leafReportsWoken = wakeResult.wokenCount;
    leafReportsWakeRefused = wakeResult.refusedCount;
  }


  // Observer pane_terminal backstop, same leader lock, same snapshot. Not
  // scoped to followedRunId: the owner is resolved per pane (lineage), with the
  // followed run only as fallback.
  let paneTerminalNotified = 0;
  if (deps.paneTerminal) {
    const r = await processPaneTerminal(storedEvents, { ...deps.paneTerminal, fallbackOwnerRunId: deps.paneTerminal.fallbackOwnerRunId ?? followedRunId }, nowDate);
    paneTerminalNotified = r.notifiedCount;
  }

  // nc-zen-02: dead leaf (non-terminal run, no report, pane missing/zombie/idle) wakes its owner.
  let deadLeafNotified: number | undefined;
  if (deps.deadLeaf) {
    const r = await processDeadLeaves(storedEvents, { ...deps.deadLeaf, fallbackOwnerRunId: deps.deadLeaf.fallbackOwnerRunId ?? followedRunId }, nowDate);
    deadLeafNotified = r.notifiedCount;
  }


  // T07: provider-limit stall pass (same leader lock, same snapshot). Writes the provider-guard
  // cooldown for any limited provider, then pokes the owner ONE line or auto-runs failover --scan.
  let providerLimited: { limitedLeaves: number; poked: number; autoRuns: number } | undefined;
  if (deps.providerLimited) {
    providerLimited = await processProviderLimited(storedEvents, { ...deps.providerLimited, fallbackOwnerRunId: deps.providerLimited.fallbackOwnerRunId ?? followedRunId }, nowDate);
  }

  // W42 power guard: self-throttled to one pmset sample per 60 s. Isolated: a failure never aborts the tick.
  let powerGuard: ObserverTickResult['powerGuard'];
  if (deps.powerGuard) {
    try { powerGuard = await processPowerGuard(deps.powerGuard, nowMs); } catch { powerGuard = undefined; }
  }

  return {
    paneTerminalNotified,
    ...(powerGuard === undefined ? {} : { powerGuard }),
    ...(deadLeafNotified === undefined ? {} : { deadLeafNotified }),
    ...(providerLimited === undefined ? {} : { providerLimitedLeaves: providerLimited.limitedLeaves, providerLimitedActions: providerLimited.poked + providerLimited.autoRuns }),
    tickAt: new Date(nowMs).toISOString(),
    leader: true,
    unackedCount,
    poked,
    notified,
    idleNudged,
    leafReportsWoken,
    leafReportsWakeRefused,
    followedRunId,
    followedRunIds,
  };
}

/** Mailbox ladder + idle redispatch + poke work, scoped to one resolved run id. Extracted so the caller can skip it entirely when follow mode currently has no followed run. */
async function runFollowedRunWork(
  runId: string,
  config: ObserverConfig,
  deps: TickDeps,
  events: unknown,
  nowMs: number,
  nowDate: (() => Date) | undefined,
  poked: { messageId: string; attempt: number; channel: import('./types.ts').ObserverPokeChannel }[],
  notified: { messageId: string; attempt: number }[],
  setIdleNudged: (v: boolean) => void,
): Promise<number> {
  const resolvedPaneId = config.target.paneId;
  const resolvedPiSession = config.target.piSessionId;
  let target = { ...config.target, runId };
  if (resolvedPaneId === undefined) {
    const resolved = await (deps.resolveTarget ?? resolveOrchestratorTarget)(runId);
    target = { ...target, ...(resolved.paneId !== null ? { paneId: resolved.paneId } : {}), ...(resolvedPiSession === undefined && resolved.piSessionId !== null ? { piSessionId: resolved.piSessionId } : {}) };
  }

  const targetedMessages = (await listOperatorMessages({}, runId)).filter((m) => m.target === 'orchestrator');
  const messages = targetedMessages.filter((m) => m.status === 'pending');
  const observationEvents = (events as unknown as { event_type: string; recorded_at: string; payload: unknown }[]).filter((e) => e.event_type === 'observation_recorded');
  const ladder = deriveLadderState(observationEvents, runId);

  // ORCHESTRATOR_SILENT: ported from the retired self-watchdog. No leaf is
  // working AND the orchestrator itself is quiet past idleAfterMs -> nudge
  // once per idle window. Dedup reads observation_recorded directly (no
  // separate heartbeat event type), so a restarted Observer re-derives the
  // same answer.
  if (deps.idleRedispatch?.herdr) {
    // PRIMARY signal: herdr agent_status of the orchestrator pane + every pane in its workspace.
    const herdr = deps.idleRedispatch.herdr;
    const silenceMs = config.thresholds.orchestratorSilenceMs;
    const tracker = herdr.tracker ?? (herdrTrackers.get(herdr) ?? herdrTrackers.set(herdr, new IdleTracker()).get(herdr)!);
    const secondary = deriveOrchestratorIdle({ events: events as unknown as StoredEvent[], workingLeafCount: 0, now: nowMs, idleAfterMs: silenceMs, runId, orchestratorAgentIds: deps.idleRedispatch.orchestratorAgentIds });
    if (target.paneId !== undefined) {
      // A failed herdr agent get is stronger than idleness: the orchestrator
      // process/pane is unavailable, so page the operator once from durable
      // Store evidence rather than repeatedly poking a dead target.
      const deadMarker = `dead-orchestrator:${runId}`;
      const alreadyPagedDead = observationEvents.some((event) => {
        const payload = event.payload as { reason?: string; finding?: string; message_ids?: string[] } | undefined;
        return payload?.reason === 'ORCHESTRATOR_SILENT' && payload.finding === 'notify_operator'
          && payload.message_ids?.includes(deadMarker) === true;
      });
      if (!alreadyPagedDead) {
        try {
          await herdr.getPane(target.paneId);
        } catch (error) {
          const detail = `orchestrator herdr agent get failed for ${target.paneId}: ${error instanceof Error ? error.message : String(error)}`;
          await recordObservation({
            finding: 'notify_operator', reason: 'ORCHESTRATOR_SILENT', run_id: runId,
            message_ids: [deadMarker], attempt: 0, channel: null, evidence_refs: [],
            detail: `${detail}`,
          } satisfies ObservationRecordedPayload, nowDate);
        }
      }
      const decision = await decideHerdrIdle({
        deps: { ...herdr, idleAfterMs: silenceMs }, tracker, runId, orchestratorPaneId: target.paneId, now: nowMs,
        lastStoreActivityAt: secondary.lastOrchestratorActivityAt,
        // Restart-safe ladder state below controls retries; the old single-poke
        // idle-window suppression would prevent the required escalation ladder.
        lastIdlePokeAt: null,
        runTerminal: isRunTerminal(events as unknown as StoredEvent[], runId),
      });
      if (decision.poke && decision.dispatchId !== null) {
        const ladderState = deriveLadderState(observationEvents, runId).get(decision.dispatchId);
        if (shouldNotify(ladderState, config.thresholds.pokesBeforeNotify)) {
          const detail = `ORCHESTRATOR_SILENT: ${config.thresholds.pokesBeforeNotify} unacknowledged pokes for run ${runId}`;
          await recordObservation({
            finding: 'notify_operator', reason: 'ORCHESTRATOR_SILENT', run_id: runId,
            message_ids: [decision.dispatchId], attempt: ladderState?.attempts ?? 0, channel: null,
            evidence_refs: [], detail: `${detail}`,
          } satisfies ObservationRecordedPayload, nowDate);
        } else if (ladderState?.notified !== true && isPokeDue(ladderState, nowMs, config.thresholds.intervalMs)) {
          const attempt = (ladderState?.attempts ?? 0) + 1;
          const outcome = await sendPoke(deps.poke ?? {}, { target, fakePokeSink: config.fakePokeSink }, idlePokeText(decision.idleMs, runId));
          await recordObservation({
            finding: 'poke', reason: 'ORCHESTRATOR_SILENT', run_id: runId,
            message_ids: [decision.dispatchId], attempt, channel: outcome.channel,
            evidence_refs: [], detail: outcome.sent ? null : (outcome.error ?? 'poke failed'),
          } satisfies ObservationRecordedPayload, nowDate);
          setIdleNudged(true);
        }
      }
    }
  } else if (deps.idleRedispatch) {
    const census = await deps.idleRedispatch.census();
    const idle = deriveOrchestratorIdle({
      events: events as unknown as StoredEvent[],
      workingLeafCount: workingLeafCount(census.filter((leaf) => leaf.owner_run_id === runId)),
      now: nowMs,
      idleAfterMs: deps.idleRedispatch.idleAfterMs,
      runId,
      orchestratorAgentIds: deps.idleRedispatch.orchestratorAgentIds,
    });
    if (idle.idle && idle.dispatchId !== null && !alreadyPokedForWindow(observationEvents, idle.dispatchId)) {
      const outcome = await sendPoke(deps.poke ?? {}, { target, fakePokeSink: config.fakePokeSink },
        `orchestrator idle: no working leaves and no orchestrator activity for ${deps.idleRedispatch.idleAfterMs}ms (run ${runId})`);
      await recordObservation({
        finding: 'poke', reason: 'ORCHESTRATOR_SILENT', run_id: runId,
        message_ids: [idle.dispatchId], attempt: 1, channel: outcome.channel,
        evidence_refs: [], detail: outcome.sent ? null : (outcome.error ?? 'poke failed'),
      } satisfies ObservationRecordedPayload, nowDate);
      setIdleNudged(true);
    }
  }

  // "First seen unacked" fires exactly once per message, ever — derived from
  // the Store (ladder.firstSeenObserved), never from this tick's own memory,
  // so a restarted Observer does not re-emit it (owner review 2026-09-25:
  // the prior per-tick bulk 'observation' write repeated a stuck message's
  // event forever, ~2,880/day at T=30s — append-only + hash-chained, so that
  // was a permanent record of nothing new happening).
  for (const message of messages) {
    if (ladder.get(message.message_id)?.firstSeenObserved === true) continue;
    await recordObservation({
      finding: 'observation', reason: 'MAILBOX_UNACKED', run_id: runId,
      message_ids: [message.message_id], attempt: 0, channel: null,
      evidence_refs: [message.event_id], detail: 'first seen unacked',
    } satisfies ObservationRecordedPayload, nowDate);
  }

  // Resolution: a message this Observer was tracking (has SOME prior
  // observation_recorded row) that is no longer pending — acked, by the
  // orchestrator or an operator — and has not already been marked resolved.
  // Fires exactly once per message (ladder.resolved persists via the fold).
  const pendingIds = new Set(messages.map((m) => m.message_id));
  const messagesById = new Map(targetedMessages.map((m) => [m.message_id, m] as const));
  for (const [messageId, state] of ladder) {
    if (pendingIds.has(messageId) || state.resolved) continue;
    const message = messagesById.get(messageId);
    if (message === undefined) continue; // no matching targeted message for this run — nothing to resolve
    await recordObservation({
      finding: 'resolved', reason: 'MAILBOX_UNACKED', run_id: runId,
      message_ids: [messageId], attempt: state.attempts, channel: null,
      evidence_refs: [message.event_id], detail: `resolved: status=${message.status} after ${state.attempts} poke(s)`,
    } satisfies ObservationRecordedPayload, nowDate);
  }

  for (const message of messages) {
    const state = ladder.get(message.message_id);
    if (shouldNotify(state, config.thresholds.pokesBeforeNotify)) {
      const detail = `${config.thresholds.pokesBeforeNotify} unacked pokes for message ${message.message_id} (run ${runId})`;
      await recordObservation({
        finding: 'notify_operator', reason: 'DELIVERY_DEAD_LETTER', run_id: runId,
        message_ids: [message.message_id], attempt: state?.attempts ?? 0, channel: null,
        evidence_refs: [message.event_id], detail: `${detail}`,
      } satisfies ObservationRecordedPayload, nowDate);
      notified.push({ messageId: message.message_id, attempt: state?.attempts ?? 0 });
      continue; // notified messages do not also poke this tick
    }
    // Once the escalation has been recorded for this message, the ladder is
    // done: no further pokes, ever, in v0 (ADR §Escalation ladder — "the
    // message's ladder then stops poking"). shouldNotify() alone only guards
    // re-firing the escalation; it does not by itself stop isPokeDue() below.
    if (state?.notified === true) continue;
    if (!isPokeDue(state, nowMs, config.thresholds.intervalMs)) continue;
    const attempt = (state?.attempts ?? 0) + 1;
    const outcome = await sendPoke(deps.poke ?? {}, { target, fakePokeSink: config.fakePokeSink }, pokeText(messages.length, runId));
    await recordObservation({
      finding: 'poke', reason: 'MAILBOX_UNACKED', run_id: runId,
      message_ids: [message.message_id], attempt, channel: outcome.channel,
      evidence_refs: [message.event_id], detail: outcome.sent ? null : (outcome.error ?? 'poke failed'),
    } satisfies ObservationRecordedPayload, nowDate);
    poked.push({ messageId: message.message_id, attempt, channel: outcome.channel });
  }

  return messages.length;
}

const herdrTrackers = new WeakMap<object, IdleTracker>();

function isRunTerminal(events: readonly StoredEvent[], runId: string): boolean {
  const kinds = terminalRunKinds();
  return events.some((e) => (e.run_id ?? e.correlation?.run_id) === runId && kinds.includes(e.event_type));
}
