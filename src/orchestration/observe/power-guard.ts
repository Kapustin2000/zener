// src/orchestration/observe/power-guard.ts — Observer power-guard pass. Samples
// `pmset -g batt` at most once per 60 s (the tick is faster; the pass self-throttles),
// persists the sample for spawn admission, and pages the operator ONCE per threshold
// crossing (on battery < 50%, then < 25%). Restart-safe via the state file's notifiedLevel;
// a failed page does not advance the level, so it is retried next sample.
import {
  POWER_STATE_MAX_AGE_MS, POWER_CHECK_INTERVAL_MS, classifyPowerLevel, powerLevelRank, readPowerGuardState, shouldPauseLaunches, writePowerGuardState,
  type PowerGuardState, type PowerLevel, type PowerReader,
} from '#src/runtime/power/power-guard.ts';

export interface PowerGuardDeps {
  read: PowerReader;
  /** Pages the operator; must throw/reject on failure. */
  notify: (text: string, level: PowerLevel) => Promise<void>;
  loadState?: () => PowerGuardState | null;
  saveState?: (s: PowerGuardState) => void;
  intervalMs?: number;
}

export interface PowerGuardResult {
  sampled: boolean;
  paused: boolean;
  notified: PowerLevel | null;
  percent: number | null;
}

export async function processPowerGuard(deps: PowerGuardDeps, nowMs: number): Promise<PowerGuardResult> {
  const load = deps.loadState ?? (() => readPowerGuardState());
  const save = deps.saveState ?? ((s: PowerGuardState) => writePowerGuardState(s));
  const prev = load();
  if (prev !== null && nowMs - prev.updatedAtMs < (deps.intervalMs ?? POWER_CHECK_INTERVAL_MS)) {
    return { sampled: false, paused: prev.paused, notified: null, percent: prev.percent };
  }
  const reading = await deps.read();
  if (reading === null) return { sampled: false, paused: false, notified: null, percent: null }; // no-op: non-macOS / unreadable
  const level = classifyPowerLevel(reading);
  let notifiedLevel: PowerLevel = level === 'ok' ? 'ok' : (prev?.notifiedLevel ?? 'ok');
  let notified: PowerLevel | null = null;
  if (powerLevelRank(level) > powerLevelRank(notifiedLevel)) {
    const threshold = level === 'lt25' ? 25 : 50;
    try {
      await deps.notify(
        `POWER GUARD: Mac on battery ${reading.percent}% (<${threshold}%). New leaf launches pause below 30%. Please attach the charger.`, level);
      notifiedLevel = level;
      notified = level;
    } catch { /* keep previous level: retried next sample */ }
  }
  // Stale state (> 3 min since the last sample: Observer was down / Mac slept) means admission
  // treated the guard as UNKNOWN (fail-open). Tell the operator once, on the first sample after the gap.
  if (prev !== null && nowMs - prev.updatedAtMs > POWER_STATE_MAX_AGE_MS && (prev.onBattery || reading.onBattery)) {
    try {
      await deps.notify(
        `POWER GUARD: no battery sample for ${Math.round((nowMs - prev.updatedAtMs) / 60_000)} min (state was stale; launches were NOT blocked). Now ${reading.onBattery ? 'on battery' : 'on AC'} ${reading.percent}%.`, 'lt50');
    } catch { /* best effort */ }
  }
  const paused = shouldPauseLaunches(reading);
  save({ updatedAtMs: nowMs, onBattery: reading.onBattery, percent: reading.percent, paused, notifiedLevel });
  return { sampled: true, paused, notified, percent: reading.percent };
}
