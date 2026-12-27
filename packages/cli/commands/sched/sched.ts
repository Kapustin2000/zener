import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CommandContext, CommandResult } from '#cli/context.ts';
import { Db } from '../../../../src/store/index.ts';
import { env } from '../../../../src/config/env.ts';
import { claimScheduledJobDecision, listScheduledJobs, mutateScheduledJob, upsertScheduledJob } from '../../../../src/orchestration/scheduler/jobs.ts';
import { dueScheduledJobs, executeScheduledTick } from '../../../../src/orchestration/scheduler/tick.ts';
import { STANDING_SCOPE, hasStandingScope } from '../../../../src/orchestration/scheduler/scope.ts';
import { readRawEvents } from '../../../../src/gateway/maintenance/maintenance.ts';
import { run as lifecycleSpawn } from '../lifecycle/run.ts';
import { readCodexBudget } from '../../../../src/orchestration/scheduler/codex-budget.ts';
import { readStoreEventsForAdmission } from '../../../../src/orchestration/schedule/admission/store-read.ts';
import { occupiedLaunchSlots } from '../../../../src/orchestration/schedule/admission/census.ts';
import { listLivePanes } from '../../../../src/gateway/composition/runtime.ts';

export async function sched(ctx: CommandContext): Promise<CommandResult> {
  const [action, ...args] = ctx.argv;
  if (!['list','show','upsert','pause','resume','rm','tick'].includes(action ?? '')) { ctx.stderr('sched: expected list|show|upsert|pause|resume|rm|tick'); return { exitCode: 2 }; }
  const values = new Map<string,string>(); const bools = new Set<string>();
  for (let i=0;i<args.length;i++) {
    const a=args[i]!;
    if(a==='--json'||a==='--owner-gate'||a==='--once'||a==='--dry-run') { bools.add(a.slice(2)); continue; }
    if(a.startsWith('--') && args[i+1] && !args[i+1]!.startsWith('--')) { values.set(a.slice(2),args[++i]!); continue; }
    ctx.stderr(`sched: unknown or incomplete argument ${a}`); return {exitCode:2};
  }
  if (action === 'tick' && !bools.has('once')) { ctx.stderr('sched tick requires --once [--dry-run]'); return { exitCode: 2 }; }
  const dryRun = args.includes('--dry-run');
  const name=values.get('name');
  if ((action==='show'||action==='pause'||action==='resume'||action==='rm'||action==='upsert') && !name) {ctx.stderr(`sched ${action} requires --name`);return {exitCode:2};}
  const db=new Db();
  try {
    if(action==='tick') {
      const now = ctx.now?.() ?? new Date();
      const events = await readRawEvents(ctx.eventReader?.());
      const scopeGranted = hasStandingScope(events);
      const rows = await listScheduledJobs(db.pool);
      const due = dueScheduledJobs(rows as import('../../../../src/orchestration/scheduler/jobs.ts').ScheduledJob[], now);
      if (due.length === 0) return { exitCode: 0 }; // nothing due: no census or budget probe needed
      const scope = scopeGranted ? STANDING_SCOPE : undefined;
      const hasLunaJob = due.some((job) => job.provider === 'openai-codex' && job.model === 'gpt-6-luna');
      const codexBudget = hasLunaJob ? await readCodexBudget() : undefined;
      const listPanes = ctx.listPanes ?? listLivePanes;
      const [storeEvents, livePanes] = await Promise.all([readStoreEventsForAdmission(ctx.eventReader?.()), listPanes()]);
      const livePaneIds = new Set(livePanes.map((pane) => {
        const id = typeof pane.id === 'string' ? pane.id : pane.pane_id;
        if (typeof id !== 'string' || id.length === 0) throw new Error('LIVE_CENSUS_MALFORMED');
        return id;
      }));
      const census = occupiedLaunchSlots(storeEvents, { livePaneIds });
      const liveSchedulerSlots = census.slots.filter((slot) => slot.role === 'leaf' && slot.task_id?.startsWith('sched-'));
      const decisions = await executeScheduledTick({
        jobs: due,
        dryRun,
        evidenceFor: (job) => {
          const codex = job.provider === 'openai-codex' && job.model === 'gpt-6-luna';
          const jobLiveSlots = liveSchedulerSlots.filter((slot) => slot.task_id?.startsWith(`sched-${job.name}-`));
          return { now, scope, providerAvailable: codex ? codexBudget?.status === 'available' : true, providerBudgetEvidence: codex ? codexBudget?.status === 'available' ? `primary=${codexBudget.primaryUsedPercent}% secondary=${codexBudget.secondaryUsedPercent}%` : `UNKNOWN:${codexBudget?.reason ?? 'not_checked'}` : 'not_required', liveJobNames: jobLiveSlots.length ? new Set([job.name]) : new Set(), schedulerLeaves: liveSchedulerSlots.length, jobLeaves: new Map([[job.name, jobLiveSlots.length]]), ownerGo: new Set(), reviewClass: new Set() };
        },
        claim: async (job, decision, slot) => claimScheduledJobDecision(db.pool, job, decision.action, { reason: decision.reason, evidence: decision.evidence }, slot),
        spawn: async (job, taskId) => {
          const product = env.scheduler.productId;
          const workspace = env.herdr.workspaceId;
          const parentSession = env.scheduler.parentSession;
          if (!product || !workspace || !parentSession) return { admitted: false, evidence: 'missing scheduler spawn context (ZENER_SCHEDULER_PRODUCT_ID, HERDR_WORKSPACE_ID, ZENER_SCHEDULER_PARENT_SESSION)' };
          const out: string[] = []; const err: string[] = [];
          const result = await lifecycleSpawn({ ...ctx, argv: ['--task-id', taskId, '--agent-file', job.agent_file, '--task-card', job.task_card, '--parent-session', parentSession, '--product', product, '--workspace', workspace, '--provider', job.provider, '--model', job.model, ...(job.thinking ? ['--thinking', job.thinking] : []), '--launch-only'], stdout: (s) => out.push(s), stderr: (s) => err.push(s) });
          return { admitted: result.exitCode === 0, evidence: { exitCode: result.exitCode, stdout: out, stderr: err } };
        },
        record: async () => { /* The slot claim and decision event commit atomically before any spawn. */ },
      });
      for (const decision of decisions) ctx.stdout(JSON.stringify(decision));
      return { exitCode: 0 };
    }
    if(action==='upsert') {
      const cron=values.get('cron'); const interval=values.get('interval-ms');
      // The agent file is stored as an absolute path: ticks run from wherever the scheduler is started.
      const agentFileFlag=values.get('agent-file');
      if(!agentFileFlag){ctx.stderr('sched upsert requires --agent-file <AGENT.md>');return{exitCode:2};}
      const agentFile=path.resolve(ctx.cwd,agentFileFlag);
      if(!fs.existsSync(agentFile)||!fs.statSync(agentFile).isFile()){ctx.stderr(`sched upsert: --agent-file does not exist or is not a file: ${agentFileFlag}`);return{exitCode:2};}
      await upsertScheduledJob(db.pool,{name:name!,cron_expr:cron??null,interval_ms:interval===undefined?null:Number(interval),task_card:values.get('task-card')??'',agent_file:agentFile,provider:values.get('provider')??'',model:values.get('model')??'',thinking:values.get('thinking')??null,active_window:values.get('active-window')??null,max_parallel:values.has('max-parallel')?Number(values.get('max-parallel')):1,owner_gate:bools.has('owner-gate'),timezone:values.get('timezone')??'UTC',actor:values.get('actor')??'',idempotency_key:values.get('idempotency-key')??randomUUID()});
      ctx.stdout('scheduled job upserted'); return {exitCode:0};
    }
    if(action==='pause'||action==='resume'||action==='rm') { await mutateScheduledJob(db.pool,name!,action,values.get('actor')??'',values.get('idempotency-key')??randomUUID());ctx.stdout(`scheduled job ${action}d`);return {exitCode:0}; }
    const rows=await listScheduledJobs(db.pool,name);
    if(action==='show'&&!rows.length){ctx.stderr('SCHEDULED_JOB_NOT_FOUND');return{exitCode:3};}
    if(bools.has('json'))ctx.stdout(JSON.stringify(rows));
    else if(!rows.length)ctx.stdout('outcome=no_records reason=NO_RECORDS');
    else for(const j of rows)ctx.stdout(`name=${j.name} enabled=${j.enabled?'enabled':'disabled'} schedule=${j.cron_expr??`every ${j.interval_ms}ms`} agent_file=${j.agent_file} next_run=${j.next_run_at?.toISOString?.()??j.next_run_at??'UNKNOWN'} last_result=${j.last_result??'UNKNOWN'} owner_gate=${j.owner_gate}`);
    return {exitCode:0};
  } catch(error){ctx.stderr(`sched: ${error instanceof Error?error.message:'DATABASE_FAILURE'}`);return{exitCode:1};}
  finally {await db.close();}
}
