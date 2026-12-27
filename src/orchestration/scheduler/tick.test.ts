import { expect, test } from '@jest/globals';
import { decideScheduledJob, dueScheduledJobs, executeScheduledTick, type TickEvidence } from './tick.ts';
import type { ScheduledJob } from './jobs.ts';

const job: ScheduledJob = { name: 'nightly', interval_ms: 60000, task_card: 'task.md', agent_file: '/agents/leaf/AGENT.md', provider: 'openai-codex', model: 'gpt-6-luna', thinking: 'medium', next_run_at: '2026-10-03T12:00:00Z' };
const base: TickEvidence = { now: new Date('2026-10-03T12:00:00Z'), scope: { max_parallel: 4, providers: ['openai-codex', 'zai-coding-cn'], models: ['gpt-6-luna', 'glm-5.3-flash'], start_hour: 9, end_hour: 23, forbidden_anthropic_slots: [1, 2], claude_review_slot: 3 }, providerAvailable: true, liveJobNames: new Set(), schedulerLeaves: 0, jobLeaves: new Map(), ownerGo: new Set(), reviewClass: new Set(), localHour: 12 };
test('due selection excludes disabled and future jobs', () => {
  expect(dueScheduledJobs([job, { ...job, name: 'future', next_run_at: '2026-10-04T12:00:00Z' }, { ...job, name: 'off', enabled: false }], base.now).map((j) => j.name)).toEqual(['nightly']);
});
test('tick refuses absent scope and applies quiet hours, caps, idempotency, owner gate and provider budget', () => {
  expect(decideScheduledJob(job, { ...base, scope: undefined }).reason).toBe('no_standing_scope');
  expect(decideScheduledJob(job, { ...base, localHour: 23 }).reason).toBe('quiet_hours');
  expect(decideScheduledJob(job, { ...base, schedulerLeaves: 4 }).action).toBe('defer');
  expect(decideScheduledJob(job, { ...base, liveJobNames: new Set(['nightly']) }).reason).toBe('idempotency_live_instance');
  expect(decideScheduledJob({ ...job, owner_gate: true }, base).reason).toBe('owner_gate_no_go_after_last_fire');
  expect(decideScheduledJob(job, { ...base, providerAvailable: false }).reason).toBe('provider_budget_unavailable');
});
test('tick orchestration fires through the injectable spawner and persists decision evidence', async () => {
  const spawned: string[] = []; const records: string[] = [];
  const decisions = await executeScheduledTick({ jobs: [job], evidenceFor: () => base, dryRun: false, spawn: async (_job, taskId) => { spawned.push(taskId); return { admitted: true, evidence: 'fake-admission' }; }, record: async (d) => { records.push(`${d.action}:${d.reason}`); } });
  expect(spawned).toEqual(['sched-nightly-20261003120000']);
  expect(records).toEqual(['fire:eligible']);
  expect(decisions[0]?.action).toBe('fire');
});
test('concurrent ticks use the slot claim so one scheduled job spawns once', async () => {
  let claimed = false; let spawned = 0;
  const tick = () => executeScheduledTick({
    jobs: [job], evidenceFor: () => base, dryRun: false,
    claim: async () => { if (claimed) return false; claimed = true; return true; },
    spawn: async () => { spawned++; return { admitted: true }; }, record: async () => {},
  });
  const results = await Promise.all([tick(), tick()]);
  expect(spawned).toBe(1);
  expect(results.flat().filter((decision) => decision.action === 'fire')).toHaveLength(1);
  expect(results.flat().filter((decision) => decision.reason === 'slot_already_claimed')).toHaveLength(1);
});

test('tick orchestration never spawns for UNKNOWN budget and supports dry-run', async () => {
  let spawned = 0; let recorded = 0;
  const output = (evidence: TickEvidence, dryRun = false) => executeScheduledTick({ jobs: [job], evidenceFor: () => evidence, dryRun, spawn: async () => { spawned++; return { admitted: true }; }, record: async () => { recorded++; } });
  expect((await output({ ...base, providerAvailable: false }))[0]?.reason).toBe('provider_budget_unavailable');
  expect((await output(base, true))[0]?.action).toBe('fire');
  expect(spawned).toBe(0); expect(recorded).toBe(1);
});
