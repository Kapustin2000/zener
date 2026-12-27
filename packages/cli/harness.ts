// cli/harness.ts — entry point: arg parsing + dispatch.
// Run as: node cli/harness.ts <command> [flags]
// Dependency-free, hand-rolled parsing. Erasable types only.
//
// Exit codes (uniform): 0 ok · 1 operational failure · 2 usage/validation
// error · 3 policy refusal.

import { pathToFileURL } from 'node:url';
import { redactSensitiveEnvValues } from './redact-sensitive-env.ts';
import path from 'node:path';
import { homedir } from 'node:os';
import { CENSUS_EVENT_TYPES, LEAF_REPORT_EVENT_TYPES } from './census-event-types.ts';
import type { CommandContext, CommandResult } from './context.ts';
import { env, inheritedEnv, loadEnv } from '../../src/config/env.ts';
import { composeEvidenceStore, StoreAuthorityError, type EvidenceStore } from '../../src/store/store-authority.ts';


// command modules are loaded lazily, only the one the invocation dispatches to
// (cold start / RSS: a `comms message list` no longer pays for the whole lifecycle/observe graph).
// Also keeps the circular `parseFlags` import from command files harmless: nothing is evaluated at import time.
function lazy(load: () => Promise<Record<string, unknown>>, name: string): import('./context.ts').Command {
  return async (ctx: CommandContext): Promise<CommandResult> => {
    const mod = await load();
    return (mod[name] as import('./context.ts').Command)(ctx);
  };
}

const taskmgr = lazy(() => import('./commands/planning/taskmgr.ts'), 'taskmgr');

const emitStdout = (text: string): void => { process.stdout.write(redactSensitiveEnvValues(text) + '\n'); };
const emitStderr = (text: string): void => { process.stderr.write(redactSensitiveEnvValues(text) + '\n'); };
const safeOutput = (write: ((text: string) => void) | undefined, fallback: (text: string) => void) =>
  (text: string): void => (write ?? fallback)(redactSensitiveEnvValues(text));

