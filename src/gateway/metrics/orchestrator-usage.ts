import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readAllEvents } from '../reads/queries.ts';
import type { UsageClassification, UsageReason, OrchestratorObservation, OrchestratorUsageResult } from './types.ts';
export type { UsageClassification, UsageReason, OrchestratorObservation, OrchestratorUsageResult } from './types.ts';

export const ORCHESTRATOR_TASK_ID = 'US014-INLOOP-ORCHESTRATOR';

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Obj : {};
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const exact = (v: unknown) => finite(v) ? { classification: 'EXACT' as const, value: v } : { classification: 'UNKNOWN' as const, reason: 'not reported by provider' as const };

function observation(message: Obj, runId: string, taskId: string): OrchestratorObservation | null {
  const usage = obj(message.usage);
  if (Object.keys(usage).length === 0) return null;
  const provider = typeof message.provider === 'string' ? message.provider : '';
  const model = typeof message.model === 'string' ? message.model : '';
  if (!provider || !model) return null;
  const rawCost = obj(usage.cost);
  const cost = finite(rawCost.total)
    ? { classification: 'APPROXIMATE' as const, value: rawCost.total, rule: 'pi_rate_table' as const, pricing_version: 'pi-session-rate-table' }
    : { classification: 'UNKNOWN' as const, reason: 'not reported by provider' as const };
  return {
    run_id: runId, task_id: taskId, provider, model,
    input_tokens: exact(usage.input), output_tokens: exact(usage.output),
    cache_read_tokens: exact(usage.cacheRead),
    // Pi session records do not establish this field for accounting; never infer zero.
    cache_write_tokens: { classification: 'UNKNOWN', reason: 'not reported by provider' },
    reasoning_tokens: exact(usage.reasoning), total_tokens: exact(usage.totalTokens),
    duration: { classification: 'UNKNOWN', reason: 'not reported by provider' }, cost,
  };
}

function findSession(root: string, runId: string): { path: string | null; reason?: string } {
  const preferred = process.env.PI_ORCHESTRATOR_SESSION_FILE;
  if (preferred && fs.existsSync(preferred)) {
    try {
      const ownsRun = fs.readFileSync(preferred, 'utf8').split('\\n').some(line => { try { const x = JSON.parse(line); return x.run_id === runId || x.correlation?.run_id === runId; } catch { return false; } });
      if (ownsRun) return { path: preferred };
      return { path: null, reason: `preferred session override does not belong to requested run ${runId}` };
    } catch { return { path: null, reason: 'preferred session override is unreadable' }; }
  }
  const candidates: string[] = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch { continue; }
    for (const entry of entries) {
      const target = path.join(dir, entry.name);
      if (entry.isDirectory()) { stack.push(target); continue; }
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      // Residual risk: this fallback is substring matching, not an identity index.
      // Ambiguity is surfaced rather than selecting an arbitrary transcript.
      try { if (fs.readFileSync(target, 'utf8').includes(runId)) candidates.push(target); } catch { /* skip unreadable */ }
    }
  }
  if (candidates.length > 1) return { path: null, reason: `ambiguous substring match: ${candidates.length} session files mention ${runId}` };
  return { path: candidates[0] ?? null, reason: candidates.length === 0 ? `no session file found for ${runId}` : undefined };
}

