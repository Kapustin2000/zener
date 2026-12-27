import { test, expect } from '@jest/globals';
import { makeTaskRecord } from '#src/orchestration/core/task.ts';
import { routeProtocolEof, routeProtocolMessage, type ProtocolLive } from './protocol-routing.ts';

const task = 'T1';
const node = { task_id: task } as never;

function live(): ProtocolLive {
  return {
    record: makeTaskRecord({
      task_id: task, run_id: 'run-1', session_id: 'sess-1', agent_id: 'agent',
      parent_session_id: 'parent', provider: 'zai-coding-cn', model: 'glm-5.3-flash',
      thinking: 'low', brief_path: 'brief.md', tab_id: 'tab', pane_id: 'pane',
      created_at: '2026-01-01T00:00:00.000Z',
    }),
    tab_id: 'tab', pane_id: 'pane', evidenceSource: 'parent_relay', bootedAt: 0,
  };
}

function deps(item: ProtocolLive, failures: unknown[] = [], started: unknown[] = [], integrity: unknown[] = [], trace: unknown[] = []) {
  const running = new Map([[task, item]]);
  const recorder = {
    childStarted: (...args: unknown[]) => started.push(args),
    integrityCondition: (...args: unknown[]) => integrity.push(args),
    record: (...args: unknown[]) => { trace.push(args); return Promise.resolve({}); },
  };
  return {
    byId: new Map([[task, node]]), running, recorder: recorder as never,
    nowIso: () => '2026-01-01T00:00:01.000Z',
    failTask: async (...args: unknown[]) => { failures.push(args); },
    taskIdOfMessage: (msg: { task_id: string | null }) => msg.task_id,
    unknownTaskFor: () => task,
    handleTerminal: async () => undefined,
  };
}

const admission = 'T1 ADMISSION provider=zai-coding-cn model=glm-5.3-flash thinking=low session_id=sess-1 run_id=run-1 task_id=T1';

test('protocol line produces child_started and nothing else', async () => {
  const item = live(); const failures: unknown[] = []; const started: unknown[] = [];
  const d = deps(item, failures, started);
  await routeProtocolMessage({ task_id: task, text: admission, at: 1 }, 'parent_relay', d);
  expect(started.length).toBe(1);
  expect(failures.length).toBe(0);
  expect((started[0] as unknown[])[0]).toBe(task);
  expect(Object.keys((started[0] as unknown[])[1] as object).sort()).toStrictEqual(['record', 'session_id']);
});

test('malformed output from an identified live task produces marker_mismatch failure', async () => {
  const failures: unknown[] = []; const d = deps(live(), failures);
  await routeProtocolMessage({ task_id: task, text: 'not protocol', at: 1 }, 'parent_relay', d);
  expect(failures.length).toBe(1);
  const opts = (failures[0] as unknown[])[2] as Record<string, unknown>;
  expect(opts.failureClass).toBe('marker_mismatch');
  expect(opts.malformed).toBe(true);
});

test('silence and EOF produce task failure without marker_mismatch', async () => {
  const failures: unknown[] = []; const d = deps(live(), failures);
  await routeProtocolEof(d);
  expect(failures.length).toBe(1);
  const opts = (failures[0] as unknown[])[2] as Record<string, unknown>;
  expect(opts.failureClass).toBe('crash');
  expect(opts.malformed).toBe(undefined);
});

test('admission mismatch classifies as invalid_launch', async () => {
  const failures: unknown[] = []; const d = deps(live(), failures);
  await routeProtocolMessage({ task_id: task, text: admission.replace('model=glm-5.3-flash', 'model=wrong'), at: 1 }, 'parent_relay', d);
  expect(failures.length).toBe(1);
  expect((failures[0] as [unknown, unknown, { failureClass: string }])[2].failureClass).toBe('invalid_launch');
});

// --- pi-hooks Lane 3: hook-sourced admission + provider failure -------------
// Hook lines arrive through the per-task protocol file (D1), so the fan-in
// tags them channel 'protocol_file'.

const hookAdmission = 'HOOK_ADMISSION task_id=T1 run_id=run-1 session_id=pi-sess-9 provider=zai-coding-cn model=glm-5.3-flash thinking=low';
const fromFile = (text: string) => ({ task_id: null, text, at: 1, channel: 'protocol_file' as const });

test('HOOK_ADMISSION from the protocol file admits the attempt through the unchanged verifyAdmission check', async () => {
  const item = live(); const failures: unknown[] = []; const started: unknown[] = [];
  const d = deps(item, failures, started);
  await routeProtocolMessage(fromFile(hookAdmission), 'parent_relay', d);
  expect(failures).toStrictEqual([]);
  expect(started).toHaveLength(1);
  const payload = (started[0] as unknown[])[1] as Record<string, unknown>;
  expect(payload.session_id).toBe('pi-sess-9');
  expect(payload.admission_source).toBe('pi_hook');
  expect(item.record.state).toBe('started');
  expect(item.admission_source).toBe('pi_hook');
});

test('PROVIDER_FAILURE is classified and recorded as task-attributed evidence without failing the attempt', async () => {
  const item = live(); const failures: unknown[] = []; const integrity: unknown[] = [];
  const d = deps(item, failures, [], integrity);
  await routeProtocolMessage(fromFile('PROVIDER_FAILURE task_id=T1 run_id=run-1 status=429 retry_after=30'), 'parent_relay', d);
  await routeProtocolMessage(fromFile('PROVIDER_FAILURE task_id=T1 run_id=run-1 status=502 retry_after=-'), 'parent_relay', d);
  expect(failures).toStrictEqual([]);
  expect(integrity).toHaveLength(2);
  const [payload, opts] = integrity[0] as [Record<string, unknown>, Record<string, unknown>];
  expect(payload).toStrictEqual({
    condition: 'provider_failure_observed', source: 'pi_hook',
    cause: 'provider_rate_limited', provider_code: '429', status: 429, retry_after: '30',
    provider: 'zai-coding-cn', model: 'glm-5.3-flash', at: 1,
  });
  expect(opts.task_id).toBe('T1');
  expect(opts.run_id).toBe('run-1');
  expect(((integrity[1] as unknown[])[0] as Record<string, unknown>).cause).toBe(null);
  expect(item.record.state).toBe('admitted');
});

test('hook progress is evidence only and hook terminal never completes a task by itself', async () => {
  const integrity: unknown[] = []; const terminal: unknown[] = [];
  const d = deps(live(), [], [], integrity);
  d.handleTerminal = async (...args: unknown[]) => { terminal.push(args); };
  await routeProtocolMessage(fromFile('HOOK_PROGRESS task_id=T1 run_id=run-1 phase=turn_end turn_index=1 tool_count=1 tool_errors=0 tools=read'), 'parent_relay', d);
  await routeProtocolMessage(fromFile('HOOK_TERMINAL task_id=T1 run_id=run-1 kind=agent_end reason=agent_end'), 'parent_relay', d);
  expect(terminal).toStrictEqual([]);
  expect((integrity[0] as unknown[])[0]).toMatchObject({ condition: 'hook_progress_observed', phase: 'turn_end', tool_count: 1 });
  expect((integrity[1] as unknown[])[0]).toMatchObject({ condition: 'hook_terminal_observed', kind: 'agent_end' });
});
