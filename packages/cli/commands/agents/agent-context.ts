// cli/commands/agents/agent-context.ts — `harness agents context --id <id>`:
// one run's recorded status plus its per-task lifecycle statuses. Read-only.
//
// `--id` resolves a run_id ONLY — the former registry's
// run-scoped agent_id alias resolution is gone (owner FINAL DECISION).
// Reads directly via src/gateway/reads/queries.ts + registry-query.ts (see
// agents.ts for the full rationale).

import type { Command } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import { readStoreEvents } from '../../../../src/gateway/reads/queries.ts';
import { getAgentContext } from './registry-query.ts';

export const VALUE_FLAGS = ['id'] as const;
export const BOOL_FLAGS = ['json'] as const;

function orNone(v: string | null): string {
  return v === null ? '(none recorded)' : v;
}

export const agentContext: Command = async (ctx) => {
  const p = parseFlags(ctx.argv, { value: [...VALUE_FLAGS], boolean: [...BOOL_FLAGS] });
  if ('error' in p) {
    ctx.stderr(`harness agent context: ${p.error}`);
    return { exitCode: 2 };
  }
  const f = p.parsed.flags;
  if (p.parsed.positionals[0] !== 'context') {
    ctx.stderr('harness agent: unknown subcommand (expected `harness agent context --id <id>`)');
    return { exitCode: 2 };
  }
  const id = f.get('id');
  if (typeof id !== 'string' || id.length === 0) {
    ctx.stderr('harness agent context: --id <id> is required (a run_id — this no longer resolves an agent_id alias)');
    return { exitCode: 2 };
  }
  const events = await readStoreEvents();
  const c = getAgentContext(events, id);
  if (c === undefined) {
    ctx.stderr(`harness agent context: no agent record resolves id '${id}' — ids resolve on run_id only`);
    return { exitCode: 2 };
  }
  if (f.has('json')) {
    ctx.stdout(JSON.stringify(c));
    return { exitCode: 0 };
  }
  ctx.stdout(`agent context for ${c.run_id}`);
  ctx.stdout(`  status: ${c.status === null ? '(no lifecycle event recorded)' : JSON.stringify(c.status)}`);
  ctx.stdout(`  status_as_of: ${orNone(c.status_as_of)}`);
  if (c.tasks.length === 0) {
    ctx.stdout('  tasks: none — no child lifecycle events are recorded for this run');
  } else {
    for (const t of c.tasks) {
      ctx.stdout(`  task ${t.task_id}: ${JSON.stringify(t.status)} (as_of ${t.status_as_of})`);
    }
  }
  return { exitCode: 0 };
};