export const USAGE = `harness — orchestration CLI

Usage: node cli/harness.ts <namespace> <command> [flags]

Namespaced commands (canonical — cli/commands/<namespace>/):

  lifecycle
    spawn            the only production leaf-launch path (--launch-only for launch without scheduler completion)
    retry            retry a failed task (see docs/operating.md)
    stop             best-effort stop of in-flight wave panes
    failover         re-spawn a provider-limited leaf on its explicit fallback route (--task-id | --scan | --route-for)
    close            close a verified task's tab (--task-id, --protect <csv>)
    complete         record a child completion from real intercom evidence (never an assertion)
    orchestrator-end record forward-only orchestrator termination (--run-id, --evidence)
    amend-lane-cap   owner raises/lowers a live orchestrator's lane cap (--run-id, --lane-cap and/or --provider-lane-cap 1..18, --as owner)
    void-admission   void one unbacked admission by exact --run-id
    void-leaf-admission void one unbacked LEAF admission (--run-id, --pane-id, --decision-id)
    reclaim-record   record pane_reclaimed for an ended run's absent pane (--run-id, --pane-id, --decision-id)
    release-failed-pane release pane owned by an already-terminal failed leaf run
    start-harness    admit and launch the pinned in-loop orchestrator

  observe (read-only)
    status     show task state(s) from the store (--task-id optional)
    logs       read recorded events (see docs/operating.md)
    report     render the recorded session accountability report
    metrics    summarize delivery-loop health from recorded events
    analytics-export  export engine analytics views to CSV+Parquet under ~/.zener/analytics/<day>/ (--day YYYY-MM-DD, --out-dir)
    archive-events    archive old event_stream rows to daily Parquet + SHA-256 manifests (--days N, default 7)
    usage      aggregate recorded usage and evaluate budget guardrails
    decisions  show persisted planner decisions and reason codes
    census     reconcile live panes against admitted panes (exit 3 on OUT_OF_BAND)
    dashboard  hand-rolled ANSI TUI over the Store (--interval-ms, --once, --tab)
    snapshot   read-only state snapshot for Zener UIs, JSON (--json, --out FILE, --decisions FILE; no event_stream)
    task       on-demand detail of ONE task for Zener UIs: Markdown card + task_state_events history + dependency graph (--task-id ID --json)
    executions runs of an agent DEFINITION, projected from child-lifecycle events
               (--task-id, --state optional; runs a synchronous projector catch-up first)

  agents
    list             list recorded agents (keyed on run_id; read-only)
    context          one agent's context: agents context --id <id> (read-only)
    leaf-report      file a durable leaf completion report (write-before-deliver; broker-independent)
                     modes: send (default) | poll | consume | list
                     one-liner: agents leaf-report --run-id <id> --task-id <id> --text <text>
                     orchestrator poll: agents leaf-report poll --run-id <id>
                     orchestrator wait (one blocking process, backoff): agents leaf-report wait --run-id <id> [--all] [--timeout-s N]
                     mark consumed: agents leaf-report consume --run-id <id> --report-id <id>
    bind-session     self-report the current Pi session for an admitted run

  planning
    wave               schedule a taskmgr product's dependency-aware task graph
    task-card-lint     lint agent-facing task cards (READ-ONLY): --path <file-or-dir>
                       (required), --min-severity note|major|blocker, --json;
                       findings name file:line + rule id; exit 3 on BLOCKER/MAJOR (refuse),
                       0 NOTE-only, 2 usage
    decide             record an explicit decision (US-014-E) into an admitted run
    integrity          record one named integrity_condition into a run's shard
    product/project/prd/epic/story/task  task-manager hierarchy verbs

  comms
    message         send/read/ack durable operator mailbox messages (sender = verified credential)
    principal       enroll the owner / operator:<name> sender credential (principal enroll)

  admin
    config set            persist one environment setting: --key <NAME> --value <VALUE>
    verify                verify admission / run test command (see docs/operating.md)
    disposable-bootstrap  create a disposable, migration-backed schema
                          (--name <tag>); prints ZENER_*_SCHEMA exports
    disposable-teardown   drop a disposable schema (--schema <name>)

  sched
    list | show --name N      list scheduled jobs / show one
    upsert --name N (--cron '<5 fields>' | --interval-ms MS) --task-card P --agent-file AGENT.md
           --provider P --model M [--thinking T] [--active-window HH:MM-HH:MM] [--max-parallel 1..4]
           [--timezone IANA] [--owner-gate] --actor A
    pause | resume | rm --name N --actor A
    tick --once [--dry-run]   decide and launch due jobs (run it from cron/launchd)

  observer
    start   run the external mailbox-waker loop: --run-id <id> [--interval-ms <ms>] [--config <path>]
    status  read-only: instance running, last observation, recent observations (--run-id <id> to scope)

Global flags:
  --registry <path> compatibility flag: REQUIRED alongside --product, but the path
                   is NEVER READ. The Product registry is Postgres-only
                   (product_registry); var/registry/ was deleted 2026-09-21.
  --json           machine-readable output
  --help           this text

Exit codes: 0 ok · 1 operational failure · 2 usage error · 3 policy refusal
`;

type CommandTable = Record<string, import('./context.ts').Command>;

// The one existing subverb-shaped precedent (product/project/prd/epic/story/task
// all routing into taskmgr.ts, which parses the real action from ctx.argv[0]
// itself). Stage B's namespace groups below reuse this exact shape — see
// cli/README.md "The dispatcher" / "Stage B: namespace verbs".
function hierarchy(kind: string): import('./context.ts').Command {
  return async (ctx: CommandContext): Promise<CommandResult> => taskmgr({ ...ctx, argv: [kind, ...ctx.argv] });
}

// Same shape as hierarchy(kind), generalized to a fixed literal token instead
// of a taskmgr "kind" — agent-context.ts still requires its own
// `positionals[0] === 'context'`, so the new namespaced form re-supplies that
// token instead of changing the leaf command's own parsing.
function withLeadingToken(token: string, cmd: import('./context.ts').Command): import('./context.ts').Command {
  return async (ctx: CommandContext): Promise<CommandResult> => cmd({ ...ctx, argv: [token, ...ctx.argv] });
}

