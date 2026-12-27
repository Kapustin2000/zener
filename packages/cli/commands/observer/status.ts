// cli/commands/observer/status.ts — read-only: leader state (a momentary,
// non-blocking try-and-release of the same advisory lock the loop uses; it
// never holds the lock), last tick / last observations. All of this is
// re-derived from the Store — status carries no state of its own.
import type { Command } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import { tryAcquireObserverLeadership } from '../../../../src/orchestration/observe/leader-lock.ts';
import { readAllEvents } from '../../../../src/gateway/reads/queries.ts';
import type { ObservationRecordedPayload } from '../../../../src/orchestration/observe/observation-event.ts';
import { inheritedEnv } from '../../../../src/config/env.ts';

export const VALUES = ['run-id'] as const;
export const BOOLEANS = ['json'] as const;

export const observerStatus: Command = async (ctx) => {
  const parsed = parseFlags(ctx.argv, { value: VALUES, boolean: BOOLEANS });
  if ('error' in parsed) { ctx.stderr(`harness observer status: ${parsed.error}`); return { exitCode: 2 }; }
  const flags = parsed.parsed.flags;
  const runId = typeof flags.get('run-id') === 'string' ? flags.get('run-id') as string : undefined;

  const handle = await tryAcquireObserverLeadership(inheritedEnv());
  const leaderAvailable = handle.leader; // true here means NO instance currently holds it
  await handle.release();

  const events = await readAllEvents();
  const observations = (events as unknown as { event_type: string; recorded_at: string; payload: unknown }[])
    .filter((e) => e.event_type === 'observation_recorded')
    .map((e) => ({ recorded_at: e.recorded_at, payload: e.payload as ObservationRecordedPayload }))
    .filter((e) => runId === undefined || e.payload.run_id === runId)
    .sort((a, b) => a.recorded_at.localeCompare(b.recorded_at));
  const lastTick = observations.at(-1)?.recorded_at ?? null;
  const recent = observations.slice(-10);

  const result = {
    // "an instance is currently running" is the INVERSE of "the lock is available":
    // if this call could acquire it, nothing was holding it a moment ago.
    instanceRunning: !leaderAvailable,
    lastObservationAt: lastTick,
    recentObservations: recent.map((o) => ({ at: o.recorded_at, finding: o.payload.finding, reason: o.payload.reason, message_ids: o.payload.message_ids, attempt: o.payload.attempt, channel: o.payload.channel })),
  };
  if (flags.has('json')) { ctx.stdout(JSON.stringify(result)); return { exitCode: 0 }; }
  ctx.stdout(`observer instance_running=${result.instanceRunning} last_observation_at=${result.lastObservationAt ?? '(none)'}`);
  for (const o of result.recentObservations) ctx.stdout(`  ${o.at} ${o.finding} ${o.reason} attempt=${o.attempt} channel=${o.channel ?? '-'} messages=${o.message_ids.join(',')}`);
  return { exitCode: 0 };
};
