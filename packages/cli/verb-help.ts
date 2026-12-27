// cli/verb-help.ts — command-specific `--help`/`-h` metadata for every namespaced verb.
//
// SINGLE SOURCE OF TRUTH: each entry's `flags` field is the SAME exported
// flag-spec object (VALUE_FLAGS/BOOL_FLAGS, or a named `*_FLAG_SPEC` const)
// that the verb's own `parseFlags(...)` call uses to parse its argv. This
// file imports those objects rather than re-declaring flag lists, so a verb's
// help can never drift from what it actually accepts —
// cli/verb-help.test.ts asserts this equality for every registered verb.
//
// Schema selection is ENV-ONLY: ZENER_STORE_AUTHORITY,
// ZENER_STORE_SCHEMA, ZENER_TASKMGR_SCHEMA, ZENER_REGISTRY_SCHEMA. There is no
// --schema flag on any verb; STANDARD_ENV_NOTE documents this once and is
// reused by every entry that touches the Store/registry/taskmgr.

import { VALUE_FLAGS as RUN_VALUE_FLAGS, BOOL_FLAGS as RUN_BOOL_FLAGS } from './commands/lifecycle/run.ts';
import { VALUE_FLAGS as RETRY_VALUE_FLAGS, BOOL_FLAGS as RETRY_BOOL_FLAGS } from './commands/lifecycle/retry.ts';
import { STOP_FLAG_SPEC } from './commands/lifecycle/stop.ts';
import { VALUE_FLAGS as FAILOVER_VALUE_FLAGS, BOOL_FLAGS as FAILOVER_BOOL_FLAGS } from './commands/lifecycle/failover.ts';
import { CLOSE_FLAG_SPEC } from './commands/lifecycle/close.ts';
import { COMPLETE_FLAG_SPEC } from './commands/lifecycle/complete.ts';
import { VALUE_FLAGS as AMEND_CAP_VALUE_FLAGS, BOOL_FLAGS as AMEND_CAP_BOOL_FLAGS } from './commands/lifecycle/amend-lane-cap.ts';
import { VALUE_FLAGS as OEND_VALUE_FLAGS, BOOL_FLAGS as OEND_BOOL_FLAGS } from './commands/lifecycle/orchestrator-end.ts';
import { VALUE_FLAGS as VOID_ADM_VALUE_FLAGS, BOOL_FLAGS as VOID_ADM_BOOL_FLAGS } from './commands/lifecycle/void-admission.ts';
import { VALUE_FLAGS as START_HARNESS_VALUE_FLAGS, BOOL_FLAGS as START_HARNESS_BOOL_FLAGS } from './commands/lifecycle/start-harness.ts';
import { VALUE_FLAGS as CLAIM_RELEASE_VALUE_FLAGS, BOOL_FLAGS as CLAIM_RELEASE_BOOL_FLAGS } from './commands/lifecycle/claim-release-command.ts';
import { RELEASE_FAILED_PANE_FLAG_SPEC } from './commands/lifecycle/release-failed-pane.ts';

import { STATUS_FLAG_SPEC } from './commands/observe/status.ts';
import { VALUE_FLAGS as LOGS_VALUE_FLAGS, BOOL_FLAGS as LOGS_BOOL_FLAGS } from './commands/observe/logs.ts';
import { REPORT_FLAG_SPEC } from './commands/observe/report.ts';
import { METRICS_FLAG_SPEC } from './commands/observe/metrics.ts';
import { USAGE_FLAG_SPEC } from './commands/observe/usage.ts';
import { VALUE_FLAGS as DECISIONS_VALUE_FLAGS } from './commands/observe/decisions.ts';
import { VALUE_FLAGS as CENSUS_VALUE_FLAGS, BOOL_FLAGS as CENSUS_BOOL_FLAGS } from './commands/observe/census.ts';
import { VALUE_FLAGS as DASHBOARD_VALUE_FLAGS, BOOL_FLAGS as DASHBOARD_BOOL_FLAGS } from './commands/observe/dashboard.ts';
import { EXECUTIONS_FLAG_SPEC } from './commands/observe/executions.ts';