// One dispatcher per namespace group: ctx.argv[0] is the subverb, stripped
// before delegating — the same "one dispatcher entry, argv parsing happens
// downstream" shape as hierarchy(kind) above, generalized to more than one
// downstream target per group (hierarchy(kind) always targets the single
// taskmgr()). Not a new mechanism, just hierarchy(kind) with a lookup table
// instead of one fixed function.
function group(name: string, subcommands: CommandTable): import('./context.ts').Command {
  const names = Object.keys(subcommands);
  return async (ctx: CommandContext): Promise<CommandResult> => {
    const [sub, ...subArgv] = ctx.argv;
    // Group-level help: `harness <group> --help` / `-h` (or no subverb at
    // all lists verbs too, but keeps its historical exit 2 for a bare
    // group name — only an explicit --help/-h exits 0).
    if (sub === '--help' || sub === '-h') {
      const { renderGroupHelp } = await import('./verb-help.ts');
      ctx.stdout(renderGroupHelp(name, names));
      return { exitCode: 0 };
    }
    const target = sub === undefined ? undefined : subcommands[sub];
    if (target === undefined) {
      ctx.stderr(`harness ${name}: unknown subcommand '${sub ?? ''}' (expected one of: ${names.join(', ')})`);
      return { exitCode: 2 };
    }
    // Verb-specific help: `harness <group> <verb> --help` / `-h` anywhere in
    // the verb's own argv. No side effects — rendered from the SAME flag
    // spec the verb's own parseFlags(...) call uses (cli/verb-help.ts),
    // never by invoking the verb itself.
    if (subArgv.includes('--help') || subArgv.includes('-h')) {
      const { renderGroupHelp, renderVerbHelp } = await import('./verb-help.ts');
      const rendered = renderVerbHelp(name, sub!);
      ctx.stdout(rendered ?? renderGroupHelp(name, names));
      return { exitCode: 0 };
    }
    return target({ ...ctx, argv: subArgv });
  };
}

