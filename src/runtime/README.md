# `src/runtime` — launching pi in Herdr panes

Process and pane mechanics. The scheduler decides what runs; this layer only builds the pinned
command line, launches it in a Herdr pane, and observes panes. pi is the only agent runtime.

## Layout

- `herdr/` — the Herdr adapter: `herdr-cli.ts` (CLI calls), `herdr-tab.ts` (tabs, `buildPinnedArgv`,
  `renderPaneCommand` quoting, `runPinned`), `herdr-gateway.ts` (`HerdrRuntimeGateway`),
  `pi.ts` (pi argv, `ORCHESTRATOR_PIN`, version probe), `identity-preamble.ts` (the
  "You are run_id=… role=…" first-message prefix), `pane-read.ts`.
- `ports/` — the `RuntimeGateway` port (`runtime-gateway.ts`) and `run-agent.ts`; orchestration code
  depends on the port, not on Herdr.
- `census/` — live panes vs admitted panes (`pane-census.ts`).
- `telemetry/` — pane lifecycle events.
- `pi-hooks/` — the `harness-report.ts` extension loaded into pi; imports nothing from `src/`.
- `power/` — power guard (defer launches on low battery).
- `lifecycle/` — the orchestrator singleton guard used by `start-harness`.

## Rules

- The recorded argv is evidence: raw values, no quoting; quoting happens only in
  `renderPaneCommand` at the shell boundary.
- The orchestrator route is pinned (`ORCHESTRATOR_PIN`); there is no bypass flag.
