# Zener documentation

Zener is a multi-agent orchestration engine ("the harness"). It plans work, launches leaf agents (`pi`) in Herdr panes, records every decision and result in an append-only Postgres event store, and provides a CLI for observation and recovery.

- **What the engine does:** takes a task graph (taskmgr), decides what can be launched (dependencies, concurrency cap, path conflicts, power guard), launches a leaf, accepts its report, verifies the result, and closes the task. The fact of launch, progress, and completion is an event in Postgres, not the agent's word.
- **What the engine does not do:** it does not keep an agent catalog. An agent definition is a file (`AGENT.md`) whose path is passed with the `--agent-file` flag. Examples are in `examples/agents/`.
- **Entry point:** `node packages/cli/harness.ts <namespace> <command> [flags]` (script `npm run harness:cli`).

## Documents

| File | Covers |
|---|---|
| [architecture.md](architecture.md) | layers, what each layer owns and does not own, dependency direction, key data |
| [how-it-works.md](how-it-works.md) | lifecycle of a single leaf task from `spawn` to `close`, failures and retry, waves, orchestrator and observer |
| [operating.md](operating.md) | how to operate: environment, launch, observation, recovery, tests, migrations |

For the commands themselves, the source of truth is `node packages/cli/harness.ts --help` and `<namespace> <command> --help`.
