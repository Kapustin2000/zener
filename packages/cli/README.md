# `packages/cli` (`@zener/cli`) — the harness operator/orchestrator entry point

This is separate because it is the one place argv is parsed, exit codes are
decided, and the evidence store is composed once per process
(`harness.ts:main`); everything it calls is plain data in, plain data/exit
code out (`context.ts`'s `CommandContext`/`CommandResult`), so the rest
of the tree never has to know it is being driven from a terminal, a
launchd plist, or a test harness calling `main()` directly.

## Scope

**IS:** argv/flag parsing (`parseFlags`), the verb→command dispatch table
and `USAGE` text (`harness.ts`), one `CommandContext` per invocation
(`context.ts`), the 35 command implementations under `commands/`
(business logic thin enough to stay a CLI-facing seam, not a second copy of
domain logic), and `bridges/` — the adapters that feed external sources
(broker, relay, registry, intercom, taskmgr wave graph, watchdog
disposition) into those commands.

**IS NOT:** the actual domain logic each command calls into — that lives in
`src/gateway/`, `src/orchestration/`, etc.; a command file
composes and formats, it does not decide. Also not in scope: the board/HTTP
surface, which now lives in zener-board (split out 2026-09-25) and
reads the same `src/gateway/reads/` and `src/store/` layers directly rather
than through this CLI.

## Public API / Contracts

- `harness.ts` — `main(argv, base?)`: the whole CLI in one function. Real
  process start (`isDirectInvocation()` true) loads env and calls
  `process.exit(code)`; tests and embedders call `main()` directly and read
  the returned exit code, optionally overriding `base` (injectable
  `stdout`/`stderr`/`cwd`/`storeRoot`/executor/etc. — see `context.ts`).
  `parseFlags(argv, opts)` is exported for command files to parse their own
  per-command flags from the same `argv` slice.
- `context.ts` — `CommandContext` (frozen shape, see the file's own
  "Do NOT change without the orchestrator" note), `CommandResult` (just
  `{ exitCode }`), and `Command = (ctx) => Promise<CommandResult>`. Every
  command file exports one `Command`.
- `commands/registry-fixtures.ts` — NOT a command (no verb routes to it,
  and it never will: it is a test helper, not a command file, which is why
  it stays at the top level instead of moving into a verb subfolder). Seeds
  an in-memory Postgres-shaped store for the registry commands' own tests.

## The dispatcher

Stage B (`docs/architecture.md`) introduced namespaced
verbs. Stage C removes the deprecated flat aliases: use the canonical form in
the migration table below. An old flat verb is now an unknown command (exit 2).

The one pre-existing subverb-shaped precedent is `hierarchy(kind)`:

```ts
function hierarchy(kind: string): Command {
  return async (ctx) => taskmgr({ ...ctx, argv: [kind, ...ctx.argv] });
}
```

`product`, `project`, `prd`, `epic`, `story`, and `task` are each a thin
`Command` that prepends its own kind onto `argv` and hands off to the one
`taskmgr` implementation (`commands/planning/taskmgr.ts`), which parses the
real subverb (`create`/`list`/`show`/...) from `ctx.argv[0]` itself. The
dispatcher does not know those subverbs exist; `taskmgr` does.


Stage B's namespace groups (`lifecycle`/`observe`/`agents`/`planning`/
`comms`/`admin` — one per `commands/` subfolder) reuse that exact shape,
generalized from "one fixed downstream function" to "a lookup table of
downstream functions," via `group(name, subcommands)` in `harness.ts`:

```ts
function group(name: string, subcommands: CommandTable): Command {
  return async (ctx) => {
    const [sub, ...subArgv] = ctx.argv;
    const target = sub === undefined ? undefined : subcommands[sub];
    if (target === undefined) { ctx.stderr(`harness ${name}: unknown subcommand ...`); return { exitCode: 2 }; }
    return target({ ...ctx, argv: subArgv });
  };
}
```

Each namespace's subcommand table points at the same `Command` values used by
the command implementations — `planning`'s table literally includes
`product: hierarchy('product'), ...`, so `harness planning product create`
reaches `taskmgr.ts` through the exact `hierarchy(kind)` wrapper.
`agents context`'s target
is `withLeadingToken('context', agentContext)`, the same "prepend a fixed
token and delegate" shape as `hierarchy(kind)`, needed because
`agent-context.ts` still requires its own `positionals[0] === 'context'`.