// Namespace groups. Group
// names match the cli/commands/ subfolders (Stage A). Every function value
// here is the SAME command implementation the old flat verb table calls —
// namespacing only changes routing, never behavior.
//
// A FUNCTION, not a top-level const: several command files import `parseFlags`
// back from this module (`cli/commands/*/*.ts` -> `../../harness.ts`), so this
// module has live circular imports. A top-level const built from those
// imported bindings would throw "Cannot access 'X' before initialization"
// under Jest's ESM loader whenever a command file's own test imports it
// directly (that entry path never reaches the bottom of harness.ts before the
// const's initializer runs). `commands()` below was already lazy for the same
// reason; this follows the same shape, evaluated fresh inside main().
function namespaces(): Record<string, CommandTable> {
  const run = lazy(() => import('./commands/lifecycle/run.ts'), 'run');
  const status = lazy(() => import('./commands/observe/status.ts'), 'status');
  const close = lazy(() => import('./commands/lifecycle/close.ts'), 'close');
  const logs = lazy(() => import('./commands/observe/logs.ts'), 'logs');
  const verify = lazy(() => import('./commands/admin/verify.ts'), 'verify');
  const retry = lazy(() => import('./commands/lifecycle/retry.ts'), 'retry');
  const wave = lazy(() => import('./commands/planning/wave.ts'), 'wave');
  const decisions = lazy(() => import('./commands/observe/decisions.ts'), 'decisions');
  const stop = lazy(() => import('./commands/lifecycle/stop.ts'), 'stop');
  const failover = lazy(() => import('./commands/lifecycle/failover.ts'), 'failover');
  const agents = lazy(() => import('./commands/agents/agents.ts'), 'agents');
  const agentContext = lazy(() => import('./commands/agents/agent-context.ts'), 'agentContext');
  const startHarness = lazy(() => import('./commands/lifecycle/start-harness.ts'), 'startHarness');
  const decide = lazy(() => import('./commands/planning/decide.ts'), 'decide');
  const census = lazy(() => import('./commands/observe/census.ts'), 'census');
  const dashboard = lazy(() => import('./commands/observe/dashboard.ts'), 'dashboard');
  const usage = lazy(() => import('./commands/observe/usage.ts'), 'usage');
  const bindSession = lazy(() => import('./commands/agents/bind-session.ts'), 'bindSession');
  const projector = lazy(() => import('./commands/agents/projector.ts'), 'projector');
  const report = lazy(() => import('./commands/observe/report.ts'), 'report');
  const metrics = lazy(() => import('./commands/observe/metrics.ts'), 'metrics');
  const analyticsExport = lazy(() => import('./commands/observe/analytics-export.ts'), 'analyticsExport');
  const eventStreamArchive = lazy(() => import('./commands/observe/event-stream-archive.ts'), 'eventStreamArchive');
  const executions = lazy(() => import('./commands/observe/executions.ts'), 'executions');
  const complete = lazy(() => import('./commands/lifecycle/complete.ts'), 'complete');
  const integrity = lazy(() => import('./commands/planning/integrity.ts'), 'integrity');
  const voidAdmission = lazy(() => import('./commands/lifecycle/void-admission.ts'), 'voidAdmission');
  const amendLaneCap = lazy(() => import('./commands/lifecycle/amend-lane-cap.ts'), 'amendLaneCap');
  const orchestratorEnd = lazy(() => import('./commands/lifecycle/orchestrator-end.ts'), 'orchestratorEnd');
  const voidLeafAdmission = lazy(() => import('./commands/lifecycle/void-leaf-admission.ts'), 'voidLeafAdmission');
  const reclaimRecord = lazy(() => import('./commands/lifecycle/reclaim-record.ts'), 'reclaimRecord');
  const releaseFailedPane = lazy(() => import('./commands/lifecycle/release-failed-pane.ts'), 'releaseFailedPane');
  const taskCardLint = lazy(() => import('./commands/planning/task-card-lint.ts'), 'taskCardLint');
  const message = lazy(() => import('./commands/comms/message.ts'), 'message');
  const principal = lazy(() => import('./commands/comms/principal.ts'), 'principal');
  const leafReport = lazy(() => import('./commands/agents/leaf-report.ts'), 'leafReport');
  const sched = lazy(() => import('./commands/sched/sched.ts'), 'sched');
  const config = lazy(() => import('./commands/admin/config.ts'), 'config');
  const disposableBootstrap = lazy(() => import('./commands/admin/disposable-bootstrap.ts'), 'disposableBootstrap');
  const disposableTeardown = lazy(() => import('./commands/admin/disposable-bootstrap.ts'), 'disposableTeardown');
  const observerStart = lazy(() => import('./commands/observer/start.ts'), 'observerStart');
  const observerStatus = lazy(() => import('./commands/observer/status.ts'), 'observerStatus');
  return {
    lifecycle: {
      spawn: run, retry, stop, failover, close, complete,
      'orchestrator-end': orchestratorEnd, 'amend-lane-cap': amendLaneCap, 'void-admission': voidAdmission, 'start-harness': startHarness,
      // Brand-new verbs: namespaced only, no deprecated flat alias.
      'void-leaf-admission': voidLeafAdmission, 'reclaim-record': reclaimRecord, 'release-failed-pane': releaseFailedPane,
    },
    observe: {
      status, logs, report, metrics, usage, decisions, census, dashboard, executions, 'analytics-export': analyticsExport, 'archive-events': eventStreamArchive,
      snapshot: lazy(() => import('./commands/observe/snapshot.ts'), 'snapshot'),
      task: lazy(() => import('./commands/observe/task-detail.ts'), 'taskDetail'),
    },
    agents: {
      list: agents, context: withLeadingToken('context', agentContext),
      'leaf-report': leafReport, 'bind-session': bindSession, projector,
    },
    planning: {
      wave, 'task-card-lint': taskCardLint, decide, integrity,
      product: hierarchy('product'), project: hierarchy('project'), prd: hierarchy('prd'),
      epic: hierarchy('epic'), story: hierarchy('story'), task: hierarchy('task'),
    },
    sched: Object.fromEntries(['list', 'show', 'upsert', 'pause', 'resume', 'rm', 'tick'].map((verb) => [verb, withLeadingToken(verb, sched)])),
    comms: { message, principal },
    admin: { config, verify, 'disposable-bootstrap': disposableBootstrap, 'disposable-teardown': disposableTeardown },
    observer: { start: observerStart, status: observerStatus },
  };
}

// Resolves the top-level namespace to a Command. Returns undefined for an
// unrecognized verb (usage error, exit 2, at the call site).
function resolveCommand(command: string): import('./context.ts').Command | undefined {
  const ns = namespaces()[command];
  if (ns !== undefined) return group(command, ns);
  return undefined;
}

// Hand-rolled flag parsing. Value flags consume the next argument (or accept
// --flag=value). Boolean flags never consume a value. Unknown flags and
// missing values are usage errors (exit 2 at the call site).
export interface ParsedFlags {
  flags: Map<string, string | true>;
  positionals: string[];
}

