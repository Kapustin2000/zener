---
name: zener-cli
description: >-
  Operate the Zener engine CLI (packages/cli/harness.ts): start the in-loop
  orchestrator, spawn leaf agents from an agent file (AGENT.md),
  run a taskmgr wave, read status/logs/census, file and poll leaf-reports, send
  operator directives, recover stuck runs. Use when launching or supervising agents
  through the harness or checking harness health. Re-verify any flag against
  `node packages/cli/harness.ts <namespace> <verb> --help` before relying on it.
---

# Zener CLI

Entry: `node packages/cli/harness.ts <namespace> <verb> [flags]` from the repo root.
Every verb has `--help` (flags, required flags, example). Top-level `--help` lists all verbs.
Architecture and lifecycle: `docs/architecture.md`, `docs/how-it-works.md`, `docs/operating.md`.

Exit codes: `0` ok · `1` operational failure · `2` usage error · `3` policy refusal
(read the message on 3 — a gate said no; do not retry blindly).

## Roles — read first

- **In-loop orchestrator** — exactly one admitted agent per run, launched by
  `lifecycle start-harness`. It dispatches leaves with `lifecycle spawn`.
  If you were launched by `start-harness`, you ARE the orchestrator: never call it again.
- **Leaf** — launched by `spawn`; does one task card; reports with `agents leaf-report`.
- **Operator / supervisor** — reads evidence and sends directives (`comms message`);
  does not launch leaves itself unless explicitly asked to drive the control plane.

## Agents come from files

The engine has no agent catalog. Every launch takes `--agent-file <path>` to an
`AGENT.md`; see `examples/agents/`.
The engine wraps the file with its own preamble + leaf-report footer and records
`spawn_evidence` (agent_source_path, agent_id from the frontmatter, sha256 of the file).

## Launch

Orchestrator:
```
node packages/cli/harness.ts lifecycle start-harness --task-id <id> \
  --agent-file <orchestrator AGENT.md> --task-card <directive.md> \
  --provider <p> --model <m> --thinking <low|medium|high> [--product-id <id>]
```
The orchestrator route is pinned (`ORCHESTRATOR_PIN` in `src/runtime/herdr/pi.ts`); a mismatch refuses with exit 3. pi is the only agent runtime.

Leaf (the norm is `--launch-only`, then complete from the leaf's own report):
```
node packages/cli/harness.ts lifecycle spawn --task-id <id> --agent-file <AGENT.md> \
  --task-card <card.md> --product <id> --registry /dev/null \
  --provider <p> --model <m> --thinking <low|medium|high> \
  --parent-session <id> --workspace <herdr-workspace> [--parent-run <run>] [--cwd <dir>] \
  [--owned-path <path> ...] --launch-only [--dry-run] [--json]
```
- Provider and model are always explicit — never inherited, never defaulted.
- `--dry-run` records nothing and prints route, argv, agent source/id/hash, leaf-report footer.
- Without `--launch-only` spawn blocks until the child is terminal — avoid it from a tool
  call with a timeout.

Wave (taskmgr task graph of a product, DAG-ordered):
```
node packages/cli/harness.ts planning wave --product <id> --parent-session <id> \
  --agent-file <leaf AGENT.md> --registry /dev/null [--workspace <id>] [--max-concurrency N]
```

## Completion

The leaf's task card must end with filing its report — for a `--launch-only` child that
report is the only way completion is observed (the footer the engine appends says so):
```
node packages/cli/harness.ts agents leaf-report --run-id <run> --task-id <id> --text "<evidence>"
node packages/cli/harness.ts agents leaf-report poll --run-id <parent-run>          # orchestrator side
node packages/cli/harness.ts agents leaf-report wait --run-id <parent-run> [--all] [--timeout-s N]
node packages/cli/harness.ts agents leaf-report consume --run-id <run> --report-id <id>
node packages/cli/harness.ts lifecycle complete --task-id <id> --evidence leaf-report:<report_id>
node packages/cli/harness.ts lifecycle close --task-id <id> [--protect <csv>]    # only after verified
```

## Scheduled jobs
```
node packages/cli/harness.ts sched upsert --name N (--cron '<5 fields>' | --interval-ms MS) \
  --task-card <abs card.md> --agent-file <AGENT.md> --provider zai-coding-cn --model glm-5.3-flash --actor <you>
node packages/cli/harness.ts sched list | show --name N
node packages/cli/harness.ts sched pause | resume | rm --name N --actor <you>
node packages/cli/harness.ts sched tick --once [--dry-run]     # run from cron/launchd
```
Routes allowed for jobs: `zai-coding-cn/glm-5.3-flash` or `openai-codex/gpt-6-luna --thinking medium`.

## Observe (read-only, safe anytime)
```
node packages/cli/harness.ts observe status [--task-id <id>] [--json]
node packages/cli/harness.ts observe logs --task-id <id> [--limit N] [--follow]
node packages/cli/harness.ts observe census          # live panes vs admitted; exit 3 on OUT_OF_BAND
node packages/cli/harness.ts observe report | metrics | usage | decisions
node packages/cli/harness.ts observe dashboard [--once]
node packages/cli/harness.ts agents list | agents context --id <run>
```
`observe status` prints a `spawn_evidence` line per run: `agent_source`, `agent_id`,
`definition_hash`, `parent_run`.

## Directives to a live orchestrator
```
node packages/cli/harness.ts comms message --run-id <run> --target pi --text "<directive>" \
  --as <principal> | --identity-file <path>        # sender credential, see `comms principal`
node packages/cli/harness.ts comms message pump --run-id <run> --pi-session-id <session>
```
`send` alone only records in the Store; `pump` delivers and wakes an idle turn. The session
id is in `observe logs --task-id <id>` (`child_pi_session_binding`).

## Recovery
```
node packages/cli/harness.ts lifecycle retry --task-id <id>          # failed + retryable only
node packages/cli/harness.ts lifecycle stop --task-id <id> --run-id <run>
node packages/cli/harness.ts lifecycle failover --task-id <id> [--agent-file <AGENT.md>]  # provider-limited leaf
node packages/cli/harness.ts lifecycle void-leaf-admission --run-id <run> --pane-id <pane> --decision-id <id>
node packages/cli/harness.ts lifecycle release-failed-pane --help
```
`failover` reuses the old run's agent file from its `spawn_evidence`; pass `--agent-file`
when that file moved.

## Health check procedure

1. `observe census` — exit 0 + `clean=true` means live panes match admitted panes. On
   exit 3 check `UNTERMINATED_LIVE` first; `admitted_pane_missing` is often history.
2. `observe status` — current task states.
3. `observe report` — prose summary when asked for one.

Cite the command and the exact field (`census: UNTERMINATED_LIVE=0`), never "looks fine".

## Pitfalls

- `--registry <path>` is required with `--product` but never read (Postgres-only registry).
- Postgres is the only store. Tests refuse the live DB (port 15432): run `npm run test:db`.
- `AGENT_FILE_INVALID` = the agent file is missing/empty, or a wave task had no file and
  the wave got no `--agent-file`.