`namespaces()` is a FUNCTION, not a top-level `const`, evaluated fresh inside
`main()`/`resolveCommand()` —
several command files import `parseFlags` back from this module
(`commands/*/*.ts` → `../../harness.ts`), a live circular import. A
top-level `const` built from those imported bindings throws "Cannot access
'X' before initialization" under Jest's ESM loader whenever a command file's
own test imports it directly (that path never reaches the bottom of
`harness.ts` before the const's initializer would run).

**Removed in Stage C — old → new migration table.** The old spellings below
are no longer accepted; use the canonical namespaced forms.

| Old (deprecated alias) | New (canonical) |
| --- | --- |
| `spawn` | `lifecycle spawn` |
| `run` | `lifecycle spawn` |
| `status` | `observe status` |
| `close` | `lifecycle close` |
| `logs` | `observe logs` |
| `verify` | `admin verify` |
| `retry` | `lifecycle retry` |
| `wave` | `planning wave` |
| `decisions` | `observe decisions` |
| `stop` | `lifecycle stop` |
| `agents` | `agents list` |
| `agent` | `agents context` |
| `start-harness` | `lifecycle start-harness` |
| `decide` | `planning decide` |
| `census` | `observe census` |
| `watchdog` | `agents watchdog` |
| `watchdog-consumer` | `agents watchdog-consumer` |
| `leaf-consumer` | `agents leaf-consumer` |
| `usage` | `observe usage` |
| `bind-session` | `agents bind-session` |
| `report` | `observe report` |
| `metrics` | `observe metrics` |
| `complete` | `lifecycle complete` |
| `integrity` | `planning integrity` |
| `void-admission` | `lifecycle void-admission` |
| `orchestrator-end` | `lifecycle orchestrator-end` |
| `amend-lane-cap` | `lifecycle amend-lane-cap` (owner raises/lowers a live orchestrator's cap, no restart) |
| `task-card-lint` | `planning task-card-lint` (formerly `brief-lint`, renamed 2026-09-25) |
| `config` | `admin config` |
| `message` | `comms message` |
| `leaf-report` | `agents leaf-report` |
| `product` | `planning product` |
| `project` | `planning project` |
| `prd` | `planning prd` |
| `epic` | `planning epic` |
| `story` | `planning story` |
| `task` | `planning task` |
| — (new verb, no flat alias) | `lifecycle void-leaf-admission` |
| — (new verb, no flat alias) | `lifecycle reclaim-record` |
| — (new verb, no flat alias) | `observe dashboard` |
| — (new namespace, no flat alias) | `observer start` |
| — (new namespace, no flat alias) | `observer status` |

Verbs added after Stage B are registered in their namespace ONLY; they get
no deprecated flat alias, so `harness void-leaf-admission` is an unknown
verb (exit 2).

`main()` special-cases both `config` and `admin config`: it builds a
`CommandContext` and calls the command WITHOUT composing the evidence store
(`composeEvidenceStore` can open a Postgres connection; local config edits
must not require one). Every other verb/namespace form goes through the
full path: load `ZENER_STORE_AUTHORITY`/`ZENER_STORE_SCHEMA` via
`composeEvidenceStore` (throws `StoreAuthorityError` → exit 2 on a bad
value), run the command, then `await store.close()` in a `finally` — the
store composition happens exactly once per process, here, not per command.
There is no `--store` flag or store root: isolation
identity is the Postgres schema.

## The subfolder groups

Each command file carries its `.test.ts` into the same subfolder (pure
move, Stage A of the cli-reorganize doc; no verb names or command logic
changed).

- **`lifecycle/`** — `start-harness`, `run` (+ `spawn` alias), `retry`,
  `stop`, `close`, `complete`, `orchestrator-end`, `amend-lane-cap`, `void-admission`,
  `void-leaf-admission`, `reclaim-record`, plus `claim-release-command.ts`
  (the shared flag parsing/rendering of the last two; not a verb) and
  `seam-parity.test.ts` (an Epic 9 parity gate over `run`+`wave`; not
  itself a command — placed here because `run` is its primary subject).
- **`observe/`** — `status`, `logs`, `report`, `metrics`, `usage`,
  `decisions`, `census`, `dashboard`. Read-only reporting/reconciliation
  verbs. `dashboard.ts` is now just the flag-parsing/`--once`-dispatch
  Command; its pure engine (data layer, tree, entity-detail, the Ink
  render/app modules) moved out to `packages/tui/dashboard/` (`@zener/tui`, a
  separate workspace with zero imports back into this one — v0 minimal
  honest split, owner decision). `dashboard/` here holds only
  `data.test.ts` (stayed behind: seeds through the real `taskmgr` CLI
  command, a genuine CLI-only dependency, while importing the function it
  tests from `@zener/tui`). (2026-09-27: the v1 legacy flat-tab UI, its
  command grammar, and the v3 pages drill-down mode were all deleted — v2
  Explorer, rendered by Ink, is the sole surviving UI; see
  `packages/tui/dashboard/README.md`.)
- **`agents/`** — `agents`, `agent-context` (routed as verb `agent`),
  `watchdog`, `watchdog-consumer`, `watchdog-runner` (not a routed verb —
  its pidfile/`startDetached` helpers are imported by `watchdog.ts`;
  `watchdog-consumer.ts`/`leaf-consumer.ts` each re-spawn a `cli/harness.ts`
  child directly via `path.resolve(..., '..', '..', 'harness.ts')`, two
  levels up from this subfolder), `leaf-consumer`, `leaf-report`,
  `bind-session`.
- **`planning/`** — `wave`, `taskmgr` (the six hierarchy verbs' shared
  implementation), `task-card-lint`, `decide`,
  `integrity`, plus `taskmgr-create-guard.test.ts` (tests `taskmgr.ts`'s
  create-guard; not a command).
- **`comms/`** — `message`, `principal`.
- **`admin/`** — `config`, `verify`, plus `store-authority-cli.test.ts`
  (exercises the CLI-level `ZENER_STORE_AUTHORITY` refusal path in
  `harness.ts`, not any single command; grouped with `config`/`verify` as
  the other CLI-global/administrative concern).
- **`observer/`** — `start`, `status`. The external mailbox-waker (ADR:
  `docs/architecture.md`); its own top-level namespace,
  not nested under `agents`, because it is an independently-run process
  rather than an agent-lifecycle verb. Implementation lives under
  `src/orchestration/observe/` (config, advisory-lock leadership,
  Store-derived target resolution, poke channel, poke-ladder logic, the
  tick/loop, and the `observation_recorded` event writer).

## Releasing stale pane claims

`harness observe census` reports two "admitted but not live" gaps. Each has exactly
one closing verb, and every verb selects the claim by its census identity
(exact `--run-id` + `--pane-id` as the finding prints them), never by task id:

| census finding | run | verb | records |
|---|---|---|---|
| `admitted_pane_missing` | orchestrator, never ended | `lifecycle void-admission --run-id` | `integrity_condition` `orchestrator_admission_voided` + `run_end` naming the pane |
| `admitted_pane_missing` | leaf/child, never ended | `lifecycle void-leaf-admission` | `integrity_condition` `leaf_admission_voided` + `run_end` naming the pane (no task id on the `run_end`) |
| `reclaim_unrecorded` | any, ended | `lifecycle reclaim-record` | one `pane_lifecycle` `pane_reclaimed`, reason `claim_released_pane_already_gone` |
| `reclaim_unrecorded` | task state `verified` | `lifecycle close` (canonical for verified tasks) | `pane_reclaimed` + `child_killed` (task -> `pane_reclaimable`) |

`void-leaf-admission` and `reclaim-record` both take `--run-id`, `--pane-id`,
`--decision-id` (all required) and `--quiet-hours` (default 24). Neither closes
or touches a pane, and neither reads or changes task state. Both refuse (exit
3, nothing written) when: the runtime lists the pane; the runtime cannot be
read or lists no panes at all; the decision id is not a recorded
`decision_recorded`; the run, or any `pane_lifecycle` naming the pane, has
evidence inside the quiet window; or the caller's own run is the target.
`void-leaf-admission` also refuses an orchestrator run (use `lifecycle
void-admission`) and an ended run (use `lifecycle reclaim-record`);
`reclaim-record` refuses a run that never ended. An unknown claim is exit 2. The release is appended to the end of
the claim's own session (the session holding the pane's latest
`pane_assigned`), so the census reducer always reads it after the claim.
Guards and writes live in `src/gateway/maintenance/claim-release.ts`.

A pane still live after its run ended (census `out_of_band_agent_pane`) is
not handled by either verb: close the pane first, after which it becomes
`reclaim_unrecorded` and `reclaim-record` records the release.

## Global flags

Parsed once in `main()`, before any command runs:

- No `--store` flag (deleted, hard cutover — an
  unknown-flag usage error, exit 2). There is no store root and no
  CWD-relative default any more: isolation identity is the Postgres schema
  (`ZENER_STORE_SCHEMA`), the same schema shared by every worktree/process
  on the one Postgres instance. No command creates any top-level `runs` directory.
- `--registry <path>` — compatibility flag, required alongside `--product`
  on any command that accepts it, but the path itself is never read (the
  Product registry is Postgres-only). Stripped out of the per-command
  `argv` before the command sees it.
- `--json` — machine-readable output (each command interprets this itself).
- `--help` / `-h` — prints `USAGE` and exits 0 (or 2 with no command at
  all).

Unknown flags are allowed through global parsing (`allowUnknown: true`) so
each command can define and validate its own flag set from the same argv
slice via the exported `parseFlags`.

## Dependencies — both directions

Reverse search: `rg -n --glob '*.ts' --glob '!**/*.test.ts' "from ['\"]#cli/|from ['\"]@zener/cli" src packages/tui later tests` returns nothing — no production file outside `packages/cli/` imports into it (in particular, `packages/tui/` has ZERO imports from this package). This package is a leaf: it depends inward on `src/gateway/` (composition, contract, registry, reads), `src/store/store-authority.ts` (`composeEvidenceStore`), `src/config/env.ts`, and `@zener/tui` (`observe dashboard`'s pure engine, workspace-linked; see `commands/observe/dashboard.ts`), never the reverse. A handful of whitebox tests elsewhere import individual command functions directly to assert cross-cutting properties (`src/gateway/seam-boundary.test.ts`, `src/gateway/maintenance/maintenance.test.ts`, `src/gateway/reads/queries.test.ts`, `src/gateway/admission/orchestrator-admission.test.ts`) — these are test-only edges, not production callers, and their `packages/cli/commands/<group>/<file>.ts` paths must be kept in sync with this layout (see `tests/parity/moves/cli-reorg-a.json`/`renames/cli-reorg-a.json` for the Stage A move/rename, and `tests/parity/moves/packages-split-cli.json`/`packages-split-tui.json` for the cli/ -> packages/{cli,tui}/ split, that keep `jest-parity` matching them).

## Internal structure

`harness.ts` (dispatcher + `USAGE` + `main`), `context.ts` (frozen
`CommandContext`/`CommandResult`/`Command` types),
`harness.integration.test.ts` (end-to-end dispatcher tests), and
`bridges/` — the adapters that feed external sources into commands:
`intercom-source.ts` (default process-backed `IntercomSource`),
`broker-source.ts`, `relay-source.ts`,
`taskmgr-wave-graph.ts`, `watchdog-disposition.ts`. `commands/` holds the
six verb-group subfolders plus the top-level `registry-fixtures.ts` test
helper — out of scope for this reorganization (not command files), left
as-is. No other subdirectories.

## Usage example

`node packages/cli/harness.ts observe status --task-id t1`
is the canonical form → `main(['observe', 'status', ...])` → dispatcher
resolves to `commands/observe/status.ts`'s `Command`, composes the evidence
store (schema-scoped, no store root), runs the command, closes the store,
and `process.exit`s with the returned code.

## Command-specific `--help`

`node packages/cli/harness.ts <group> --help` lists that group's verbs with one-line
descriptions; `node packages/cli/harness.ts <group> <verb> --help` (or `-h`) prints
that verb's own usage, flags (value/boolean, required ones marked), the
standard env note, exit codes and one example. Both exit 0 and never touch
Postgres — `main()` dispatches `--help`/`-h` straight into `group()`
(`harness.ts`) before any Store composition or registry bootstrap runs.
Flag lists are never hand-duplicated: `verb-help.ts` imports the SAME
exported flag-spec constant (`VALUE_FLAGS`/`BOOL_FLAGS`, or a named
`*_FLAG_SPEC`) each verb's own `parseFlags(...)` call uses, and
`verb-help.test.ts` asserts every registered verb has a help entry whose
flags equal its parser's flags.

## Disposable bootstrap (a sandbox to dogfood against)

`node packages/cli/harness.ts admin disposable-bootstrap --name <tag>` applies the real
`src/prisma/migrations` chain to a fresh `zener_disposable_*` schema and prints the
`ZENER_*` exports that select it (schema selection is environment-only). After exporting:

1. `planning product create --actor <you> --name <name> --repository-path <path>`
2. create/ready tasks under the product (`planning task create` / `transition`)
3. create or select an EXISTING Herdr workspace — this command does not
   create one (open question: whether workspace creation belongs to the
   harness; until decided, `planning wave` requires `--workspace <existing>`
   and validates it once, same as production)
4. `planning wave --product <id> --parent-session <id> --registry /dev/null
   --workspace <existing workspace> --agent-file <leaf AGENT.md>` (the `--registry` path is a
   compatibility flag, never read — see "Global flags" above)

`node packages/cli/harness.ts admin disposable-teardown --schema <name>` drops it. Both
verbs have their own `--help`.

## Status / Glossary

Stage A (this README, the `commands/` subfolder split), Stage B (namespace
verbs, e.g. `harness agents list`), and Stage C (removal of old flat aliases)
are complete. The migration table above records each old → new form.