import { VALUE_FLAGS as AGENTS_VALUE_FLAGS, BOOL_FLAGS as AGENTS_BOOL_FLAGS } from './commands/agents/agents.ts';
import { VALUE_FLAGS as AGENT_CONTEXT_VALUE_FLAGS, BOOL_FLAGS as AGENT_CONTEXT_BOOL_FLAGS } from './commands/agents/agent-context.ts';
import { VALUES as LEAF_REPORT_VALUES } from './commands/agents/leaf-report.ts';
import { BIND_SESSION_FLAG_SPEC } from './commands/agents/bind-session.ts';
import { VALUES as PROJECTOR_VALUES, BOOLS as PROJECTOR_BOOLS } from './commands/agents/projector.ts';

import { WAVE_FLAG_SPEC } from './commands/planning/wave.ts';
import { TASK_CARD_LINT_FLAG_SPEC } from './commands/planning/task-card-lint.ts';
import { VALUE_FLAGS as DECIDE_VALUE_FLAGS, BOOL_FLAGS as DECIDE_BOOL_FLAGS } from './commands/planning/decide.ts';
import { VALUE_FLAGS as INTEGRITY_VALUE_FLAGS, BOOL_FLAGS as INTEGRITY_BOOL_FLAGS } from './commands/planning/integrity.ts';
import { TASKMGR_FLAG_SPEC } from './commands/planning/taskmgr.ts';

import { VALUES as MESSAGE_VALUES } from './commands/comms/message.ts';
import { VALUES as PRINCIPAL_VALUES } from './commands/comms/principal.ts';

import { CONFIG_SET_FLAG_SPEC } from './commands/admin/config.ts';
import { VALUE_FLAGS as VERIFY_VALUE_FLAGS, BOOL_FLAGS as VERIFY_BOOL_FLAGS } from './commands/admin/verify.ts';
import { DISPOSABLE_BOOTSTRAP_FLAG_SPEC, DISPOSABLE_TEARDOWN_FLAG_SPEC } from './commands/admin/disposable-bootstrap.ts';

import { VALUES as OBSERVER_START_VALUES, BOOLEANS as OBSERVER_START_BOOLEANS } from './commands/observer/start.ts';
import { VALUES as OBSERVER_STATUS_VALUES, BOOLEANS as OBSERVER_STATUS_BOOLEANS } from './commands/observer/status.ts';

export interface FlagSpec {
  value: readonly string[];
  boolean: readonly string[];
}

export interface VerbHelp {
  summary: string;
  flags: FlagSpec;
  required?: readonly string[];
  example: string;
  /** Extra verb-specific exit-code note appended after the standard 0/1/2/3 line. */
  exitNote?: string;
  /** Set false for verbs that never touch the Store/registry (no env note printed). */
  usesStore?: boolean;
}

export const STANDARD_ENV_NOTE =
  'Schema selection is ENV-ONLY (no --schema flag): ZENER_STORE_AUTHORITY, ' +
  'ZENER_STORE_SCHEMA, ZENER_TASKMGR_SCHEMA, ZENER_REGISTRY_SCHEMA.';

export const STANDARD_EXIT_LINE =
  'Exit codes: 0 ok · 1 operational failure · 2 usage/validation error · 3 policy refusal';

type HelpTable = Record<string, Record<string, VerbHelp>>;

const TASKMGR_KIND_HELP = (kind: string): VerbHelp => ({
  summary: `${kind} hierarchy entity: create | list | show | amend${kind === 'project' ? ' | delete' : ''} | transition | cancel | uncancel (task only) | events | dependency`,
  flags: TASKMGR_FLAG_SPEC,
  example: kind === 'product'
    ? 'node cli/harness.ts planning product create --actor <you> --name <name> --repository-path <path>'
    : kind === 'project'
      ? 'node cli/harness.ts planning project delete --project-id <id> --actor <you>'
      : `node cli/harness.ts planning ${kind} list --product-id <product-id>`,
  exitNote: `harness planning ${kind} <create|list|show|amend${kind === 'project' ? '|delete' : ''}|transition|cancel|uncancel|events|dependency> --help shows this same text for every action; flags accepted are the shared taskmgr flag set above (not every flag applies to every action).${kind === 'project' ? ' Project delete sets deletedAt and hides the project without removing it.' : ''}`,
});

