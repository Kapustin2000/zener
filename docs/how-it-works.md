# How it works

One leaf is one run of a `pi` agent, in its own Herdr tab, for a single task. This page follows it from launch to close. The principle throughout: task status is determined by recorded events, never by what the agent says.

<p align="center">
  <img src="assets/task-lifecycle.svg" alt="One task in eight steps, from spawn to close, with lanes for the Herdr tab, the pi agent, the task state and the recorded events" width="100%"/>
</p>

## Leaf task lifecycle

```mermaid
sequenceDiagram
  autonumber
  participant Op as Orchestrator / operator
  participant CLI as harness CLI (lifecycle spawn)
  participant Adm as Admission
  participant ST as Postgres (event_stream)
  participant H as Herdr (tab, pane)
  participant L as pi (leaf)
  participant Obs as Observer

  Op->>CLI: spawn --agent-file --task-card --task-id ...
  CLI->>CLI: read AGENT.md, build system.md and task.md
  CLI->>Adm: admitOnce (gates, cap, power guard)
  Adm->>ST: admission events (spawn_evidence, child_admitted)
  Adm-->>CLI: admitted, or refusal with reason code
  CLI->>H: tab and pane, pi --append-system-prompt system.md @task.md
  H->>L: session start
  L->>ST: ADMISSION, progress (protocol and pi-hooks lines)
  L->>CLI: agents leaf-report --run-id --task-id --text
  CLI->>ST: leaf_report (write-before-deliver)
  Obs->>ST: read reports, monitor silence and limits
  Op->>ST: lifecycle complete --evidence leaf-report:id
  Op->>ST: admin verify
  Op->>H: lifecycle close (close the tab)
```

### 1. Spawn

`lifecycle spawn` is the only way to launch a leaf. Required flags: `--task-id`, `--agent-file`, `--task-card`, `--product`, `--provider`, `--model`, `--parent-session`, `--workspace`. Provider and model are required and never inherited: the route policy (`src/orchestration/dispatch/routing/policy.ts`) rejects empty or unknown pairs. The default leaf route is `zai-coding-cn/glm-5.3-flash`; `openai-codex` and `anthropic` models from the policy table are also allowed.

The engine reads the agent file (`src/gateway/spawn/agent-file.ts`) and builds two parts:

- **system.md** — the engine preamble + the body of `AGENT.md`; all relative `node packages/cli/harness.ts` calls are replaced with the absolute path to this checkout, and a "Reporting" footer with a ready-made `agents leaf-report --run-id <run> --task-id <task>` command is appended at the end;
- **task.md** — the task card (`--task-card`).

The files are written to `~/.zener/run/artifacts/<run_id>/` (the root can be overridden with `ZENER_RUN_ARTIFACTS_ROOT`), each at most 512 KB: anything larger is refused with `SPAWN_ARTIFACT_TOO_LARGE`, not truncated. After the run is closed the files are deleted; the durable evidence is the SHA-256 of both parts in admission.

`--dry-run` prints argv and launches nothing. `--launch-only` launches the leaf without the scheduler loop: the caller (the orchestrator) manages completion.

### 2. Admission

Manual launches (`--launch-only`) go through `src/gateway/admission/admission.ts`, with policy in `src/orchestration/schedule/admission/policy.ts`, and run every check below. The wave loop shares the lock, the total cap and the power guard. It checks path conflicts only between its own tasks, and does not run the provider-failure, probe or `GLOBAL_CEILING` checks. Checks run under an inter-process lock on Postgres data, so separate processes see the same slot counter:

- **Path conflict** (`PATH_CONFLICT`): the candidate's `owned_paths` overlap with the paths of an occupied slot (`--owned-path` on spawn).
- **Provider capacity** (`PROVIDER_CAPACITY`): a recent provider failure within a bounded window.
- **Unavailability probe** (`PROBE_UNAVAILABLE`): the latest probe marks the provider unavailable.
- **Concurrency cap** (`GLOBAL_CEILING`, `SCOPE_CAP`): occupied `>=` the effective cap. `--max-concurrency` is an integer from 1 to 18, default 10; an out-of-range value is rejected, not clamped. Occupancy is counted from events (leaf admission + pane binding) and released by a terminal event or `pane_reclaimed`.
- **Provider lane cap** (`LANE_CAP_REACHED`): a separate ceiling for the GLM lane (default 7), changed with `lifecycle amend-lane-cap`.
- **Power guard** (`POWER_GUARD_ON_BATTERY_LOW`): on macOS, on battery below 30 %, new launches are rejected. The observer reads `pmset -g batt` every 60 s and writes a state file; admission reads it. If the state is older than 3 minutes (the observer is not running), the guard is treated as unknown and does not block. Non-macOS or unreadable output: the guard is off.

A refusal is a named reason code and a CLI exit code, not silence. For each candidate the scheduler writes a `planner_decision` event with the reason.

### 3. Herdr: tab and pane

A dedicated tab (`makeTabLabel`) is created for each task, with a pane pinned to the `run_id`. Through `RuntimeGateway` (`src/runtime/herdr/`) the pinned argv is launched: `pi --provider … --model … --thinking …` with the pi-hooks extension and an environment filtered by policy. The `pane_lifecycle` event records the tab and pane binding.

### 4. Launching `pi`

The argv is built by `buildPinnedArgv` (`src/runtime/herdr/pi.ts`):

```
pi [-e <pi-hooks extension>] --provider P --model M --thinking T \
   --append-system-prompt <system.md> @<task.md>
```

`system.md` is appended to the `pi` system prompt, `task.md` is the leaf's first message. The extension `src/runtime/pi-hooks/harness-report.ts` is loaded inside the `pi` process only when `ZENER_PI_HOOKS_EXTENSION` points to it; the launch passes it the variables `ZENER_HOOK_TASK_ID`, `ZENER_HOOK_RUN_ID`, `ZENER_HOOK_PROTOCOL_OUTPUT_PATH`.

### 5. Protocol

The leaf and the engine communicate in lines (`src/communication/intercom/intercom.ts`):

- `ADMISSION provider=… model=… thinking=… session_id=… run_id=… task_id=…` — the leaf confirms the pinned fields; a mismatch is a refusal.
- progress and completion lines;
- `PI_SESSION_BOUND` — binds the `pi` session to the run (`agents bind-session`);
- from pi-hooks, into the task's protocol file: `HOOK_ADMISSION`, `PROVIDER_FAILURE`, `HOOK_PROGRESS`, `HOOK_TERMINAL`.

pi-hooks lines are additional integrity evidence: they do not create completion or failure themselves. The terminal decision is made by `leaf-report` and `lifecycle complete --evidence`. Unparseable output is a task error (`failed`, then `retryable`), not a loss of contact. Loss of contact (`contact_unknown`) is recorded only if the pane is alive while the leaf is silent. If `--protocol-dir` is set, the only protocol channel is the file; noisy pane output does not enter classification.

### 6. Leaf-report

At the end the leaf calls the command from the footer: `agents leaf-report --run-id R --task-id T --text "<summary>"`. The report is first written to Postgres as a `leaf_report` event, and only then delivered (write-before-deliver, independent of the broker). The orchestrator reads reports: `agents leaf-report poll --run-id R` or the blocking `wait` (with `--all`, `--timeout-s`), then marks one as read with `consume --report-id`. Modes: `send` (default), `poll`, `wait`, `consume`, `list`.

### 7. Verify, complete, close

- `lifecycle complete --task-id T --evidence leaf-report:<id>` records completion on real evidence. For a task in state `admitted/started/running` without a verified leaf-report it is refused (code 3). The only exception is `--evidence COMPLETED_WITHOUT_OBSERVED_START`.
- `admin verify --test-cmd "<command>"` runs the given check and records the result; without `--test-cmd` no check is run. In the wave loop the scheduler runs the task's own `check_command`; the slot is released only after verify.
- `lifecycle close --task-id T` closes the tab of a verified task; for a non-`verified` state or a protected tab (`--protect`) it is refused (code 3).

## Failures, retry, failover

