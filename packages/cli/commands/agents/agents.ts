// cli/commands/agents/agents.ts — `harness agents list`: list the recorded
// agent population, keyed on run_id. Read-only.
//
// reads committed events directly via
// src/gateway/reads/queries.ts (the same direct store-read seam status/stop
// already use) and derives one plain record per run_id in
// cli/commands/agents/registry-query.ts. The former derive/registry
// provenance-tagging system (RECORDED/DERIVED/REGISTERED/ABSENT tags, role/
// responsibility/capabilities, alias resolution) is gone by owner FINAL
// DECISION — losing that detail is accepted. Output is now a plain record:
// run_id, session_id, task_id, provider, model, thinking, status,
// status_as_of, last_event_at. Only provider/model/thinking are ever parsed
// out of a child_admitted argv (never the prompt prose or any other flag).

import type { Command } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import { readStoreEvents } from '../../../../src/gateway/reads/queries.ts';
import { listAgentRecords, type AgentRecord } from './registry-query.ts';

export const VALUE_FLAGS = ['status', 'role', 'task-id'] as const;
export const BOOL_FLAGS = ['json'] as const;

// S18-INERT-FLAGS: `--role` is still a recognized flag name (kept for
// discoverability/parity with the pre-reorg CLI) but is explicitly REFUSED,
// never silently accepted as a no-op — role/responsibility/capabilities were
// REGISTERED-only fields from the deleted agent_registered provenance
// system and have no honest replacement in a direct store query.
const ROLE_REFUSAL =
  'harness agents: --role is no longer supported — role was a REGISTERED-only field ' +
  'from the deleted agent_registered provenance system and has no replacement in a direct store query';

function orNone(v: string | null): string {
  return v === null ? '(none recorded)' : v;
}

export function renderRecord(r: AgentRecord): string[] {
  return [
    `  run_id: ${r.run_id}`,
    `  session_id: ${r.session_id}`,
    `  task_id: ${orNone(r.task_id)}`,
    `  provider: ${orNone(r.provider)}`,
    `  model: ${orNone(r.model)}`,
    `  thinking (observed argv): ${orNone(r.thinking)}`,
    `  status (as_of ${orNone(r.status_as_of)}): ${r.status === null ? '(no lifecycle event recorded)' : JSON.stringify(r.status)}`,
    `  last_event_at: ${r.last_event_at}`,
  ];
}

export const agents: Command = async (ctx) => {
  const p = parseFlags(ctx.argv, {
    value: [...VALUE_FLAGS],
    boolean: [...BOOL_FLAGS],
  });
  if ('error' in p) {
    ctx.stderr(`harness agents: ${p.error}`);
    return { exitCode: 2 };
  }
  const f = p.parsed.flags;
  if (f.has('role')) {
    ctx.stderr(ROLE_REFUSAL);
    return { exitCode: 2 };
  }
  const filter = {
    ...(typeof f.get('status') === 'string' ? { status: f.get('status') as string } : {}),
    ...(typeof f.get('task-id') === 'string' ? { task_id: f.get('task-id') as string } : {}),
  };
  const events = await readStoreEvents();
  const records = listAgentRecords(events, filter);
  if (f.has('json')) {
    ctx.stdout(JSON.stringify({ count: records.length, records }));
    return { exitCode: 0 };
  }
  if (records.length === 0) {
    ctx.stdout('no agent records found for the given filters (records are keyed on run_id; run_id is the only stable identity)');
    return { exitCode: 0 };
  }
  for (const r of records) {
    ctx.stdout('--- agent record ---');
    for (const line of renderRecord(r)) ctx.stdout(line);
  }
  ctx.stdout(`${records.length} record(s); status is the last RECORDED lifecycle event, not live process state`);
  return { exitCode: 0 };
};
