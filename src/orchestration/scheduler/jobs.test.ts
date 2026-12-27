import { expect, test } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { claimScheduledJobDecision, nextScheduledRun, upsertScheduledJob, validCron, validateScheduledJob } from './jobs.ts';

const valid = { name:'nightly', cron_expr:'0 2 * * *', task_card:'tasks/nightly.md', agent_file:'/agents/leaf/AGENT.md', provider:'openai-codex', model:'gpt-6-luna', thinking:'medium' };
test('scheduler migration creates public tables with per-job agent_file and a one-decision-per-slot index', () => {
  const sql=readFileSync(new URL('../../prisma/migrations/20261227000000_init/migration.sql', import.meta.url),'utf8');
  expect(sql).toContain('CREATE TABLE public.scheduler_jobs');
  expect(sql).toMatch(/agent_file text NOT NULL/);
  expect(sql).toContain('CREATE UNIQUE INDEX scheduled_job_decision_slot_idx');
});

test('tick slot claim uses compare-and-set and writes one idempotent decision transactionally', async () => {
  let current = new Date('2026-10-03T12:00:00Z'); let eventCount=0;
  const client={query:async(sql:string,params?:unknown[])=>{
    if(sql.startsWith('UPDATE')) {
      if(current.toISOString()!==new Date(params![1] as string).toISOString()) return {rows:[],rowCount:0};
      current=new Date(params![2] as string); return {rows:[],rowCount:1};
    }
    if(sql.startsWith('INSERT INTO') && sql.includes('scheduled_job_events')) eventCount++;
    return {rows:[],rowCount:0};
  },release:()=>{}};
  const pool={connect:async()=>client} as never;
  const job={name:'nightly',interval_ms:60000,task_card:'x',agent_file:'/a/AGENT.md',provider:'openai-codex',model:'gpt-6-luna',thinking:'medium'};
  const slot=new Date('2026-10-03T12:00:00Z');
  expect(await claimScheduledJobDecision(pool,job,'fire',{},slot)).toBe(true);
  expect(await claimScheduledJobDecision(pool,job,'fire',{},slot)).toBe(false);
  expect(eventCount).toBe(1);
});

test('scheduler job validation requires exactly one schedule and validates active windows and keys inputs', async () => {
  expect(validateScheduledJob(valid)).toBeUndefined();
  expect(validateScheduledJob({ ...valid, interval_ms: 60000 })).toMatch(/exactly one/);
  expect(validateScheduledJob({ ...valid, cron_expr: null })).toMatch(/exactly one/);
  expect(validateScheduledJob({ ...valid, active_window:'9:00-23:00' })).toMatch(/active_window/);
  expect(validateScheduledJob({ ...valid, active_window:'09:00-23:00' })).toBeUndefined();
  expect(validateScheduledJob({ ...valid, provider:'bogus' })).toMatch(/allowed route/);
  expect(validateScheduledJob({ ...valid, thinking:'high' })).toMatch(/allowed route/);
  expect(validateScheduledJob({ ...valid, provider:'openai-codex', model:'glm-5.3-flash' })).toMatch(/allowed route/);
  await expect(upsertScheduledJob({} as never,{...valid,provider:'openai-codex'})).rejects.toThrow(/actor and idempotency_key are required/);
  expect(validateScheduledJob({ ...valid, max_parallel:5 })).toMatch(/1 and 4/);
  expect(validateScheduledJob({ ...valid, agent_file:'' })).toMatch(/agent_file/);
  expect(validCron('*/15 9-17 * * 1-5')).toBe(true);
  expect(validCron('61 * * * *')).toBe(false);
  expect(nextScheduledRun({ name:'x', cron_expr:'30 9 * * *', timezone:'America/New_York', task_card:'x', agent_file:'/a/AGENT.md', provider:'zai-coding-cn', model:'glm-5.3-flash' }, new Date('2026-03-08T06:00:00Z')).toISOString()).toBe('2026-03-08T13:30:00.000Z');
});
