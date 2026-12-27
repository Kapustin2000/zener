import type { Command } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import { readAllEvents } from '../../../../src/gateway/reads/queries.ts';
import { Recorder } from '../../../../src/orchestration/core/recorder.ts';

const valid = (v: string | undefined): v is string => v !== undefined && v.length > 0 && v.length <= 256 && !/[\s\r\n]/.test(v);

export const BIND_SESSION_FLAG_SPEC = { value: ['run-id', 'pi-session-id'], boolean: ['json'] } as const;

export const bindSession: Command = async (ctx) => {
  const parsed = parseFlags(ctx.argv, BIND_SESSION_FLAG_SPEC);
  if ('error' in parsed) { ctx.stderr(`harness bind-session: ${parsed.error}`); return { exitCode: 2 }; }
  const runId = parsed.parsed.flags.get('run-id');
  const piSessionId = parsed.parsed.flags.get('pi-session-id');
  if (typeof runId !== 'string' || !valid(runId)) { ctx.stderr('harness bind-session: --run-id must be a bounded non-whitespace value'); return { exitCode: 2 }; }
  if (typeof piSessionId !== 'string' || !valid(piSessionId)) { ctx.stderr('harness bind-session: --pi-session-id must be a bounded non-whitespace value'); return { exitCode: 2 }; }
  const events = await readAllEvents();
  const admitted = events.filter(e => e.event_type === 'run_start' && e.run_id === runId && (e.payload as Record<string, unknown> | null)?.role === 'orchestrator');
  if (admitted.length === 0) { ctx.stderr(`harness bind-session: refused: no admitted orchestrator record for run ${runId}`); return { exitCode: 3 }; }
  const taskId = String((admitted.at(-1)!.payload as Record<string, unknown>).task_id ?? 'US014-INLOOP-ORCHESTRATOR');
  const recorder = await Recorder.open(runId, { agent_id: 'orchestrator-self', host_id: 'orchestrator-self', run_id: runId });
  await recorder.record({ event_type: 'child_pi_session_binding', task_id: taskId, run_id: runId,
    payload: { status: 'reported', task_id: taskId, run_id: runId, pi_session_id: piSessionId,
      reason: 'orchestrator_self_reported', source: 'orchestrator_environment' } });
  await recorder.close();
  ctx.stdout(parsed.parsed.flags.has('json') ? JSON.stringify({ run_id: runId, task_id: taskId, pi_session_id: piSessionId, source: 'orchestrator_environment', reason: 'orchestrator_self_reported' }) : `bound session=${piSessionId} run=${runId} source=orchestrator_environment reason=orchestrator_self_reported`);
  return { exitCode: 0 };
};
