# zener (ratatui) — Zener UI over the harness snapshot

Rust crate inside the harness repo. **Read-only; never touches the Store or `event_stream`.** It renders:
- the read-only JSON snapshot from `node packages/cli/harness.ts observe snapshot --json` (schema `zener-snapshot/1`, v1.1; validated by the producer and UI parser),
  refreshed every 5–10 s on a background thread; ALL logic (attribution by `tasks.productId`, status rules, stuck, progress, scope, project tree) is in the snapshot;
- on demand, when a task is opened: `observe task --task-id ID --json` (Markdown card, `task_state_events` history by task id, dependency graph from `task_dependencies`).

## Screens
- **core overview** (default): products (stacked open-status bar, progress %, !failed) · stuck (all products) · owner decisions · budgets + data notes. Enter opens a product.
- **Product view** (`--product ID`, locked; or from the overview): `1 Tree` project tree + project card (ABOUT · needs attention + oldest · open tasks per status as stacked bars, no % · last activity · AGENTS only when running)
  and `2 Board` by status (click a card / Enter opens the task: **Card** via `tui-markdown`, **History**, **Graph** via `ratatui-flow`).
- Keys: `Tab` `j/k` `h/l` `Enter` `Esc`/`u` `s` `?` `q`; mouse: click a product / group / card. Help: `?`.

## Build and run
```sh
export PATH=$HOME/.cargo/bin:$PATH
cd packages/tui-rs && cargo build --release
cd ../..                                                                 # run from the repo root (finds packages/cli/harness.ts)
packages/tui-rs/target/release/zener                                    # core overview on the live snapshot (refresh 10 s)
packages/tui-rs/target/release/zener --product demo                    # open ONE product
packages/tui-rs/target/release/zener --snapshot <snapshot.json> --max-seconds 120
packages/tui-rs/target/release/zener --once --keys "tab,l,l,l,l,enter" --product harness   # a text frame, no TTY
packages/tui-rs/target/release/zener --help
```
Tests: `cargo test --manifest-path packages/tui-rs/Cargo.toml` (24 unit, contract, frame, mouse, scope, and Mermaid checks); `npm run test:db -- --runInBand packages/tui/zener packages/cli/commands/observe/snapshot.test.ts` checks the TypeScript snapshot/task-detail builders and CLI. The UI and snapshot commands are read-only; the UI never opens a database connection itself.
Dependencies: ratatui 0.30, crossterm 0.29, serde/serde_json, tui-markdown 0.3, ratatui-flow 0.1; dev: meraid 0.2. No system installs.
