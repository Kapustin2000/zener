# Zener

**English | [Русская версия](README.ru.md)**

<p align="center">
  <img src="docs/assets/hero.svg" alt="Zener decides what may start and keeps the record; Herdr shows each task in its own terminal tab; pi is the coding agent at work in each pane. A refused task starts no agent, and an agent's “done” is a claim until its report is stored." width="100%"/>
</p>

Zener runs several coding agents in parallel and keeps a record you can check. It takes a graph of tasks, decides which ones may start, launches each as a `pi` agent in its own tab of the Herdr terminal multiplexer, and writes launches, reports and decisions to an append-only Postgres table.

It is a personal project: the harness its author used for daily work over a long period, published as a working demo. It is TypeScript that Node runs without a build step, driven from one CLI.

## Why it exists

Starting ten agents is easy. An hour later, the hard questions are which ones are still running, which two are editing the same file, and whether "done, all tests pass" is true.

Zener answers them from recorded events. An agent can say it has finished, but its words alone never close a task. `lifecycle complete` needs a stored report, and a wave runs the task's own check. The engine keeps "completed" and "verified" as separate states.

## Ideas worth stealing

These do not depend on the rest of the code.

- **Evidence over claims.** `lifecycle complete` refuses a launched task unless it finds a stored report that belongs to that task and run and was filed after the launch was admitted. The one exception has a name of its own: `COMPLETED_WITHOUT_OBSERVED_START`. See [`completion-evidence.ts`](src/gateway/maintenance/completion-evidence.ts).
- **One lock for every launch.** Manual launches and scheduled waves share one cross-process Postgres lock, one total cap and one battery check. The free-slot count is read and the slot is taken inside that lock, so two launchers cannot both take the last one. See [`admission/`](src/orchestration/schedule/admission/).
- **Named refusals.** "No" comes with a reason code, such as `PATH_CONFLICT`, `LANE_CAP_REACHED` or `TASK_NOT_FOUND`. In most commands exit code 3 means that policy said no, as distinct from 1 (something broke) and 2 (wrong usage).
- **Write before deliver.** An agent's report is committed to Postgres before anyone is notified. If the notification fails, the report is still there to be read. See [`leaf-report.ts`](src/communication/delivery/leaf-report.ts).
- **Exact, approximate and unknown never blend.** Each usage figure carries its classification. If one input to a total is unknown, the total is unknown, not a smaller number that looks right. See [`usage-aggregate.ts`](src/gateway/metrics/usage-aggregate.ts).
- **No default model.** Every launch names its provider and model. A missing or unlisted route is refused, never replaced. See [`policy.ts`](src/orchestration/dispatch/routing/policy.ts).
- **Agents are files.** The engine has no agent catalogue. You pass a Markdown file, and its SHA-256 is recorded with the launch, so you can tell later which instructions an agent was given.

## Architecture

<p align="center">
  <img src="docs/assets/architecture.svg" alt="Zener's layers over Postgres call Herdr to create tabs, run pi, list panes and close them; pi, pinned to a provider, model and thinking level, answers with agents leaf-report" width="100%"/>
</p>

Three programs do the work:

- **`pi`** is the coding agent. Each running agent is one `pi` process.
- **Herdr** is the terminal multiplexer that holds the panes, so you can watch any agent live.
- **Zener** sits above both: scheduling, admission, the event store and the CLI.

Postgres is the only store. A database trigger rejects updates and deletes on the event stream, and each row carries a SHA-256 of its own raw bytes. Layers and data model: [docs/architecture.md](docs/architecture.md).

## How a task runs

<p align="center">
  <img src="docs/assets/task-lifecycle.svg" alt="One task in eight steps, from spawn to close, with lanes for the Herdr tab, the pi agent, the task state and the recorded events" width="100%"/>
</p>

A worker agent is called a *leaf*. It gets one task card and one agent file.

1. **Spawn.** `lifecycle spawn` checks that the task is registered and the route is allowed, then builds the leaf's system prompt from the agent file and its first message from the task card.
2. **Admission.** The gate checks battery level, overlap between declared file paths (`--owned-path`), recent provider failures and concurrency caps (10 by default; 7 for the GLM provider).
3. **Launch.** Zener opens a Herdr pane, starts `pi` with an explicit provider, model and thinking level, and records the binding.
4. **Report.** The leaf files its result with `agents leaf-report`, using a command already bound to its run and task.
5. **Complete.** `lifecycle complete --evidence leaf-report:<id>` accepts that report as evidence that the work ended.
6. **Verify and close.** `admin verify --test-cmd "<command>"` runs your check. `lifecycle close` closes the pane, and refuses if the task is not verified.

There are two ways to drive this. An orchestrator, human or agent, can launch leaves one at a time. Or `planning wave` can take a product's dependency graph and launch, verify and close its tasks itself. A wave takes a shorter path: the leaf prints a completion line instead of filing evidence by hand, the scheduler runs the task's check command, and path conflicts are checked only inside that wave. Retries, failover, scheduled jobs and the observer process are covered in [docs/how-it-works.md](docs/how-it-works.md).

## Quick start

You need Node.js 22.18 or later and Docker. These steps launch no agent and need no model account.

```bash
npm install
docker compose -f infrastructure/docker-compose.yml up -d   # Postgres on 127.0.0.1:15432
npx prisma migrate deploy
```

Register a product and a task:

