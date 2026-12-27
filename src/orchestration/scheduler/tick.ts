import type { ScheduledJob } from './jobs.ts';

export type TickDecision = {
  job: string;
  action: 'fire' | 'defer' | 'skip';
  reason: string;
  evidence: Record<string, unknown>;
};

export interface StandingScope {
  max_parallel: number;
  providers: readonly string[];
  models?: readonly string[];
  start_hour: number;
  end_hour: number;
  forbidden_anthropic_slots: readonly number[];
  claude_review_slot?: number;
}

export interface TickEvidence {
  now: Date;
  scope?: StandingScope;
  /** Normal admission's refusal reason, if admission was attempted. */
  admissionRefusal?: string;
  providerAvailable: boolean;
  providerBudgetEvidence?: string;
  liveJobNames: ReadonlySet<string>;
  schedulerLeaves: number;
  jobLeaves: ReadonlyMap<string, number>;
  ownerGo: ReadonlySet<string>;
  reviewClass: ReadonlySet<string>;
  localHour?: number;
}

/** Pure policy decision function. The caller owns persistence, admission and spawn. */
export function decideScheduledJob(job: ScheduledJob, evidence: TickEvidence): TickDecision {
  const ev = { at: evidence.now.toISOString(), provider: job.provider, model: job.model, ...(evidence.providerBudgetEvidence ? { provider_budget: evidence.providerBudgetEvidence } : {}) };
  const decide = (action: TickDecision['action'], reason: string): TickDecision => ({ job: job.name, action, reason, evidence: ev });
  const scope = evidence.scope;
  if (!scope) return decide('skip', 'no_standing_scope');
  const approvedRoute = (job.provider === 'openai-codex' && job.model === 'gpt-6-luna' && job.thinking === 'medium')
    || (job.provider === 'zai-coding-cn' && job.model === 'glm-5.3-flash' && job.thinking == null);
  if (!approvedRoute) return decide('skip', 'outside_standing_scope');
  const hour = evidence.localHour ?? evidence.now.getHours();
  if (hour < scope.start_hour || hour >= scope.end_hour) return decide('skip', 'quiet_hours');
  if (evidence.liveJobNames.has(job.name)) return decide('skip', 'idempotency_live_instance');
  if ((evidence.jobLeaves.get(job.name) ?? 0) >= (job.max_parallel ?? 1)) return decide('defer', 'job_parallel_cap');
  if (evidence.schedulerLeaves >= Math.min(4, scope.max_parallel)) return decide('defer', 'scheduler_parallel_cap');
  if (job.owner_gate && !evidence.ownerGo.has(job.name)) return decide('skip', 'owner_gate_no_go_after_last_fire');
  if (scope.forbidden_anthropic_slots.includes(Number(job.model.match(/slot[- ]?(\d+)/i)?.[1] ?? -1)) && job.provider === 'anthropic') return decide('skip', 'forbidden_anthropic_slot');
  if (job.provider === 'anthropic' && (scope.claude_review_slot == null || !evidence.reviewClass.has(job.name))) return decide('skip', 'claude_review_only');
  if (!scope.providers.includes(job.provider) || (scope.models && !scope.models.includes(job.model))) return decide('skip', 'outside_standing_scope');
  if (!evidence.providerAvailable) return decide('defer', 'provider_budget_unavailable');
  if (evidence.admissionRefusal) return decide(evidence.admissionRefusal.toLowerCase().includes('saturat') ? 'defer' : 'skip', `admission_${evidence.admissionRefusal}`);
  return decide('fire', 'eligible');
}

/** Select due enabled interval jobs; cron evaluation remains a caller-provided schedule concern. */
export async function executeScheduledTick(input: {
  jobs: readonly ScheduledJob[];
  evidenceFor: (job: ScheduledJob) => TickEvidence;
  dryRun: boolean;
  spawn: (job: ScheduledJob, taskId: string) => Promise<{ admitted: boolean; evidence?: unknown }>;
  claim?: (job: ScheduledJob, decision: TickDecision, slot: Date) => Promise<boolean>;
  record: (decision: TickDecision, evidence?: unknown) => Promise<void>;
}): Promise<TickDecision[]> {
  const decisions: TickDecision[] = [];
  for (const job of input.jobs) {
    const evidence = input.evidenceFor(job);
    let decision = decideScheduledJob(job, evidence);
    let spawnEvidence: unknown;
    if (!input.dryRun && input.claim && !await input.claim(job, decision, new Date(job.next_run_at!))) {
      decision = { ...decision, action: 'skip', reason: 'slot_already_claimed' };
    }
    if (decision.action === 'fire' && !input.dryRun) {
      const stamp = evidence.now.toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
      const taskId = `sched-${job.name}-${stamp}`;
      try {
        const result = await input.spawn(job, taskId);
        spawnEvidence = result.evidence;
        if (!result.admitted) decision = { ...decision, action: 'defer', reason: 'spawn_not_admitted' };
      } catch (error) {
        decision = { ...decision, action: 'defer', reason: `spawn_failed:${error instanceof Error ? error.message : 'UNKNOWN'}` };
      }
    }
    if (!input.dryRun) await input.record(decision, spawnEvidence);
    decisions.push(decision);
  }
  return decisions;
}

export function dueScheduledJobs(jobs: readonly ScheduledJob[], now: Date): ScheduledJob[] {
  return jobs.filter((job) => job.enabled !== false && job.next_run_at != null && new Date(job.next_run_at) <= now);
}
