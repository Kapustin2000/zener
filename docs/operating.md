# Operating the engine

All commands are run from the repository root: `node packages/cli/harness.ts <namespace> <command> [flags]` (or `npm run harness:cli -- ...`). Help: `--help` on a namespace and on a command, for example `lifecycle spawn --help`.

## Requirements

- **Node.js >= 22.18** (runs TypeScript without a build). Dependencies: `npm install`.
- **Postgres >= 15**. Locally, from `infrastructure/` (port `127.0.0.1:15432`, database `zener`, user `zener`):

  ```sh
  docker compose -f infrastructure/docker-compose.yml up -d     # Docker
  infrastructure/container-postgres.sh up                       # or Apple container
  ```

  Details and the `stop`, `reset`, `down` commands are in `infrastructure/README.md`. The only allowed store authority is Postgres (`ZENER_STORE_AUTHORITY` is either unset or `postgres`).
- **Herdr** — the pane multiplexer in which leaves live. The workspace (`--workspace`) must exist beforehand.
- **pi** — the agent runtime, must be in `PATH`.
- The power guard on macOS needs `pmset`; on other platforms the guard is off.

## Environment variables

Read in `src/config/env.ts`. The `.env` file (or the path from `ZENER_ENV_FILE`) is loaded once by the CLI; real environment variables take precedence. Do not put secrets in `.env` inside the repository: leaves read the working tree. The full list is in `.env.example`.

| Variable | Purpose |
|---|---|
| `ZENER_DATABASE_URL` | full Postgres URL; takes precedence over `ZENER_PG_*` (local default: `postgresql://zener:zener_local_dev@127.0.0.1:15432/zener`) |
| `ZENER_PG_HOST`, `ZENER_PG_PORT`, `ZENER_PG_USER`, `ZENER_PG_PASSWORD`, `ZENER_PG_DATABASE` | connection by parts |
| `ZENER_PG_CONNECT_TIMEOUT_MS`, `ZENER_PG_STATEMENT_TIMEOUT_MS` | connection and statement timeouts, ms |
| `ZENER_STORE_SCHEMA`, `ZENER_TASKMGR_SCHEMA`, `ZENER_REGISTRY_SCHEMA` | schema names (default `public`) |
| `ZENER_STORE_AUTHORITY` | `postgres` only; any other value is refused by name |
| `ZENER_ENV_FILE` | absolute path to an env file outside the repository |
| `ZENER_SCHEDULER_PRODUCT_ID`, `ZENER_SCHEDULER_PARENT_SESSION` | product and parent session for `sched` jobs |
| `ZENER_RUN_ARTIFACTS_ROOT` | run artifacts root (default `~/.zener/run/artifacts`) |
| `ZENER_POWER_GUARD_STATE` | path of the power guard state file |
| `ZENER_PROVIDER_DENYLIST_CONFIG`, `ZENER_RATE_LIMIT_COOLDOWN_SECONDS` | provider denylist and pause after a rate limit (2 – 5 minutes) |
| `ZENER_HOOK_TASK_ID`, `ZENER_HOOK_RUN_ID`, `ZENER_HOOK_PROTOCOL_OUTPUT_PATH` | set by the launch for pi-hooks; do not set manually |

`--registry <path>` is a global flag kept for compatibility. It is required next to `--product` (except under `planning`), but the path is never read, because the product registry lives in Postgres. Pass `--registry /dev/null`.

## Data preparation

Migrations are applied by Prisma to the database from `ZENER_DATABASE_URL`: `npx prisma migrate deploy` (schema: `src/prisma/schema.prisma`, migrations: `src/prisma/migrations/`). The task graph is created with `planning product|project|prd|epic|story|task create ...` (subcommands `create|list|show|amend|transition|cancel|uncancel|events|dependency`).

For experiments without risk to the working database: `admin disposable-bootstrap --name <tag>` creates a disposable schema and prints the `ZENER_*_SCHEMA` values to export, `admin disposable-teardown --schema <name>` removes it.

## Starting the orchestrator

```sh
node packages/cli/harness.ts lifecycle start-harness \
  --task-id T-ORCH --task-card ./directive.md --agent-file examples/agents/orchestrator/AGENT.md \
  [--lane-cap 1..18] [--json]
```

Admits and launches a pinned orchestrator in a Herdr pane. The directive (`--task-card`) is required. The lane ceiling can be changed on the fly: `lifecycle amend-lane-cap --run-id R --lane-cap 10 --as owner`. Completion: `lifecycle orchestrator-end --run-id R --evidence "..."`.

The observer (wakes the orchestrator, catches dead panes and limits) is started separately and stays on: `node packages/cli/harness.ts observer start`; an example launchd service is `infrastructure/dev.zener.observer.plist`. State: `observer status`.

## Starting a leaf

```sh
node packages/cli/harness.ts lifecycle spawn \
  --task-id T-1 --agent-file ./AGENT.md --task-card ./card.md \
  --product P-1 --registry /dev/null \
  --provider zai-coding-cn --model glm-5.3-flash --thinking low \
  --parent-session S-1 --workspace w1 --cwd /path/to/worktree \
  [--owned-path src/foo/ ...] [--max-concurrency N] [--launch-only] [--dry-run]
```

`--task-id`, `--agent-file`, `--task-card`, `--parent-session`, `--workspace`, `--product`, `--provider` and `--model` are required (a missing flag gives exit code 2). `--dry-run` shows argv without launching. `--launch-only` launches without the scheduler loop; afterwards whoever launched it completes the task.

## Starting a wave