```bash
node packages/cli/harness.ts planning product create --product-id demo \
  --repository-path "$PWD" --state-root "$HOME/.zener/state/demo" --actor me

node packages/cli/harness.ts planning task create --task-id EX-1 --product-id demo \
  --title "Reject empty names" --task-card examples/task-card.md --actor me
```

See what a launch would do:

```bash
node packages/cli/harness.ts lifecycle spawn --task-id EX-1 --product demo --registry /dev/null \
  --agent-file examples/agents/implementer/AGENT.md --task-card examples/task-card.md \
  --provider zai-coding-cn --model glm-5.3-flash --thinking low \
  --parent-session demo-session --workspace w1 --dry-run
```

It prints the route, the hash of the agent file, the report command the leaf would receive and the exact `pi` arguments. Change the route to `--provider anthropic --model claude-opus-5-5` to see a refusal: exit code 3 and `ERR_PROVIDER_ORCHESTRATOR_ONLY`, because the routing policy does not allow Opus as a leaf.

To look around without touching the main tables, run `admin disposable-bootstrap --name demo` before you register anything. It creates a separate schema and prints the variables that select it; `admin disposable-teardown --schema <name>` drops it.

### A real launch

You also need Herdr running, `pi` in your `PATH` with access to one of the [allowed routes](src/orchestration/dispatch/routing/policy.ts), and a task card for your own repository (the example card describes an imaginary one). Register that repository as the product, then:

- replace `--dry-run` with `--launch-only`;
- set `--workspace` to an existing Herdr workspace;
- add `--cwd <path>`, which must be inside the product's repository.

`--registry` is a leftover flag: it is required next to `--product`, and its value is never read.

### Look at the record

```bash
node packages/cli/harness.ts observe status             # states of launched tasks
node packages/cli/harness.ts observe logs               # recorded events
node packages/cli/harness.ts observe decisions          # what the scheduler decided, and why
node packages/cli/harness.ts observe census --no-record # live panes against admitted ones (needs Herdr)
node packages/cli/harness.ts observe dashboard --demo   # terminal dashboard on sample data
```

Every command has `--help`. Configuration and recovery: [docs/operating.md](docs/operating.md).

## Figures from the author's own use

Read from the author's database on 2026-11-22. They show how much the harness was used, not how good the results were.

| Recorded | Count | Meaning |
|---|---:|---|
| Events | 322,767 | Rows in the event stream since 2026-09-28 |
| Leaf launches | 8,154 | Launches that passed admission, not tasks that succeeded |
| Leaf reports | 8,732 | Reports filed by agents; each is a claim until verified |
| Tasks | 8,222 | Tasks planned across 10 products; not all were launched |

## Limitations and status

- **It is one person's tool.** The defaults, the model allowlist and some policies reflect one workflow. Changing the allowed models means editing [`policy.ts`](src/orchestration/dispatch/routing/policy.ts).
- **It depends on `pi` and Herdr.** No other agent runtime or multiplexer is supported.
- **It is built for one machine.** The setup assumes local Postgres and local panes. Daily use was on macOS; the battery guard works only there.
- **Panes are not a sandbox.** Agents run with your user's permissions. Declared file paths prevent conflicting launches; they do not stop an agent from writing elsewhere.
- **Verification is as good as your check.** `admin verify` without `--test-cmd` marks a completed task verified without running anything. A wave is stricter: a task with no check command is not verified.
- **Route confirmation is optional.** The `pi` extension that reports the provider and model actually in use loads only when `ZENER_PI_HOOKS_EXTENSION` is set.
- **Codex limits use your login.** If you run Codex routes, Zener reads the `pi` login token from `~/.pi/agent/auth.json` and asks an undocumented ChatGPT endpoint how much quota is left. The token goes only to OpenAI, and the endpoint may change without notice.
- **Tests do not call live models.** The suite (25 suites, 162 tests) runs against a disposable Postgres. It says nothing about the quality of agents' work.
- **There are no compatibility promises.** Commands and schema may change.

## Repository map

| Path | Contents |
|---|---|
| [`packages/cli/`](packages/cli/) | The CLI; `harness.ts` is the entry point |
| [`packages/tui/`](packages/tui/), [`packages/tui-rs/`](packages/tui-rs/) | Terminal dashboard, and a separate read-only viewer in Rust |
| [`src/gateway/`](src/gateway/) | Service layer behind the CLI: spawn, admission, reads, task manager |
| [`src/orchestration/`](src/orchestration/) | Planner, scheduler loop, routing, retries, observer |
| [`src/communication/`](src/communication/) | Agent protocol, mailbox, reports |
| [`src/runtime/`](src/runtime/) | Herdr panes, `pi` launch, pane census, power guard |
| [`src/store/`](src/store/), [`src/prisma/`](src/prisma/) | Event stream, repositories, schema, migration |
| [`examples/`](examples/) | Three agent files and a task card |
| [`infrastructure/`](infrastructure/) | Local Postgres and a sample observer service |
| [`skills/`](skills/) | Instructions for agents that drive the CLI |
| [`scripts/`](scripts/) | Test and support scripts |

## Documentation

- [Architecture](docs/architecture.md): layers, boundaries and data
- [How it works](docs/how-it-works.md): task lifecycle, waves, failures, observer
- [Operating](docs/operating.md): environment, commands, recovery
- [CLI skill](skills/zener-cli/SKILL.md): the CLI explained for an agent
- [AGENTS.md](AGENTS.md): rules for agents that change this repository

## Development

```bash
npm run typecheck
npm run test:db   # starts and removes its own Postgres container
```

Plain `npm test` refuses to run against the local database on port 15432.

## License

[MIT](LICENSE)