- A failed launch or attempt moves to `failed`, then to `retryable`. In a wave a task gets at most three attempts (`MAX_SCHEDULER_ATTEMPTS`); after that it is marked `awaiting_orchestrator_decision`. Each `child_failed` event records the failure class and whether it is retryable. Manually: `lifecycle retry --task-id T`.
- Provider limit: `lifecycle failover` relaunches the leaf on an explicitly specified fallback route (`--task-id T`, `--scan` for all stuck ones, `--route-for provider/model`). The fallback route is taken only from the `FALLBACK_TABLE` table in `policy.ts` (never security/payments on GLM); each application writes a `route_failover` event. The agent file is taken from `--agent-file` or from the previous run's `spawn_evidence.agent_source_path`.
- Orphaned records: `void-admission`, `void-leaf-admission`, `reclaim-record`, `release-failed-pane`, `stop`; for a wave, `planning wave --recover --run-id R`. See [operating.md](operating.md).

## Waves

`planning wave --product P --parent-session S` reads the product's task graph from taskmgr (`readTaskmgrWaveRequests`) and plans it:

1. **DAG and planner** (`schedule/planning/planner.ts`): from tasks, dependencies, and owned paths it builds a `runnable_now` / `blocked` plan; a cycle in the graph is rejected (`CYCLE_REJECTED`). Blocking reasons are the codes `DEP_WAIT`, `CONTRACT_WAIT`, `PATH_CONFLICT`, `PROVIDER_CAPACITY`, and others; each decision is written as a `planner_decision`.
2. **Loop** (`schedule/loop.ts`): on each tick the scheduler gets the authoritative set of running tasks, admits a batch no larger than the cap, launches leaves (`dispatch/attempt/launch.ts`), reads the protocol, classifies the outcome, runs verify, releases the slot, and replans. Freed slots are refilled with new work (on by default).
3. **Agent:** the file is taken from `TaskRequest.agentFile`, otherwise from the wave's `--agent-file`; without a file the launch is rejected with `AGENT_FILE_INVALID`. The task card is the one given to `planning task create --task-card`; a relative path resolves against the current directory. A ready task without a readable card is refused with `TASK_GRAPH_MISSING_TASK_CARD` or `TASK_GRAPH_TASK_CARD_UNREADABLE`.

## Scheduled jobs

`sched` is time-based launching: each job is a task card plus a cron or interval, an explicit route and its own agent file. `sched tick --once` (run from cron/launchd) picks due jobs, decides `fire` / `defer` / `skip` under the owner's standing scope (parallelism cap, active hours, Codex budget, owner gate), claims the slot atomically in `scheduled_job_events`, and launches fired jobs through the same `lifecycle spawn --launch-only` path as any leaf.

## Orchestrator and observer

**Orchestrator inside the loop.** `lifecycle start-harness --task-id T --task-card directive.md --agent-file AGENT.md` admits and launches a pinned orchestrator: the same `pi` in a pane, but with a coordinator role. It calls `spawn --launch-only` itself, reads `leaf-report`, and does `complete`, `verify`, `close`. One orchestrator lives in the loop at a time (a singleton by pane identity, `src/runtime/lifecycle/orchestrator-singleton.ts`); there is no bypass flag, and a repeat admission is possible only after a terminal event or `pane_reclaimed`. The lane cap is raised and lowered by `lifecycle amend-lane-cap --as owner` without a restart; completion is recorded by `lifecycle orchestrator-end --run-id R --evidence …`.

**Observer.** `observer start` is a separate process with leader election, external to the orchestrator. It only reads the Store and writes observations; it does not change task state. On each tick (by default in follow mode: it watches all live orchestrators; `--run-id` pins a single run for debugging) it:

- wakes the orchestrator on unacknowledged operator mail (poke ladder, then operator notification);
- processes `leaf_report` and wakes the orchestrator exactly once per recorded leaf-report (only for reports from its own workspace);
- detects dead leaf panes, idleness, and provider limits (mode `providerFailover`: `off`, `poke`, `auto`);
- maintains the power guard (see the Admission section).

State is viewed with `observer status`.
