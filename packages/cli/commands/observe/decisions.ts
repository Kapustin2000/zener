// `harness observe decisions`: inspect persisted planner and declared decisions.
import type { Command } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import { readAllEvents } from '../admin/verify.ts';

export const VALUE_FLAGS = ['task-id', 'run-id', 'type', 'decision-type', 'limit'] as const;
const DECISION_EVENTS = new Set(['planner_decision', 'decision_recorded']);

type FlagMap = Map<string, string | true>;
function value(flags: FlagMap, name: string): string | undefined {
  const v = flags.get(name);
  return typeof v === 'string' ? v : undefined;
}

export const decisions: Command = async (ctx) => {
  const p = parseFlags(ctx.argv, { value: VALUE_FLAGS, boolean: ['json'] });
  if ('error' in p) { ctx.stderr(`harness decisions: ${p.error}`); return { exitCode: 2 }; }
  const f = p.parsed.flags;
  const task = value(f, 'task-id');
  const runId = value(f, 'run-id');
  const decisionType = value(f, 'decision-type') ?? value(f, 'type');
  if (value(f, 'decision-type') !== undefined && value(f, 'type') !== undefined && value(f, 'decision-type') !== value(f, 'type')) {
    ctx.stderr('harness decisions: --type and --decision-type must match when both are provided');
    return { exitCode: 2 };
  }
  for (const [name, selected] of [['task-id', task], ['run-id', runId], ['type', decisionType]] as const) {
    if (selected === '') { ctx.stderr(`harness decisions: --${name} requires a non-empty value`); return { exitCode: 2 }; }
  }
  const n = f.get('limit') === undefined ? 20 : Number(f.get('limit'));
  if (!Number.isInteger(n) || n < 1 || n > 1000) { ctx.stderr('harness decisions: --limit must be an integer between 1 and 1000'); return { exitCode: 2 }; }

  const events = (await readAllEvents())
    .filter((e) => DECISION_EVENTS.has(e.event_type))
    .filter((e) => runId === undefined || e.run_id === runId)
    .filter((e) => decisionType === undefined || (e.event_type === 'decision_recorded' && (e.payload as Record<string, unknown>).decision_type === decisionType))
    .sort((a, b) => a.recorded_at.localeCompare(b.recorded_at))
    .slice(-n);

  const rows = events.map((e) => {
    const payload = e.payload as Record<string, unknown>;
    if (e.event_type === 'decision_recorded') {
      return {
        source: 'decision_recorded', decision_id: payload.decision_id, decision_type: payload.decision_type,
        summary: payload.summary, chosen: payload.chosen, run_id: e.run_id,
        ...(payload.options_considered !== undefined ? { options_considered: payload.options_considered } : {}),
        ...(payload.rationale !== undefined ? { rationale: payload.rationale } : {}),
        ...(payload.expected_action !== undefined ? { expected_action: payload.expected_action } : {}),
        ...(payload.supersedes !== undefined ? { supersedes: payload.supersedes } : {}),
      };
    }
    // Preserve the planner row shape for existing callers.
    return { decision_id: `${e.session_id}:${e.session_seq}`, decided_at: e.recorded_at, ...payload };
  });
  if (f.has('json')) { ctx.stdout(JSON.stringify(rows)); return { exitCode: 0 }; }
  if (rows.length === 0) { ctx.stdout('(no decisions)'); return { exitCode: 0 }; }
  for (const row of rows) {
    const payload = row as Record<string, unknown>;
    if (payload.source === 'decision_recorded') {
      ctx.stdout(`source=decision_recorded decision_id=${payload.decision_id ?? 'UNKNOWN'} type=${payload.decision_type ?? 'UNKNOWN'} chosen=${payload.chosen ?? 'UNKNOWN'} summary=${payload.summary ?? 'UNKNOWN'} run_id=${payload.run_id ?? 'UNKNOWN'}`);
      continue;
    }
    const blocked = [...((payload.blocked as Array<Record<string, unknown>>) ?? []), ...((payload.deferred as Array<Record<string, unknown>>) ?? [])]
      .filter((x) => !task || x.task_id === task).map((x) => `${x.task_id}:${x.reason_code}`).join(',');
    const runnable = ((payload.runnable_now as string[]) ?? []).filter((x) => !task || x === task).join(',');
    ctx.stdout(`decision_id=${row.decision_id} runnable=${runnable || '-'} held_back=${blocked || '-'} reason_codes=${blocked || '-'}`);
  }
  return { exitCode: 0 };
};
