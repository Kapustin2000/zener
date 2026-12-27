# Architecture

<p align="center">
  <img src="assets/architecture.svg" alt="Zener's layers over Postgres call Herdr to create tabs, run pi, list panes and close them; pi, pinned to a provider, model and thinking level, answers with agents leaf-report" width="100%"/>
</p>

The engine is a CLI (`packages/cli`) on top of a set of layers in `src/`. All layers write to and read from one store: Postgres. State lives only there; Herdr panes and `pi` processes are executors, not a source of truth.

## Layers

```mermaid
flowchart TB
  CLI["packages/cli<br/>argument parsing, exit codes"]
  TUI["packages/tui<br/>terminal dashboard (read-only)"]
  GW["src/gateway<br/>service seam, admission, spawn, reads, registry"]
  ORCH["src/orchestration<br/>planner, loop, control, dispatch, observe"]
  COMM["src/communication<br/>intercom, mailbox, leaf-report"]
  RT["src/runtime<br/>Herdr, census, pi-hooks, power guard"]
  STORE["src/store<br/>event_stream, taskmgr, executions"]
  CFG["src/config<br/>env.ts"]
  PG[("Postgres")]

  CLI --> GW
  TUI --> STORE
  CLI --> TUI
  GW --> ORCH
  GW --> COMM
  GW --> RT
  ORCH --> COMM
  ORCH --> RT
  COMM --> RT
  ORCH --> STORE
  COMM --> STORE
  GW --> STORE
  RT --> STORE
  STORE --> PG
  GW --> CFG
  ORCH --> CFG
  STORE --> CFG
```

### `src/orchestration` — decisions and lifecycle

- **Owns:** task graph planning (DAG, `schedule/planning/planner.ts`), the scheduler loop (`schedule/loop.ts`), admission policy and limits (`schedule/admission/`, `control/admission/`), the task state machine (`core/task.ts`), `Recorder` (`core/recorder.ts`), execution of a single attempt: route selection, launch, collection, classification, retry, verify (`dispatch/`), the external observer (`observe/`), the periodic job scheduler (`scheduler/`).
- **Does not own:** launching processes and panes (that is `runtime`), protocol formats (that is `communication`), SQL and schema (that is `store`).

### `src/runtime` — launch and panes

- **Owns:** the Herdr adapter (`herdr/`: tabs, panes, launch argv), the `RuntimeGateway` port (`ports/`), pane census (`census/`), pane events (`telemetry/`), the pi launch profile (`herdr/pi.ts`: argv, orchestrator pin; pi is the only agent runtime), the `pi-hooks/harness-report.ts` extension, the power guard (`power/`), the orchestrator singleton (`lifecycle/`).
- **Does not own:** decisions about what to launch, or storage. The scheduler chooses the work; this layer only provides safe argv, environment, and pane mechanics.
- `pi-hooks/` runs inside the `pi` process, so it imports nothing from `src/` (only Node and files in its own folder).

### `src/gateway` — service seam

- **Owns:** the `HarnessService` contract with plain data in and out (`contract.ts`), service assembly (`composition/local-harness.ts`), launch admission (`admission/`), building an agent launch from a file (`spawn/`), authorized reads (`reads/`), the executions projection (`executions/`), the taskmgr projection (`taskmgr/`), the product registry (`registry/`), metrics and maintenance, task card lint.
- **Does not own:** storage bytes, planning policy, attempt execution. Exit codes do not pass through this seam; the CLI chooses them.

### `src/communication` — protocol and delivery

- **Owns:** parsing protocol lines `ADMISSION`, progress, completion, `PI_SESSION_BOUND`, and the pi-hooks lines `HOOK_ADMISSION`, `PROVIDER_FAILURE`, `HOOK_PROGRESS`, `HOOK_TERMINAL` (`intercom/`); the operator mailbox (`mailbox/`); leaf-report as a durable event (`delivery/`); masking secrets in free text.
- **Does not own:** planning, pane lifecycle, the store schema, CLI command implementations.

### `src/store` — storage

