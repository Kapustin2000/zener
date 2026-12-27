// src/orchestration/observe/loop.ts — the `observer start` process loop:
// acquire leadership (non-blocking advisory lock) -> tick -> sleep T ->
// repeat. A second instance fails to acquire, logs "not leader", and idles
// (re-tries leadership each cycle rather than blocking) — no launchd,
// pidfile, or queue.
import { tryAcquireObserverLeadership } from './leader-lock.ts';
import { runObserverTick, type TickDeps } from './tick.ts';
import { createLeafReportWakeDeps } from './leaf-report-wake-wiring.ts';
import { createPaneTerminalNotify } from './pane-terminal.ts';
import { createDeadLeafNotify } from './dead-leaf.ts';
import { createProviderLimitedDeps } from './provider-limited-wiring.ts';
import { createPmsetReader } from '#src/runtime/power/power-guard.ts';
import type { ObserverConfig, ObserverTickResult } from './types.ts';
import type { Env } from '#src/store/adapters/postgres-connection.ts';

export interface ObserverLoopDeps extends TickDeps {
  dbEnv: Env;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  /** Total wall-clock budget; undefined = run until stopped. Test/smoke seam. */
  deadlineMs?: number;
  random?: () => number;
  /** Advisory-lock key for leadership. Default: the production observer key. Tests that run against the shared Store DB must inject a unique key so they never contend with a live observer. */
  leaderLockKey?: string;
  /** Test seam for one Store-backed leader/tick cycle. */
  runCycle?: () => Promise<ObserverTickResult | undefined>;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export const observerRetryDelayMs = (failure: number, random = Math.random): number => {
  const base = Math.min(1_000 * 2 ** Math.max(0, failure - 1), 60_000);
  return Math.round(base * (0.5 + random() * 0.5));
};

export interface ObserverLoopResult {
  ticks: ObserverTickResult[];
  stoppedReason: 'deadline' | 'signal';
}

/** Runs the Observer loop until `deadlineMs` elapses or a stop signal arrives. Each cycle re-attempts leadership: no blocking wait, matching the ADR's non-blocking leader guard. */
export async function runObserverLoop(config: ObserverConfig, deps: ObserverLoopDeps): Promise<ObserverLoopResult> {
  const sleep = deps.sleep ?? defaultSleep;
  const log = deps.log ?? (() => undefined);
  const startedAt = (deps.now ?? Date.now)();
  const ticks: ObserverTickResult[] = [];
  let stopping = false;
  let storeFailures = 0;
  let outageWarningEmitted = false;
  const stop = () => { stopping = true; };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  const effectiveDeps: TickDeps = { ...deps };
  // T-leaf-report-orchestrator-wake: same pattern — when the caller does not
  // inject leafReportWakes, the loop supplies the real default (poke channel,
  // workspace = process cwd) once for the whole loop lifetime.
  const leafReportWakes = deps.leafReportWakes ?? createLeafReportWakeDeps(config);
  effectiveDeps.leafReportWakes = leafReportWakes;
  // Observer pane_terminal backstop: the caller (start.ts) supplies the source
  // (census x taskmgr); delivery defaults to the same poke channel.
  if (deps.paneTerminal) effectiveDeps.paneTerminal = { ...deps.paneTerminal, notify: deps.paneTerminal.notify ?? createPaneTerminalNotify(config) };
  if (deps.deadLeaf) effectiveDeps.deadLeaf = { ...deps.deadLeaf, notify: deps.deadLeaf.notify ?? createDeadLeafNotify(config) };
  // T07: provider-limit stall pass. Default wiring only when the caller did not inject one (tests
  // inject, or set providerFailover 'off'); lazy — no I/O until a tick runs.
  if (deps.providerLimited !== undefined) effectiveDeps.providerLimited = deps.providerLimited;
  else if (config.providerFailover !== 'off') effectiveDeps.providerLimited = createProviderLimitedDeps(config, deps.poke, deps.resolveTarget);
  // W42 power guard default: real pmset reader. The guard defers launches on low battery;
  // there is no operator paging. Tests inject their own (or none).
  effectiveDeps.powerGuard = deps.powerGuard ?? {
    read: createPmsetReader(),
    notify: async () => {},
  };
  try {
    for (;;) {
      if (stopping) return { ticks, stoppedReason: 'signal' };
      if (deps.deadlineMs !== undefined && (deps.now ?? Date.now)() - startedAt >= deps.deadlineMs) {
        return { ticks, stoppedReason: 'deadline' };
      }
      try {
        if (deps.runCycle) {
          const result = await deps.runCycle();
          if (result) ticks.push(result);
        } else {
          const handle = await tryAcquireObserverLeadership(deps.dbEnv, deps.leaderLockKey);
          try {
            if (!handle.leader) {
              log('observer: not leader — another instance holds the advisory lock; idling');
            } else {
              const result = await runObserverTick(config, effectiveDeps);
              ticks.push(result);
              log(`observer: tick at=${result.tickAt} followed=${result.followedRunIds.join(',') || 'none'} unacked=${result.unackedCount} poked=${result.poked.length} notified=${result.notified.length} idle_nudged=${result.idleNudged} pane_terminal_notified=${result.paneTerminalNotified}${result.providerLimitedLeaves === undefined ? '' : ` provider_limited_leaves=${result.providerLimitedLeaves} provider_limited_actions=${result.providerLimitedActions ?? 0}`}`);
            }
          } finally {
            await handle.release();
          }
        }
        if (storeFailures > 0) log(`observer: Store recovered after ${storeFailures} failed cycle(s)`);
        storeFailures = 0;
        outageWarningEmitted = false;
      } catch (error) {
        storeFailures++;
        log(`observer: Store cycle failed (${storeFailures}); retrying: ${error instanceof Error ? error.message : String(error)}`);
        if (storeFailures >= 5 && !outageWarningEmitted) {
          log(`WARNING observer: Store unavailable after ${storeFailures} failures; continuing retries`);
          outageWarningEmitted = true;
        }
        if (stopping) return { ticks, stoppedReason: 'signal' };
        await sleep(observerRetryDelayMs(storeFailures, deps.random));
        continue;
      }
      if (stopping) return { ticks, stoppedReason: 'signal' };
      if (deps.deadlineMs !== undefined && (deps.now ?? Date.now)() - startedAt >= deps.deadlineMs) {
        return { ticks, stoppedReason: 'deadline' };
      }
      await sleep(config.thresholds.intervalMs);
    }
  } finally {
    process.removeListener('SIGTERM', stop);
    process.removeListener('SIGINT', stop);
  }
}