// A FUNCTION, not a top-level const — same live-circular-import hazard
// cli/harness.ts's own namespaces() documents (this module is imported BY
// harness.ts, and every command file above imports `parseFlags` back FROM
// harness.ts). A top-level const built eagerly from the imported flag-spec
// bindings would read some of them before their module finished
// initializing under Jest's ESM loader, whenever a test imports a command
// file directly (e.g. cli/commands/observe/metrics.test.ts -> metrics.ts ->
// harness.ts -> verb-help.ts -> metrics.ts, still mid-init). Evaluated
// fresh on every call instead, exactly like namespaces().
function verbHelp(): HelpTable {
  return {
  lifecycle: {
    spawn: {
      summary: 'the only production leaf-launch path (--launch-only for launch without scheduler completion)',
      flags: { value: RUN_VALUE_FLAGS, boolean: RUN_BOOL_FLAGS },
      required: ['task-id', 'agent-file', 'task-card', 'parent-session', 'workspace', 'product'],
      example: 'node cli/harness.ts lifecycle spawn --task-id T-1 --agent-file ./AGENT.md --task-card ./card.md --parent-session S-1 --workspace w1 --product P-1',
    },
    retry: {
      summary: 'retry a failed task (see docs/operating.md)',
      flags: { value: RETRY_VALUE_FLAGS, boolean: RETRY_BOOL_FLAGS },
      required: ['task-id'],
      example: 'node cli/harness.ts lifecycle retry --task-id T-1',
    },
    failover: {
      summary: 'provider-limit failover: re-spawn a stalled leaf on its explicit fallback route (--task-id T | --scan | --route-for p/m)',
      flags: { value: FAILOVER_VALUE_FLAGS, boolean: FAILOVER_BOOL_FLAGS },
      example: 'node cli/harness.ts lifecycle failover --scan --parent-run ORCH-1 --dry-run',
      exitNote: 'fallback only via the policy.ts FALLBACK_TABLE (never security/payments on GLM); each use records a route_failover Store event.',
    },
    stop: {
      summary: 'best-effort stop of in-flight wave panes',
      flags: STOP_FLAG_SPEC,
      example: 'node cli/harness.ts lifecycle stop --run-id R-1',
    },
    close: {
      summary: "close a verified task's tab (--task-id, --protect <csv>)",
      flags: CLOSE_FLAG_SPEC,
      example: 'node cli/harness.ts lifecycle close --task-id T-1',
      exitNote: 'refuses (exit 3) an ambiguous multi-run selector, a non-verified state, or a protected tab; --dry-run and --follow are refused (exit 2), never silently ignored.',
    },
    complete: {
      summary: 'record a child completion from real intercom evidence (never an assertion)',
      flags: COMPLETE_FLAG_SPEC,
      required: ['task-id'],
      example: 'node cli/harness.ts lifecycle complete --task-id T-1 --evidence leaf-report:<report_id>',
      exitNote: 'refuses (exit 3) a started/running/admitted task without a checked leaf-report (--evidence leaf-report:<id> or --accept-leaf-report); the only exception is admitted + --evidence COMPLETED_WITHOUT_OBSERVED_START (no start observed).',
    },
    'orchestrator-end': {
      summary: 'record forward-only orchestrator termination (--run-id, --evidence)',
      flags: { value: OEND_VALUE_FLAGS, boolean: OEND_BOOL_FLAGS },
      required: ['run-id', 'evidence'],
      example: 'node cli/harness.ts lifecycle orchestrator-end --run-id R-1 --evidence "clean shutdown"',
    },
    'amend-lane-cap': {
      summary: "owner raises/lowers a live orchestrator's lane cap without a restart (--run-id, --lane-cap 1..18 and/or --provider-lane-cap 1..18 [default 7], --as owner)",
      flags: { value: AMEND_CAP_VALUE_FLAGS, boolean: AMEND_CAP_BOOL_FLAGS },
      required: ['run-id'],
      example: 'node cli/harness.ts lifecycle amend-lane-cap --run-id R-1 --lane-cap 10 --as owner',
    },
    'void-admission': {
      summary: 'void one unbacked admission by exact --run-id',
      flags: { value: VOID_ADM_VALUE_FLAGS, boolean: VOID_ADM_BOOL_FLAGS },
      required: ['run-id', 'decision-id'],
      example: 'node cli/harness.ts lifecycle void-admission --run-id R-1 --decision-id D-1',
    },
    'start-harness': {
      summary: 'admit and launch the pinned in-loop orchestrator',
      flags: { value: START_HARNESS_VALUE_FLAGS, boolean: START_HARNESS_BOOL_FLAGS },
      required: ['task-id', 'agent-file', 'task-card'],
      example: 'node cli/harness.ts lifecycle start-harness --task-id T-1 --agent-file ./orchestrator/AGENT.md --task-card ./directive.md',
    },
    'void-leaf-admission': {
      summary: 'void one unbacked LEAF admission (--run-id, --pane-id, --decision-id; orphans of a dead orchestrator: add --as owner)',
      flags: { value: CLAIM_RELEASE_VALUE_FLAGS, boolean: CLAIM_RELEASE_BOOL_FLAGS },
      required: ['run-id', 'pane-id', 'decision-id'],
      example: 'node cli/harness.ts lifecycle void-leaf-admission --run-id R-1 --pane-id w1:p1 --decision-id D-1',
    },
    'reclaim-record': {
      summary: "record pane_reclaimed for an ended run's absent pane (--run-id, --pane-id, --decision-id)",
      flags: { value: CLAIM_RELEASE_VALUE_FLAGS, boolean: CLAIM_RELEASE_BOOL_FLAGS },
      required: ['run-id', 'pane-id', 'decision-id'],
      example: 'node cli/harness.ts lifecycle reclaim-record --run-id R-1 --pane-id w1:p1 --decision-id D-1',
    },
    'release-failed-pane': {
      summary: 'release pane for an already-terminal failed leaf run',
      flags: RELEASE_FAILED_PANE_FLAG_SPEC,
      required: ['run-id', 'pane-id'],
      example: 'node cli/harness.ts lifecycle release-failed-pane --run-id R-1 --pane-id w1:p1 --orchestrator-run ORCH-1 --decision-id D-1',
    },
  },
  observe: {
    status: {
      summary: 'show task state(s) from the store (--task-id optional)',
      flags: STATUS_FLAG_SPEC,
      example: 'node cli/harness.ts observe status --task-id T-1',
    },
    logs: {
      summary: 'read recorded events (see docs/operating.md)',
      flags: { value: LOGS_VALUE_FLAGS, boolean: LOGS_BOOL_FLAGS },
      example: 'node cli/harness.ts observe logs --task-id T-1',
    },
    report: {
      summary: 'render the recorded session accountability report',
      flags: REPORT_FLAG_SPEC,
      example: 'node cli/harness.ts observe report --json',
    },
    metrics: {
      summary: 'summarize delivery-loop health from recorded events',
      flags: METRICS_FLAG_SPEC,
      example: 'node cli/harness.ts observe metrics',
    },
    usage: {
      summary: 'aggregate recorded usage and evaluate budget guardrails',
      flags: USAGE_FLAG_SPEC,
      example: 'node cli/harness.ts observe usage --task-id T-1 --summary',
    },
    decisions: {
      summary: 'show persisted planner decisions and reason codes',
      flags: { value: DECISIONS_VALUE_FLAGS, boolean: ['json'] },
      example: 'node cli/harness.ts observe decisions --task-id T-1',
    },
    census: {
      summary: 'reconcile live panes against admitted panes (exit 3 on OUT_OF_BAND)',
      flags: { value: CENSUS_VALUE_FLAGS, boolean: CENSUS_BOOL_FLAGS },
      example: 'node cli/harness.ts observe census',
      exitNote: 'exits 3 when OUT_OF_BAND panes are found.',
    },
    dashboard: {
      summary: 'hand-rolled ANSI TUI over the Store (--interval-ms, --once, --tab)',
      flags: { value: DASHBOARD_VALUE_FLAGS, boolean: DASHBOARD_BOOL_FLAGS },
      example: 'node cli/harness.ts observe dashboard --once',
    },
    executions: {
      summary: 'runs of an agent DEFINITION, projected from child-lifecycle events (--task-id, --state optional; runs a synchronous projector catch-up first)',
      flags: EXECUTIONS_FLAG_SPEC,
      example: 'node cli/harness.ts observe executions --task-id T-1',
    },
  },
  agents: {
    list: {
      summary: 'list recorded agents (keyed on run_id; read-only)',
      flags: { value: AGENTS_VALUE_FLAGS, boolean: AGENTS_BOOL_FLAGS },
      example: 'node cli/harness.ts agents list --status running',
    },
    context: {
      summary: 'one agent\'s context: agents context --id <id> (read-only)',
      flags: { value: AGENT_CONTEXT_VALUE_FLAGS, boolean: AGENT_CONTEXT_BOOL_FLAGS },
      required: ['id'],
      example: 'node cli/harness.ts agents context --id R-1',
    },
    'leaf-report': {
      summary: 'file a durable leaf completion report (write-before-deliver; broker-independent). modes: send (default) | poll | wait (blocking poll, one process, backoff) | consume | list',
      flags: { value: LEAF_REPORT_VALUES, boolean: ['json'] },
      required: ['run-id', 'task-id', 'text'],
      example: 'node cli/harness.ts agents leaf-report --run-id R-1 --task-id T-1 --text "done"',
    },
    'bind-session': {
      summary: 'self-report the current Pi session for an admitted run',
      flags: BIND_SESSION_FLAG_SPEC,
      required: ['run-id', 'pi-session-id'],
      example: 'node cli/harness.ts agents bind-session --run-id R-1 --pi-session-id S-1',
    },
    projector: {
      summary: 'catch up the agent-executions projector once or on an interval',
      flags: { value: PROJECTOR_VALUES, boolean: PROJECTOR_BOOLS },
      example: 'node cli/harness.ts agents projector --once',
    },
  },
  planning: {
    wave: {
      summary: "schedule a taskmgr product's dependency-aware task graph",
      flags: WAVE_FLAG_SPEC,
      required: ['product', 'parent-session', 'agent-file'],
      example: 'node cli/harness.ts planning wave --product P-1 --parent-session S-1 --agent-file ./leaf/AGENT.md --registry /dev/null',
      exitNote: 'no exit 3 on this verb: 0 ok · 1 operational failure/failed tasks/recovery refusal · 2 usage.',
    },
    'task-card-lint': {
      summary: 'lint agent-facing task cards (READ-ONLY): --path <file-or-dir> (required), --min-severity note|major|blocker, --json',
      flags: TASK_CARD_LINT_FLAG_SPEC,
      required: ['path'],
      example: 'node cli/harness.ts planning task-card-lint --path docs',
      exitNote: 'findings name file:line + rule id; exit 3 on BLOCKER/MAJOR (refuse), 0 NOTE-only, 2 usage.',
      usesStore: false,
    },
    decide: {
      summary: 'record an explicit decision (US-014-E) into an admitted run',
      flags: { value: DECIDE_VALUE_FLAGS, boolean: DECIDE_BOOL_FLAGS },
      required: ['run-id', 'task-id', 'decision-id', 'type', 'summary', 'chosen'],
      example: 'node cli/harness.ts planning decide --run-id R-1 --task-id T-1 --decision-id D-1 --type note --summary "picked X" --chosen X',
    },
    integrity: {
      summary: "record one named integrity_condition into a run's shard",
      flags: { value: INTEGRITY_VALUE_FLAGS, boolean: INTEGRITY_BOOL_FLAGS },
      required: ['run-id', 'task-id', 'condition'],
      example: 'node cli/harness.ts planning integrity --run-id R-1 --task-id T-1 --condition phantom_admission',
    },
    product: TASKMGR_KIND_HELP('product'),
    project: TASKMGR_KIND_HELP('project'),
    prd: TASKMGR_KIND_HELP('prd'),
    epic: TASKMGR_KIND_HELP('epic'),
    story: TASKMGR_KIND_HELP('story'),
    task: TASKMGR_KIND_HELP('task'),
  },
  comms: {
    message: {
      summary: 'send/read/ack durable operator mailbox messages',
      flags: { value: MESSAGE_VALUES, boolean: ['json'] },
      example: 'node cli/harness.ts comms message --run-id R-1 --target operator --text "hi"',
    },
    principal: {
      summary: 'enroll a sender credential: principal enroll --principal owner|operator:<name> (first owner = trust-on-first-use, recorded)',
      flags: { value: PRINCIPAL_VALUES, boolean: ['json'] },
      required: ['principal'],
      example: 'node cli/harness.ts comms principal enroll --principal owner',
    },
  },
  admin: {
    config: {
      summary: 'persist one environment setting: --key <NAME> --value <VALUE>',
      flags: CONFIG_SET_FLAG_SPEC,
      required: ['key', 'value'],
      example: 'node cli/harness.ts admin config set --key ZENER_STORE_SCHEMA --value my_schema',
      usesStore: false,
    },
    verify: {
      summary: 'verify admission / run test command (see docs/operating.md)',
      flags: { value: VERIFY_VALUE_FLAGS, boolean: VERIFY_BOOL_FLAGS },
      example: 'node cli/harness.ts admin verify --task-id T-1',
    },
    'disposable-bootstrap': {
      summary: 'create a disposable, migration-backed schema; prints the ZENER_*_SCHEMA exports that select it',
      flags: DISPOSABLE_BOOTSTRAP_FLAG_SPEC,
      required: ['name'],
      example: 'node cli/harness.ts admin disposable-bootstrap --name dogfood-1234',
      exitNote: 'does not create a product or a Herdr workspace: create the product with `planning product create` against the printed schema, and pass an existing workspace to `planning wave`.',
    },
    'disposable-teardown': {
      summary: 'drop a disposable schema created by disposable-bootstrap',
      flags: DISPOSABLE_TEARDOWN_FLAG_SPEC,
      required: ['schema'],
      example: 'node cli/harness.ts admin disposable-teardown --schema zener_disposable_demo_x',
    },
  },
  observer: {
    start: {
      summary: 'run the external mailbox-waker loop: follow mode (default, auto-follows the newest admitted+assigned orchestrator run every tick) or pinned mode with --run-id <id> (debugging, locks onto one run) [--interval-ms <ms>] [--config <path>]',
      flags: { value: OBSERVER_START_VALUES, boolean: OBSERVER_START_BOOLEANS },
      example: 'node cli/harness.ts observer start   # follow mode\nnode cli/harness.ts observer start --run-id R-1   # pinned mode (debugging)',
    },
    status: {
      summary: 'read-only: instance running, last observation, recent observations (--run-id <id> to scope)',
      flags: { value: OBSERVER_STATUS_VALUES, boolean: OBSERVER_STATUS_BOOLEANS },
      example: 'node cli/harness.ts observer status --run-id R-1',
    },
  },
  };
}

