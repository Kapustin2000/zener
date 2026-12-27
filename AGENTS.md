# AGENTS.md — working on Zener

Zener is an orchestration engine: it plans work, launches `pi` leaf agents in Herdr panes, and records every decision and result in an append-only Postgres event store. Start with `docs/architecture.md`, `docs/how-it-works.md`, `docs/operating.md`. The CLI skill is `skills/zener-cli/SKILL.md`.

## Stack

- TypeScript on Node >= 22.18 with built-in type stripping: erasable types only (no `enum`, no parameter properties, no `namespace`).
- Postgres is the only store. No JSONL, no dual mode.
- Tests: Jest only. Run `npm run typecheck` and `npm run test:db` (disposable Postgres in Docker). Plain `npm test` refuses the live database (port 15432).
- Migrations live in `src/prisma/migrations/` and are applied manually with `npx prisma migrate deploy`.

## Rules that are decided — do not re-decide

- pi is the only agent runtime. The orchestrator route is pinned in `src/runtime/herdr/pi.ts` (`ORCHESTRATOR_PIN`); anything else is refused with exit 3, no bypass flag.
- Leaf routes: exactly `LEAF_ROUTE_ALLOWLIST` in `src/orchestration/dispatch/routing/policy.ts`. Provider and model are always explicit; the default leaf is `zai-coding-cn/glm-5.3-flash`. Opus is never a leaf. Read the file, not a summary.
- Concurrency: default cap 10 (`MAX_CONCURRENCY_DEFAULT`), GLM lane capped at 7. An `admitted` record without a `pane_id` is not a running agent.
- Agents are files: every launch takes `--agent-file` (an `AGENT.md`, see `examples/agents/`). The engine keeps no agent catalog and no content templates.
- Launch children only through `lifecycle spawn`. Direct `pi`/Herdr launches are out of band.

## Evidence discipline

- `EXACT`, `APPROXIMATE` and `UNKNOWN` are never blended. A missing value is a named absence with a reason, never a zero.
- A start or a completion is an event in the Store, never an agent's claim. Never fabricate a status.
- A green test run is a hypothesis: check the diff, check that something actually calls the code, and re-run the check yourself rather than trusting a sub-agent's report.

## Code and git

- Code style: types in their own files, plain functions; classes only for real state.
- Read a module and its tests before changing it; never invent files, symbols or dependencies.
- Small commits with explicit pathspecs. Never bundle another agent's in-flight work.
- Repo-facing text (README, docs, skills, comments) is in English.
- Never drop or rewrite schemas in the live database without checking who uses them: `zener_disposable_*` schemas can be another agent's working environment.

## Orchestrator role

- Coordinate, don't implement: delegate to leaves with an explicit `--agent-file`, task card, absolute paths and constraints.
- Set `--provider`/`--model` on every spawn; nothing is inherited.
- A `--launch-only` leaf completes through its own `agents leaf-report`, then `lifecycle complete --evidence leaf-report:<id>`.
- Security- or data-loss-ambiguous situations are stopped and raised in the run's final report, never guessed.
