// src/orchestration/observe/config.ts — JSON config load + defaults.
import fs from 'node:fs';
import { DEFAULT_OBSERVER_THRESHOLDS, type ObserverConfig, type ObserverThresholds } from './types.ts';

export class ObserverConfigError extends Error {
  readonly code = 'ERR_OBSERVER_CONFIG';
  constructor(message: string) { super(message); this.name = 'ObserverConfigError'; }
}

function numberField(raw: unknown, name: string, fallback: number): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    throw new ObserverConfigError(`observer config: ${name} must be a positive number`);
  }
  return raw;
}

/** Parses one JSON config object into a fully-defaulted ObserverConfig. `runId` is the CLI flag verbatim — config files never carry an implicit run. Undefined = follow mode (production default); a string = pinned mode (debugging). */
export function parseObserverConfig(raw: unknown, runId: string | undefined): ObserverConfig {
  const obj = raw !== null && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const thresholdsRaw = obj.thresholds !== null && typeof obj.thresholds === 'object' ? obj.thresholds as Record<string, unknown> : {};
  const thresholds: ObserverThresholds = {
    intervalMs: numberField(thresholdsRaw.intervalMs, 'thresholds.intervalMs', DEFAULT_OBSERVER_THRESHOLDS.intervalMs),
    leafSilenceMs: numberField(thresholdsRaw.leafSilenceMs, 'thresholds.leafSilenceMs', DEFAULT_OBSERVER_THRESHOLDS.leafSilenceMs),
    orchestratorSilenceMs: numberField(thresholdsRaw.orchestratorSilenceMs, 'thresholds.orchestratorSilenceMs', DEFAULT_OBSERVER_THRESHOLDS.orchestratorSilenceMs),
    pokesBeforeNotify: numberField(thresholdsRaw.pokesBeforeNotify, 'thresholds.pokesBeforeNotify', DEFAULT_OBSERVER_THRESHOLDS.pokesBeforeNotify),
  };
  const targetRaw = obj.target !== null && typeof obj.target === 'object' ? obj.target as Record<string, unknown> : {};
  const paneId = typeof targetRaw.paneId === 'string' && targetRaw.paneId.length > 0 ? targetRaw.paneId : undefined;
  const piSessionId = typeof targetRaw.piSessionId === 'string' && targetRaw.piSessionId.length > 0 ? targetRaw.piSessionId : undefined;
  const fakePokeSink = typeof obj.fakePokeSink === 'string' && obj.fakePokeSink.length > 0 ? obj.fakePokeSink : undefined;
  const pf = obj.providerFailover;
  if (pf !== undefined && pf !== 'off' && pf !== 'poke' && pf !== 'auto') {
    throw new ObserverConfigError("observer config: providerFailover must be 'off' | 'poke' | 'auto'");
  }
  return {
    thresholds,
    target: { ...(runId === undefined ? {} : { runId }), ...(paneId === undefined ? {} : { paneId }), ...(piSessionId === undefined ? {} : { piSessionId }) },
    ...(fakePokeSink === undefined ? {} : { fakePokeSink }),
    ...(pf === undefined ? {} : { providerFailover: pf }),
  };
}

/** Loads and parses a config file. Missing path => defaults. Malformed JSON => ObserverConfigError (refuse, never guess). */
export function loadObserverConfig(path: string | undefined, runId: string | undefined): ObserverConfig {
  if (path === undefined) return parseObserverConfig({}, runId);
  let text: string;
  try { text = fs.readFileSync(path, 'utf8'); }
  catch (error) { throw new ObserverConfigError(`observer config: cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`); }
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch (error) { throw new ObserverConfigError(`observer config: ${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`); }
  return parseObserverConfig(parsed, runId);
}
