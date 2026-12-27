// src/runtime/power/power-guard.ts — W42 power guard core (owner 48a05b3e, after the
// 02:18 CEST hibernation at battery 1%). Pure parsing + the durable state file shared by
// the two sides:
//   - the Observer pass (observe/power-guard.ts) reads `pmset -g batt` every 60 s and
//     WRITES the state file;
//   - spawn admission (gateway/admission/admission.ts) READS it and refuses new leaf
//     launches with POWER_GUARD_ON_BATTERY_LOW while on battery below 30%.
// macOS only: on any other platform / unparsable pmset output the reading is `null` and the
// guard is a no-op (never blocks). A STALE state (Observer not running) is treated as no
// guard (treated as UNKNOWN, > 3 min) — fail-open by design so a dead Observer cannot freeze
// launches forever; the Observer pages the operator when it resumes after such a gap.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { env } from '../../config/env.ts';
export const POWER_PAUSE_BELOW_PERCENT = 30;
export const POWER_NOTIFY_BELOW_50 = 50;
export const POWER_NOTIFY_BELOW_25 = 25;
export const POWER_CHECK_INTERVAL_MS = 60_000;
/** A state older than this is ignored by admission (Observer down). */
export const POWER_STATE_MAX_AGE_MS = 3 * 60_000;

export type PowerLevel = 'ok' | 'lt50' | 'lt25';
const LEVEL_RANK: Record<PowerLevel, number> = { ok: 0, lt50: 1, lt25: 2 };
export const powerLevelRank = (level: PowerLevel): number => LEVEL_RANK[level];

export interface PowerReading {
  /** True when running on battery (not AC). */
  readonly onBattery: boolean;
  /** 0..100 */
  readonly percent: number;
}

/** Reads one power sample; null = unavailable (non-macOS, no battery, error). */
export type PowerReader = () => Promise<PowerReading | null>;

/** Parses `pmset -g batt` output. null when no percentage can be found. */
export function parsePmsetBatt(output: string): PowerReading | null {
  const pct = /(\d{1,3})%/.exec(output);
  if (pct === null) return null;
  const percent = Number(pct[1]);
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) return null;
  const onBattery = /Now drawing from 'Battery Power'/i.test(output) || (!/AC Power/i.test(output) && /discharging/i.test(output));
  return { onBattery, percent };
}

/** Production reader: macOS only, 10 s timeout, never throws. */
export function createPmsetReader(platform: string = process.platform): PowerReader {
  return () => new Promise((resolve) => {
    if (platform !== 'darwin') { resolve(null); return; }
    execFile('pmset', ['-g', 'batt'], { timeout: 10_000, maxBuffer: 1 << 16 }, (error, stdout) => {
      resolve(error === null ? parsePmsetBatt(String(stdout)) : null);
    });
  });
}

export function classifyPowerLevel(r: PowerReading): PowerLevel {
  if (!r.onBattery) return 'ok';
  if (r.percent < POWER_NOTIFY_BELOW_25) return 'lt25';
  if (r.percent < POWER_NOTIFY_BELOW_50) return 'lt50';
  return 'ok';
}

export const shouldPauseLaunches = (r: PowerReading): boolean => r.onBattery && r.percent < POWER_PAUSE_BELOW_PERCENT;

export interface PowerGuardState {
  readonly updatedAtMs: number;
  readonly onBattery: boolean;
  readonly percent: number;
  readonly paused: boolean;
  /** Deepest threshold already notified in the current battery episode. */
  readonly notifiedLevel: PowerLevel;
}

export function defaultPowerGuardStatePath(): string {
  return env.runtime.powerGuardStatePath ?? path.join(os.homedir(), '.zener', 'run', 'power-guard.json');
}

export function readPowerGuardState(file: string = defaultPowerGuardStatePath()): PowerGuardState | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    const level = raw['notifiedLevel'];
    if (typeof raw['updatedAtMs'] !== 'number' || typeof raw['onBattery'] !== 'boolean' || typeof raw['percent'] !== 'number'
      || typeof raw['paused'] !== 'boolean' || (level !== 'ok' && level !== 'lt50' && level !== 'lt25')) return null;
    return { updatedAtMs: raw['updatedAtMs'], onBattery: raw['onBattery'], percent: raw['percent'], paused: raw['paused'], notifiedLevel: level };
  } catch { return null; }
}

export function writePowerGuardState(state: PowerGuardState, file: string = defaultPowerGuardStatePath()): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export interface PowerGuardBlock { readonly percent: number; readonly detail: string }

/** Admission side: the block (or null) derived from the state file. Fresh + paused only. */
export function powerGuardBlock(nowMs: number, file?: string): PowerGuardBlock | null {
  const s = readPowerGuardState(file);
  if (s === null || !s.paused || !s.onBattery) return null;
  if (nowMs - s.updatedAtMs > POWER_STATE_MAX_AGE_MS) return null;
  return {
    percent: s.percent,
    detail: `Mac on battery at ${s.percent}% (< ${POWER_PAUSE_BELOW_PERCENT}%); new leaf launches paused until AC power returns`,
  };
}
