# `src/gateway` — gateway-facing seams

This is separate because the repository's Epic 9 seam rule makes CLI-facing orchestration a boundary: plain data enters and leaves, while Recorder, task, event, and pane internals stay behind it (`src/gateway/contract.ts:1`; `docs/architecture.md` has no additional gateway-specific rule beyond this seam). It also owns product identity and report-only projections rather than persistence or scheduling. (removed 2026-09-25;)

## Scope

**IS:** CLI/gateway contracts, admission and maintenance services, product/supervisor registry, report projections, reads, briefs, metrics, and composition. **IS NOT:** durable bytes (persistence), scheduling policy (orchestration), child-attempt execution (execution), or channel adapters (transport).

## Public API / Contracts

`contract.ts` defines plain-data `HarnessService` requests/outcomes; `composition/local-harness.ts` implements the seam; `reads/queries.ts` provides authorized read operations; registry modules resolve/register products; metrics and maintenance return explicit measured or named-unknown outcomes. Exit codes do not cross this boundary. (`reads/plan-source.ts`, which projected the latest recorded `planner_decision` event for the board's plan/concurrency views, moved to zener-board's `plan-source.ts` — its only consumers moved there with it, and `src/` must not depend on it. zener-board was split out 2026-09-25.)

## Dependencies — both directions

It depends on orchestration, persistence, evidence, runtime, and transport types. Reverse search command: `rg -n --glob '*.ts' --glob '!**/*.test.ts' 'from .*' src cli later`. Current callers include `cli/commands/run.ts:22`, `cli/commands/wave.ts:17`, and `harness/orchestration/control/runtime-bridge.ts:18`. A deliberate wrong-way edge is `src/store/repositories/registry-sql.ts:2-3` importing gateway registry types; the SQL adapter depends inward on the gateway contract.

## Internal structure

`admission/` gates; `registry/` product identity; `learning/` capture-only learning; `metrics/` report measures; `maintenance/` close/reconcile/orphan analysis; `composition/` service/runtime assembly; `reads/` authorized queries; `briefs/` brief lint; `protocol/` re-exports; root files hold contracts and compatibility seams.

## Usage example

`cli/commands/run.ts:418` calls `createLocalHarness({ ... })` after importing it from `src/gateway/composition/local-harness.ts` at line 22; the returned service is then used by the command to launch the requested run.

## Status / Glossary

Registry Postgres cutover is complete, but learning extraction remains owner-gated. `PRODUCT_UNKNOWN` is a named absence, not a guessed product. REPORT-ONLY projections never write or infer liveness. JSONL remains runtime authority until the owner-gated cutover; this README does not change that status.