export async function scanOrchestratorUsage(options: { readonly sessionPath?: string; readonly sessionsRoot?: string; readonly runId?: string; readonly taskId?: string } = {}): Promise<OrchestratorUsageResult> {
  const runId = options.runId;
  const taskId = options.taskId ?? ORCHESTRATOR_TASK_ID;
  if (!runId) return { status: 'NOT_FOUND', absence_reason: 'UNKNOWN — orchestrator run cannot be determined from Store evidence', session_path: null, run_id: 'UNKNOWN', task_id: taskId, observations: [], totals: {
    observations: 0, input_tokens: 0, output_tokens: 0, reasoning_tokens: 0, total_tokens: 0, cache_read_tokens: 0, cache_write_tokens: null, duration: null, cost: { classification: 'UNKNOWN', reason: 'not recorded by us' } } };
  let located: { path: string | null; reason?: string };
  if (options.sessionPath) located = { path: options.sessionPath };
  else {
    const binding = (await readAllEvents()).filter(e => e.event_type === 'child_pi_session_binding' && e.run_id === runId && (e.payload as Record<string, unknown> | null)?.status === 'reported').at(-1);
    const piId = binding ? (binding.payload as Record<string, unknown>).pi_session_id : undefined;
    if (typeof piId === 'string' && piId.length > 0) {
      const root = options.sessionsRoot ?? path.join(os.homedir(), '.pi', 'agent', 'sessions');
      const matches: string[] = [];
      const stack = [root];
      while (stack.length) { const dir = stack.pop(); if (dir === undefined) throw new Error('session directory missing'); let entries: fs.Dirent[]; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; } for (const entry of entries) { const target = path.join(dir, entry.name); if (entry.isDirectory()) stack.push(target); else if (entry.isFile() && entry.name.endsWith(`_${piId}.jsonl`)) matches.push(target); } }
      located = matches.length === 1 ? { path: matches[0] ?? null } : { path: null, reason: matches.length > 1 ? `ambiguous recorded session binding for ${runId}` : `recorded Pi session file not found for ${piId}` };
    } else located = findSession(options.sessionsRoot ?? path.join(os.homedir(), '.pi', 'agent', 'sessions'), runId);
  }
  const sessionPath = located.path;
  if (!sessionPath) return { status: 'NOT_FOUND', absence_reason: `UNKNOWN — ${located.reason ?? 'session file cannot be determined'}`, session_path: null, run_id: runId, task_id: taskId, observations: [], totals: { observations: 0, input_tokens: 0, output_tokens: 0, reasoning_tokens: 0, total_tokens: 0, cache_read_tokens: 0, cache_write_tokens: null, duration: null, cost: { classification: 'UNKNOWN', reason: 'run predates recording' } } };
  const observations: OrchestratorObservation[] = [];
  try {
    for (const line of fs.readFileSync(sessionPath, 'utf8').split('\n')) {
      try { const parsed = obj(JSON.parse(line)); const found = observation(obj(parsed.message), runId, taskId); if (found) observations.push(found); } catch { /* malformed session lines are not observations */ }
    }
  } catch { return { status: 'NOT_FOUND', session_path: null, run_id: runId, task_id: taskId, observations: [], totals: { observations: 0, input_tokens: 0, output_tokens: 0, reasoning_tokens: 0, total_tokens: 0, cache_read_tokens: 0, cache_write_tokens: null, duration: null, cost: { classification: 'UNKNOWN', reason: 'not recorded by us' } } }; }
  const sum = (key: 'input_tokens' | 'output_tokens' | 'reasoning_tokens' | 'total_tokens' | 'cache_read_tokens') => observations.reduce((n, x) => n + (x[key].classification === 'EXACT' ? x[key].value! : 0), 0);
  const costs = observations.map(x => x.cost);
  const cost = costs.length > 0 && costs.every(x => x.classification === 'APPROXIMATE' && x.rule === costs[0]!.rule && x.pricing_version === costs[0]!.pricing_version)
    ? { classification: 'APPROXIMATE' as const, value: costs.reduce((n, x) => n + (x.value ?? 0), 0), rule: costs[0]!.rule, pricing_version: costs[0]!.pricing_version }
    : { classification: 'UNKNOWN' as const, reason: observations.length ? 'not reported by provider' as const : 'run predates recording' as const };
  return { status: 'FOUND', session_path: sessionPath, run_id: runId, task_id: taskId, observations, totals: { observations: observations.length, input_tokens: sum('input_tokens'), output_tokens: sum('output_tokens'), reasoning_tokens: sum('reasoning_tokens'), total_tokens: sum('total_tokens'), cache_read_tokens: sum('cache_read_tokens'), cache_write_tokens: null, duration: null, cost } };
}
