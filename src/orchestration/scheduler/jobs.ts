import type { Pool } from 'pg';
import { env } from '#src/config/env.ts';
import { resolveRoute } from '#src/orchestration/dispatch/routing/policy.ts';

function qualified(table: string): string {
  const schema = env.db.storeSchema;
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error('INVALID_REGISTRY_SCHEMA');
  return `\"${schema}\".\"${table}\"`;
}

export type ScheduledJob = {
  name: string; cron_expr?: string | null; interval_ms?: number | null; task_card: string;
  /** Absolute path of the agent definition file (AGENT.md) the job's leaf is spawned with. */
  agent_file: string;
  provider: string; model: string; thinking?: string | null; active_window?: string | null;
  max_parallel?: number; owner_gate?: boolean; enabled?: boolean; next_run_at?: Date | string | null;
  idempotency_key?: string | null; timezone?: string; actor?: string;
};

const cronRanges = [[0,59],[0,23],[1,31],[1,12],[0,7]] as const;
function cronFieldValid(field: string, min: number, max: number): boolean {
  return field.split(',').every((part) => {
    const [base, stepText, extra] = part.split('/');
    if (extra !== undefined || (stepText !== undefined && (!/^\d+$/.test(stepText) || Number(stepText) < 1))) return false;
    const pieces = base === '*' ? ['*'] : base!.split('-');
    if (pieces.length > 2) return false;
    const nums = pieces.map((p) => p === '*' ? null : /^\d+$/.test(p) ? Number(p) : NaN);
    return nums.every((n) => n === null || (Number.isInteger(n) && n >= min && n <= max)) && (pieces.length !== 2 || (nums[0] !== null && nums[1] !== null && nums[0]! <= nums[1]!));
  });
}
export function validCron(expr: string): boolean {
  const fields = expr.trim().split(/\s+/);
  return fields.length === 5 && fields.every((f,i) => cronFieldValid(f, cronRanges[i]![0], cronRanges[i]![1]));
}
function cronMatches(expr: string, date: Date, timezone: string): boolean {
  const parts = expr.trim().split(/\s+/);
  const values = new Intl.DateTimeFormat('en-US', { timeZone: timezone, minute:'numeric',hour:'numeric',day:'numeric',month:'numeric',weekday:'short',hourCycle:'h23' }).formatToParts(date);
  const get = (t:string) => values.find(p=>p.type===t)?.value;
  const nums = [Number(get('minute')),Number(get('hour')),Number(get('day')),Number(get('month')),(['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].indexOf(get('weekday') ?? ''))];
  return parts.every((f,i) => cronFieldMatches(f,nums[i]!));
}
function cronFieldMatches(field:string, value:number):boolean {
  return field.split(',').some(part=>{ const [base,step]=part.split('/'); const stride=step ? Number(step):1; if(base==='*') return value%stride===0; if(base!.includes('-')) {const [a,b]=base!.split('-').map(Number); return value>=a!&&value<=b!&&(value-a!)%stride===0;} return Number(base)===value; });
}
export function nextScheduledRun(job: ScheduledJob, after = new Date()): Date {
  if (job.interval_ms != null) return new Date(after.getTime()+job.interval_ms);
  const timezone=job.timezone ?? 'UTC';
  const cursor=new Date(Math.floor(after.getTime()/60000)*60000+60000);
  for(let i=0;i<60*24*366*5;i++,cursor.setUTCMinutes(cursor.getUTCMinutes()+1)) if(cronMatches(job.cron_expr!,cursor,timezone)) return new Date(cursor);
  throw new Error('NO_CRON_OCCURRENCE_WITHIN_FIVE_YEARS');
}

export function validateScheduledJob(job: ScheduledJob): string | undefined {
  if (!!job.cron_expr === (job.interval_ms != null)) return 'exactly one of cron_expr and interval_ms is required';
  if (job.interval_ms != null && (!Number.isSafeInteger(job.interval_ms) || job.interval_ms <= 0)) return 'interval_ms must be a positive safe integer';
  if (job.cron_expr && !validCron(job.cron_expr)) return 'cron_expr must be a valid five-field cron expression';
  const approvedRoute = (job.provider === 'openai-codex' && job.model === 'gpt-6-luna' && job.thinking === 'medium')
    || (job.provider === 'zai-coding-cn' && job.model === 'glm-5.3-flash' && job.thinking == null);
  if (!approvedRoute || !resolveRoute({ provider: job.provider, model: job.model, thinking: job.thinking ?? undefined }).ok) return 'provider/model/thinking is not an allowed route';
  if (job.active_window != null && !/^(?:[01]\d|2[0-3]):[0-5]\d-(?:[01]\d|2[0-3]):[0-5]\d$/.test(job.active_window)) return 'active_window must use HH:MM-HH:MM';
  if (!job.name?.trim() || !job.task_card?.trim() || !job.agent_file?.trim() || !job.provider?.trim() || !job.model?.trim()) return 'name, task_card, agent_file, provider and model are required';
  if (job.max_parallel != null && (!Number.isInteger(job.max_parallel) || job.max_parallel < 1 || job.max_parallel > 4)) return 'max_parallel must be between 1 and 4';
  try { new Intl.DateTimeFormat('en', { timeZone: job.timezone ?? 'UTC' }); } catch { return 'timezone must be a valid IANA timezone'; }
  return undefined;
}

export async function upsertScheduledJob(pool: Pool, job: ScheduledJob): Promise<void> {
  if (!job.actor?.trim() || !job.idempotency_key?.trim()) throw new Error('actor and idempotency_key are required');
  const invalid = validateScheduledJob(job); if (invalid) throw new Error(invalid);
  const jobs = qualified('scheduler_jobs'); const events = qualified('scheduled_job_events');
  await pool.query('BEGIN');
  try {
    const nextRun = nextScheduledRun(job);
    await pool.query(`INSERT INTO ${jobs} (name,cron_expr,interval_ms,task_card,provider,model,thinking,active_window,max_parallel,owner_gate,enabled,next_run_at,idempotency_key,timezone,agent_file) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) ON CONFLICT(name) DO UPDATE SET cron_expr=EXCLUDED.cron_expr,interval_ms=EXCLUDED.interval_ms,task_card=EXCLUDED.task_card,agent_file=EXCLUDED.agent_file,provider=EXCLUDED.provider,model=EXCLUDED.model,thinking=EXCLUDED.thinking,active_window=EXCLUDED.active_window,max_parallel=EXCLUDED.max_parallel,owner_gate=EXCLUDED.owner_gate,enabled=EXCLUDED.enabled,next_run_at=EXCLUDED.next_run_at,idempotency_key=EXCLUDED.idempotency_key,timezone=EXCLUDED.timezone,updated_at=now()`, [job.name,job.cron_expr ?? null,job.interval_ms ?? null,job.task_card,job.provider,job.model,job.thinking ?? null,job.active_window ?? null,job.max_parallel ?? 1,job.owner_gate ?? false,job.enabled ?? true,nextRun,job.idempotency_key ?? null,job.timezone ?? 'UTC',job.agent_file]);
    await pool.query(`INSERT INTO ${events}(job_name,event_type,payload,actor,idempotency_key) VALUES($1,'scheduled_job_upserted',$2::jsonb,$3,$4)`, [job.name,JSON.stringify({...job,next_run_at:nextRun}),job.actor,job.idempotency_key]);
    await pool.query('COMMIT');
  } catch (error) { await pool.query('ROLLBACK'); throw error; }
}

export async function mutateScheduledJob(pool: Pool, name: string, action: 'pause'|'resume'|'rm', actor: string, idempotencyKey: string): Promise<void> {
  if (!actor.trim() || !idempotencyKey.trim()) throw new Error('actor and idempotency_key are required');
  const jobs=qualified('scheduler_jobs'); const events=qualified('scheduled_job_events');
  await pool.query('BEGIN');
  try {
    const prior=await pool.query(`SELECT 1 FROM ${events} WHERE idempotency_key=$1`,[idempotencyKey]);
    if (prior.rowCount) { await pool.query('COMMIT'); return; }
    const locked=await pool.query(`SELECT * FROM ${jobs} WHERE name=$1 FOR UPDATE`,[name]);
    if (!locked.rowCount) throw new Error('SCHEDULED_JOB_NOT_FOUND');
    const row=locked.rows[0]!;
    if(action==='rm') await pool.query(`UPDATE ${jobs} SET enabled=false,deleted_at=now(),updated_at=now() WHERE name=$1`,[name]);
    else {
      const enable=action==='resume';
      const next=enable ? nextScheduledRun({...row, cron_expr:row.cron_expr, interval_ms:row.interval_ms, timezone:row.timezone}) : row.next_run_at;
      await pool.query(`UPDATE ${jobs} SET enabled=$2,next_run_at=$3,updated_at=now() WHERE name=$1`,[name,enable,next]);
    }
    const snapshot=await pool.query(`SELECT * FROM ${jobs} WHERE name=$1`,[name]);
    const eventType=action==='rm'?'scheduled_job_removed':action==='pause'?'scheduled_job_paused':'scheduled_job_resumed';
    await pool.query(`INSERT INTO ${events}(job_name,event_type,payload,actor,idempotency_key) VALUES($1,$2,$3::jsonb,$4,$5)`,[name,eventType,JSON.stringify(snapshot.rows[0]),actor,idempotencyKey]);
    await pool.query('COMMIT');
  } catch(error) { await pool.query('ROLLBACK'); throw error; }
}

/** Atomically claims one scheduled slot and records its decision; repeated ticks lose the CAS. */
export async function claimScheduledJobDecision(pool: Pool, job: ScheduledJob, action: 'fire'|'defer'|'skip', payload: Record<string, unknown>, slot: Date): Promise<boolean> {
  const jobs = qualified('scheduler_jobs'); const events = qualified('scheduled_job_events');
  const slotKey = `${job.name}:${slot.toISOString()}`;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const advanced = await client.query(`UPDATE ${jobs} SET next_run_at=$3, last_run_at=$2, updated_at=now() WHERE name=$1 AND next_run_at=$2 AND enabled=true AND deleted_at IS NULL`, [job.name, slot, nextScheduledRun(job, slot)]);
    if (!advanced.rowCount) { await client.query('ROLLBACK'); return false; }
    const eventType = action === 'fire' ? 'scheduled_job_fired' : action === 'defer' ? 'scheduled_job_deferred' : 'scheduled_job_skipped';
    await client.query(`INSERT INTO ${events}(job_name,event_type,payload,actor,idempotency_key) VALUES($1,$2,$3::jsonb,'scheduler',$4)`, [job.name, eventType, JSON.stringify({ ...payload, scheduled_slot: slot.toISOString() }), slotKey]);
    await client.query('COMMIT');
    return true;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}

// The list is an event-derived projection: latest upsert minus any later removal.
export async function listScheduledJobs(pool: Pool, name?: string) {
  const jobs = qualified('scheduler_jobs'); const events = qualified('scheduled_job_events');
  const { rows } = await pool.query(`SELECT j.*, (SELECT e.payload->>'result' FROM ${events} e WHERE e.job_name=j.name AND e.payload ? 'result' ORDER BY e.event_id DESC LIMIT 1) AS last_result FROM ${jobs} j WHERE j.deleted_at IS NULL AND ($1::text IS NULL OR j.name=$1) ORDER BY j.name`, [name ?? null]);
  return rows;
}