export function parseFlags(argv: readonly string[], opts: {
  boolean?: readonly string[];   // flags that must NOT consume a value
  value?: readonly string[];     // flags that REQUIRE a value
  allowUnknown?: boolean;
}): { ok: true; parsed: ParsedFlags } | { ok: false; error: string } {
  const boolean = new Set(opts.boolean ?? []);
  const value = new Set(opts.value ?? []);
  const flags = new Map<string, string | true>();
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    let name = arg.slice(2);
    let inline: string | undefined;
    const eq = name.indexOf('=');
    if (eq >= 0) {
      inline = name.slice(eq + 1);
      name = name.slice(0, eq);
    }
    if (value.has(name)) {
      let v: string;
      if (inline !== undefined) {
        v = inline;
      } else if (i + 1 < argv.length) {
        v = argv[++i]!;
      } else {
        return { ok: false, error: `flag --${name} requires a value` };
      }
      flags.set(name, v);
      continue;
    }
    if (boolean.has(name)) {
      if (inline !== undefined) {
        return { ok: false, error: `flag --${name} does not take a value` };
      }
      flags.set(name, true);
      continue;
    }
    if (opts.allowUnknown) {
      flags.set(name, inline ?? true);
      continue;
    }
    return { ok: false, error: `unknown flag --${name}` };
  }
  return { ok: true, parsed: { flags, positionals } };
}

function hasProductFlag(argv: readonly string[]): boolean {
  return argv.some((arg) => arg === '--product' || arg.startsWith('--product='));
}

// `-h` is a bare token (never `--h...`), so the hand-rolled parseFlags()
// above never sees it as a flag — it lands in positionals. Checked as a
// literal token here instead, alongside `--help`.
function hasHelpToken(argv: readonly string[]): boolean {
  return argv.includes('--help') || argv.includes('-h');
}