```sh
node packages/cli/harness.ts planning wave \
  --product P-1 --parent-session S-1 --workspace w1 \
  --agent-file ./AGENT.md --max-concurrency 4 [--protocol-dir DIR] [--taskmgr-schema NAME]
```

The wave reads the product's tasks from taskmgr, plans by DAG, and itself launches, verifies, and closes leaves. `--agent-file` is required and is the default agent file for all tasks (a task may carry its own). `--workspace` defaults to the process's Herdr workspace. `--max-concurrency` is from 1 to 18 (default 10). If the Herdr workspace does not exist, the wave launches nothing, prints the skipped tasks with `WORKSPACE_MISSING`, and exits with code 1 (`--abort-on-workspace-missing` changes the policy in the report to `abort`). Recovery after a crash: `planning wave --recover --run-id R [--task-id T] [--protect tab1,tab2]`. Stopping the wave's panes: `lifecycle stop --run-id R`.

## Scheduled jobs (`sched`)

A scheduled job launches a leaf on a task card by cron or interval. Each job names its own agent file.

```sh
node packages/cli/harness.ts sched upsert --name nightly-audit --cron '0 2 * * *' --timezone Europe/Berlin \
  --task-card /abs/path/card.md --agent-file examples/agents/orchestrator/AGENT.md \
  --provider zai-coding-cn --model glm-5.3-flash [--active-window 09:00-23:00] [--max-parallel 1..4] \
  [--owner-gate] --actor <you>
node packages/cli/harness.ts sched list | show --name N
node packages/cli/harness.ts sched pause | resume | rm --name N --actor <you>
node packages/cli/harness.ts sched tick --once [--dry-run]
```

- Allowed routes: `zai-coding-cn/glm-5.3-flash` (no thinking) or `openai-codex/gpt-6-luna` with `--thinking medium`.
- `sched tick --once` decides every due job (`fire` / `defer` / `skip`, with a reason) and launches fired ones with `lifecycle spawn --launch-only`. Run it from cron or launchd every minute; a slot is claimed atomically, so overlapping ticks never double-fire.
- A tick fires only under a standing scope (a recorded `decision_recorded` policy `scheduler-standing-scope-20261003`; at most 4 in parallel, 09:00–23:00, Codex budget checked).
- Launch context comes from `ZENER_SCHEDULER_PRODUCT_ID`, `ZENER_SCHEDULER_PARENT_SESSION` and `HERDR_WORKSPACE_ID`.
- Tables: `scheduler_jobs` (current state) and `scheduled_job_events` (append-only log of changes and decisions).

## Observation (read-only)

| Command | What it shows |
|---|---|
| `observe status [--task-id T]` | task state from the Store |
| `observe logs [--task-id T]` | recorded events |
| `observe census` | reconciliation of live panes against admitted ones (code 3 on `OUT_OF_BAND`) |
| `observe report` | session report |
| `observe decisions` | scheduler decisions and reasons (`planner_decision`) |
| `observe executions [--task-id T --state S]` | agent run projection |
| `observe usage`, `observe metrics` | usage and delivery loop health |
| `observe dashboard [--once] [--interval-ms N] [--tab X]` | terminal dashboard |
| `observe snapshot --json`, `observe task --task-id T --json` | JSON for external UIs |
| `agents list`, `agents context --id R` | recorded agents and run context |

`--json` on most commands gives machine-readable output.

## Leaf-report

The leaf calls the command from the footer of its system prompt:

```sh
node packages/cli/harness.ts agents leaf-report --run-id R --task-id T --text "<summary>"
```

The orchestrator reads reports: `agents leaf-report poll --run-id R`, blocking `agents leaf-report wait --run-id R [--all] [--timeout-s N]`, then `consume --run-id R --report-id ID`; `list` shows all. To accept a result: `lifecycle complete --task-id T --evidence leaf-report:<id>`, then `admin verify --task-id T`, then `lifecycle close --task-id T`.

## Recovery

| Situation | Command |
|---|---|
| task failed, retry needed | `lifecycle retry --task-id T` |
| provider limit on a leaf | `lifecycle failover --scan --parent-run ORCH [--dry-run]` or `--task-id T` |
| wave was interrupted | `planning wave --recover --run-id R` |
| the wave's panes need to be stopped | `lifecycle stop --run-id R` |
| admission without a pane | `lifecycle void-admission --run-id R --decision-id D` |
| leaf admission without a pane | `lifecycle void-leaf-admission --run-id R --pane-id P --decision-id D` (orphans of a dead orchestrator: `--as owner`) |
| pane of a finished run disappeared | `lifecycle reclaim-record --run-id R --pane-id P --decision-id D` |
| pane of a failed leaf is occupied | `lifecycle release-failed-pane ...` |
| executions projector is stuck | `agents projector --once` |
| panes and admission disagree | `observe census` |

## Exit codes

| Code | Meaning |
|---|---|
| `0` | success |
| `1` | operational error (failure, failed tasks, recovery refused) |
| `2` | usage or validation error (missing flag, invalid value) |
| `3` | policy refusal (admission, `complete` without leaf-report, `close` of non-verified, `OUT_OF_BAND` in census) |

`planning wave` does not use code 3: `0`, `1`, or `2`.

## Checks and tests

```sh
npm run typecheck     # tsc -p tsconfig.json
npm run test:db       # jest on a disposable Postgres in Docker
```

`npm run test:db` (`scripts/test/test-db.sh`) starts a temporary `postgres:15-alpine` container on a free port, sets `ZENER_DATABASE_URL`, and runs `npm test`; the container is removed after the run. Bare `npm test` refuses to work against a live database on port 15432. Extra arguments are passed to jest: `npm run test:db -- src/gateway/spawn`.