- **Owns:** the Postgres connection (`pool.ts`, `adapters/`), the append-only event stream (`event-store/`, `session-writer.ts`), repositories (`repositories/`: event stream, taskmgr, executions, product registry), store authority selection (`store-authority.ts`: only `postgres` is allowed), generated Kysely types.
- **Does not own:** business rules. The schema is described in `src/prisma/schema.prisma`, migrations are in `src/prisma/migrations/`.

### `src/config`

`env.ts` is the only place that reads environment variables (except `pi-hooks`, which read `ZENER_HOOK_*` directly). The `.env` file is loaded once by calling `loadEnv()` from the CLI; real environment variables take precedence over the file. Tests do not read `.env`.

### `packages/cli`

Flag parsing and dispatch: `<namespace> <command>`, commands are loaded lazily (`commands/<namespace>/`). A single exit code scheme: `0` success, `1` operational error, `2` usage or validation error, `3` policy refusal. The CLI contains no planning or storage logic; it calls `gateway`.

### `packages/tui`

Pure presentation modules for `observe dashboard` (view-model, tree, Ink rendering). Reads the store only, with no CLI imports.

## Dependency direction

Intended direction: `cli → gateway → orchestration / communication / runtime → store → config`. `store` and `config` know nothing about the upper layers. The code has a few reverse edges, mostly type-only (for example, the registry SQL adapter imports registry types from `gateway`, `orchestration/observe` uses `communication` contracts); no new reverse dependencies are added.

## Key data

- **`event_stream`** — the single source of truth, append-only. A row has: `session_id` + `session_seq` (a unique pair), `event_type`, `run_id`, `task_id`, `agent_id`, the raw event bytes and their SHA-256, and secret-redaction flags. The hash-chain columns (`previousEventSha256`, `eventSha256`) are nullable and no longer written; older chained rows are still verified on read. Everything the engine knows about a run is derived from events: `planner_decision`, `child_admitted`, `child_started`, `child_completed`, `child_failed`, `pane_lifecycle`, `leaf_report`, and others.
- **taskmgr hierarchy** — `product → project → prd → epic → story → task` (tables `products`, `projects`, `prds`, `epics`, `stories`, `tasks` in the `public` schema). A task has dependencies (`task_dependencies`), parallelism hints (`task_parallel_hints`), a card (`task_card_path`), a check command (`check_command`), owned paths (`owned_paths`), and required provider/model/thinking. Status change history is in `task_state_events`. CLI: `planning product|project|prd|epic|story|task`.
- **Executions** — the `agent_executions` projection (one row per `run_id`), built by the projector from `child_*` and `pane_lifecycle` events. Read with the `observe executions` command; caught up with `agents projector`.
- **Task states at runtime** (`core/task.ts`): `admitted → started → running → completed`, `failed → retryable`, `running → contact_unknown` (only when a live pane goes silent), `completed | failed → verified → pane_reclaimable`. Invalid transitions are rejected by name.

## Boundary with agent definitions

The engine does not know which agents exist. An agent is a file (`AGENT.md` with frontmatter `canonical_name`, `agent_id`); `examples/agents/` has three to start from. An operator, orchestrator, or skill picks a file and passes its path:

- `lifecycle spawn --agent-file <path>`, `lifecycle start-harness --agent-file <path>`, `planning wave --agent-file <path>` (the default for all tasks in the wave; an individual task may have its own `TaskRequest.agentFile`);
- scheduled jobs (`sched upsert --agent-file <path>`) store the file per job;
- `lifecycle failover` takes `spawn_evidence.agent_source_path` from the previous run if no path is given.

The file is read by `src/gateway/spawn/agent-file.ts`: the name comes from `canonical_name` (otherwise from the file or folder name), `agent_id` from the frontmatter, `definition_hash` is the SHA-256 of the bytes. The engine itself wraps the file (preamble + footer with the `agents leaf-report` command bound to `run_id` and `task_id`) and writes `spawn_evidence` into the admission event: `module`, `cwd_realpath`, `agent_source_path`, `agent_id`, `definition_hash_chunks`, `parent_run`.