function isDirectInvocation(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return pathToFileURL(path.resolve(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

/**
 * which sessions this invocation's reader needs. `agents leaf-report poll|consume|wait|list`
 * only ever read the one `leaf-reports` shard (the writer's SHARD_SESSION; verified: no leaf_report/ack rows
 * outside it). send/replay admission validation reads all sessions (see readScopeForCommand). Everything else reads all sessions.
 */
export function readScopeForCommand(command: string, rest: readonly string[]): readonly string[] | undefined {
  const args = command === 'agents' ? rest : [command, ...rest];
  if (args[0] !== 'leaf-report') return undefined;
  const verb = args[1] !== undefined && !args[1].startsWith('-') ? args[1] : 'send';
  if (verb === 'poll' || verb === 'consume' || verb === 'wait' || verb === 'list') return ['leaf-reports'];
  // send/replay admission validation must read ALL sessions: a dispatched leaf's child_admitted is
  // written to its PARENT's recorder session (dispatch/attempt/launch.ts, d.recorder), not to a
  // session named after the leaf run. Scoping to the run id hid that admission -> unknown_run.
  return undefined;
}

/** persistent reader cursor cache dir. ZENER_STORE_READER_CACHE=off disables; ZENER_STORE_READER_CACHE_DIR overrides; default only for the live `public` schema. */
export function readerCacheDirFor(schema: string, e: Record<string, string | undefined> = inheritedEnv()): string | undefined {
  if ((e.ZENER_STORE_READER_CACHE ?? '').toLowerCase() === 'off') return undefined;
  const explicit = e.ZENER_STORE_READER_CACHE_DIR;
  if (explicit !== undefined && explicit !== '') return explicit;
  return schema === 'public' ? path.join(homedir(), '.zener', 'cache', 'event-reader') : undefined;
}

/**
 * hash-chain verification level for a command's reads. HARNESS_VERIFY_CHAIN=1 forces the full
 * on-demand gate everywhere; =0 forces it off everywhere. Unset: OFF for every command (new
 * events carry no chain, so there is nothing to verify by default; legacy rows verify only on demand).
 */
export function chainVerifyForCommand(
  command: string, rest: readonly string[], e: Record<string, string | undefined> = inheritedEnv(),
): 'off' | 'incremental' | 'full' {
  const v = (e.HARNESS_VERIFY_CHAIN ?? '').trim().toLowerCase();
  if (v === '1' || v === 'true' || v === 'on') return 'full';
  if (v === '0' || v === 'false' || v === 'off') return 'off';
  void command; void rest;
  return 'off';
}

/** `observe census` may reuse a younger-than-TTL local snapshot with zero Store queries. ZENER_STORE_TAILS_TTL_SECS overrides (0 = always sync). */
export const CENSUS_SNAPSHOT_TTL_SECS = 20;
export function readerTailsTtlMsForCommand(
  command: string, rest: readonly string[], e: Record<string, string | undefined> = inheritedEnv(),
): number | undefined {
  const raw = e.ZENER_STORE_TAILS_TTL_SECS;
  if (raw !== undefined && raw.trim() !== '' && Number.isFinite(Number(raw)) && Number(raw) >= 0) return Math.floor(Number(raw) * 1000);
  return command === 'observe' && rest[0] === 'census' ? CENSUS_SNAPSHOT_TTL_SECS * 1000 : undefined;
}

/** `observe census` folds ~10 event kinds; the reader retains only those (RSS no longer scales with the table). HARNESS_READER_ALL_EVENTS=1 disables. */
export function readerEventTypesForCommand(
  command: string, rest: readonly string[], e: Record<string, string | undefined> = inheritedEnv(),
): ReadonlySet<string> | undefined {
  if ((e.HARNESS_READER_ALL_EVENTS ?? '') === '1') return undefined;
  if (command === 'observe' && rest[0] === 'census') return CENSUS_EVENT_TYPES;
  if (command === 'agents' && rest[0] === 'leaf-report') {
    const mode = rest[1] !== undefined && !rest[1].startsWith('-') ? rest[1] : 'send';
    // Admission validation reads only the run's own session. Avoid retaining unrelated
    // leaf mailbox/report events during send/replay; their writer uses its own reader.
    if (mode === 'send' || mode === 'replay') return new Set(['child_admitted']);
    return LEAF_REPORT_EVENT_TYPES;
  }
  return undefined;
}

export async function main(argv: readonly string[], base?: Partial<CommandContext>): Promise<number> {
  const [command, ...rest] = argv;
  if (command === undefined || command === '--help' || command === '-h') {
    emitStdout(USAGE);
    return command === undefined ? 2 : 0;
  }
  if (command.startsWith('--')) {
    emitStderr(USAGE);
    return 2;
  }
  const cmd = resolveCommand(command);
  if (cmd === undefined) {
    emitStderr(USAGE);
    return 2;
  }
  // Global flags are extracted here; per-command flags are parsed by the
  // command from the SAME argv (ctx.argv is everything after the command).
  const globals = parseFlags(rest, {
    boolean: ['json', 'help', 'dry-run', 'follow'],
    value: ['registry'],
    allowUnknown: true,
  });
  if ('error' in globals) {
    emitStderr(`harness ${command}: ${globals.error}`);
    return 2;
  }
  const { flags } = globals.parsed;
  // Command-specific help (group-level or verb-level, cli/verb-help.ts):
  // dispatched straight into `cmd` (group()'s own --help/-h handling) with
  // NO Store composition, NO registry bootstrap and NO product-registry
  // check below — help must never connect to Postgres or write anything.
  // This replaces the old root-USAGE-on-any-`--help` shortcut, which used
  // to swallow `harness <group> <verb> --help` before it ever reached
  // group().
  if (hasHelpToken(rest)) {
    const ctx: CommandContext = {
      argv: rest,
      cwd: base?.cwd ?? process.cwd(),
      stdout: safeOutput(base?.stdout, emitStdout),
      stderr: safeOutput(base?.stderr, emitStderr),
    };
    return (await cmd(ctx)).exitCode;
  }
  // Configuration edits are local file operations and deliberately avoid
  // composing the evidence store (which can open a Postgres connection).
  // Both the legacy flat verb (`config set ...`) and its Stage B canonical
  // form (`admin config set ...`) hit this: `cmd` is either the deprecated-
  // wrapped `config` Command (argv = rest, unchanged) or the `admin` group
  // Command, which itself strips the leading `config` token from the SAME
  // `rest` before delegating — see `group()` above.
  if (command === 'config' || (command === 'admin' && rest[0] === 'config')) {
    const ctx: CommandContext = {
      argv: rest,
      cwd: base?.cwd ?? process.cwd(),
      stdout: safeOutput(base?.stdout, emitStdout),
      stderr: safeOutput(base?.stderr, emitStderr),
    };
    return (await cmd(ctx)).exitCode;
  }
  if (hasProductFlag(rest) && command !== 'planning' && !flags.has('registry') && base?.productRegistry === undefined) {
    safeOutput(base?.stderr, emitStderr)(
      `harness ${command}: PRODUCT_REGISTRY_REQUIRED: Product isolation requires --registry <path>; the existing unscoped-store fallback is refused`,
    );
    return 3;
  }
  const registryFlagValue = flags.get('registry');
  // S-SDK-PRODUCT-REGISTRY: ctx.productRegistry is the ProductRegistry PORT
  // (contract.ts) from here on, not the domain state object bootstrapRegistry
  // returns; the adapter wraps that state without changing what Postgres row
  // data reaches command code.
  let productRegistry: import('../../src/gateway/contract.ts').ProductRegistry | undefined;
  // `planning wave` is DB-registry authoritative: no inert --registry path
  // is needed. Other product-scoped legacy surfaces retain their existing
  // explicit registry boundary until migrated individually.
  if ((command === 'planning' && hasProductFlag(rest)) || registryFlagValue !== undefined) {
    const { bootstrapRegistry } = await import('../../src/gateway/registry/registry-bootstrap.ts');
    const { createProductRegistryAdapter } = await import('../../src/gateway/composition/product-registry-adapter.ts');
    const loaded = bootstrapRegistry(typeof registryFlagValue === 'string' ? registryFlagValue : undefined);
    if ('code' in loaded) {
      safeOutput(base?.stderr, emitStderr)(
        `harness ${command}: registry refused: ${loaded.code}: ${loaded.reason}`,
      );
      return 3;
    }
    productRegistry = createProductRegistryAdapter(loaded.value);
  }

  const commandArgv = rest.filter((arg, index) => {
    if (arg === '--registry') return false;
    if (index > 0 && rest[index - 1] === '--registry') return false;
    return !arg.startsWith('--registry=');
  });
  // N7 WRITER C8: the ONE store composition for this process (ZENER_STORE_AUTHORITY,
  // parsed once). It owns the shared Db and the sync bridge; close() MUST finish before
  // main() returns, because the direct-invocation site calls process.exit() immediately.
  let store: EvidenceStore;
  try {
    store = composeEvidenceStore({
      storeAuthority: env.db.storeAuthority,
      dbEnv: inheritedEnv(), schema: env.db.storeSchema,
      note: emitStderr,
      ...(readerCacheDirFor(env.db.storeSchema) === undefined ? {} : { readerCacheDir: readerCacheDirFor(env.db.storeSchema)! }),
      ...(readScopeForCommand(command, rest) === undefined ? {} : { readScope: readScopeForCommand(command, rest)! }),
      chainVerify: chainVerifyForCommand(command, rest),
      ...(readerEventTypesForCommand(command, rest) === undefined ? {} : { readerEventTypes: readerEventTypesForCommand(command, rest)! }),
      ...(readerTailsTtlMsForCommand(command, rest) === undefined ? {} : { readerTailsTtlMs: readerTailsTtlMsForCommand(command, rest)! }),
    });
  } catch (error) {
    if (error instanceof StoreAuthorityError) { emitStderr(`harness ${command}: ${error.message}`); return 2; }
    throw error;
  }
  // Real process SIGINT drives any long-running command's stop (e.g. `logs
  // --follow`) through a plain AbortSignal, so the command itself never reads
  // process signals directly. `base` (tests/embedders) can still supply its
  // own abortSignal, which wins via the spread below.
  const sigintController = new AbortController();
  const onSigint = (): void => sigintController.abort();
  process.once('SIGINT', onSigint);
  const ctx: CommandContext = {
    argv: commandArgv,
    cwd: base?.cwd ?? process.cwd(),
    ...base,
    stdout: safeOutput(base?.stdout, emitStdout),
    stderr: safeOutput(base?.stderr, emitStderr),
    abortSignal: base?.abortSignal ?? sigintController.signal,
    ...(productRegistry === undefined ? {} : { productRegistry }),
  };
  try {
    const result: CommandResult = await cmd(ctx);
    return result.exitCode;
  } finally {
    process.removeListener('SIGINT', onSigint);
    await store.close();
  }
}

if (isDirectInvocation()) {
  // Real process start only — never on import, never when main() is called
  // directly by a test (see src/config/env.ts). Keep the promise chain at
  // module scope instead of using top-level await: Node 26 reports an
  // "unsettled top-level await" warning when process.exit receives it while
  // command-owned cleanup is still unwinding.
  loadEnv();
  void main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      process.stderr.write(`harness: fatal error: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