export function renderVerbHelp(group: string, verb: string): string | undefined {
  const help = verbHelp()[group]?.[verb];
  if (help === undefined) return undefined;
  const lines: string[] = [];
  lines.push(`harness ${group} ${verb} — ${help.summary}`);
  lines.push('');
  lines.push(`Usage: node cli/harness.ts ${group} ${verb} [flags]`);
  lines.push('');
  const required = new Set(help.required ?? []);
  if (help.flags.value.length > 0) {
    lines.push('Flags (value):');
    for (const name of help.flags.value) {
      lines.push(`  --${name}${required.has(name) ? ' (required)' : ''}`);
    }
  }
  if (help.flags.boolean.length > 0) {
    lines.push('Flags (boolean):');
    for (const name of help.flags.boolean) {
      lines.push(`  --${name}`);
    }
  }
  lines.push('');
  if (help.usesStore !== false) {
    lines.push(STANDARD_ENV_NOTE);
    lines.push('');
  }
  lines.push(STANDARD_EXIT_LINE + (help.exitNote !== undefined ? `\n${help.exitNote}` : ''));
  lines.push('');
  lines.push('Example:');
  lines.push(`  ${help.example}`);
  return lines.join('\n');
}

export function renderGroupHelp(group: string, verbs: readonly string[]): string {
  const table = verbHelp()[group] ?? {};
  const lines: string[] = [`harness ${group} — namespaced commands`, '', 'Verbs:'];
  for (const verb of verbs) {
    const summary = table[verb]?.summary ?? '';
    lines.push(`  ${verb.padEnd(22)} ${summary}`);
  }
  lines.push('');
  lines.push(`Run 'node cli/harness.ts ${group} <verb> --help' for verb-specific flags and an example.`);
  return lines.join('\n');
}
