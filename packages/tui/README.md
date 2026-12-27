# `packages/tui` (`@zener/tui`) — pure dashboard engine

The data layer, tree, entity-detail builder, and Ink render/app modules behind
`harness observe dashboard`, split out of `packages/cli/commands/observe/dashboard.ts`
into their own workspace (v0 minimal honest split, owner decision). See
`dashboard/README.md` for the full module map, including the 2026-09-27 migration to
Ink (hand-rolled ANSI render engine, pi-tui prototype, v1 legacy flat-tab UI, and v3
pages mode all deleted — v2 Explorer is the sole surviving UI).

## Scope

**IS:** everything under `dashboard/` except `data.test.ts` (the CLI's own thin
Command wrapper's test — stays in `packages/cli`, seeds through the real `taskmgr` CLI
command, a genuine CLI-only dependency). All of it reads the Store directly
(`#src/store`, `#src/gateway/*` — kernel imports, allowed) but has **zero imports from
`@zener/cli`**.

**IS NOT:** flag parsing, `--help` text, or the `Command`/`CommandContext` dispatch
contract — those stay in `packages/cli/commands/observe/dashboard.ts`, which calls
straight into this package via the workspace-linked `node_modules/@zener/tui` symlink
(`npm install`, no new runtime dependency).

## The `DashboardCtx` seam

Everywhere this package used to take `CommandContext` (packages/cli's own frozen
contract type), it now takes a local, structural `DashboardCtx` (`dashboard/types.ts`):
`{ now?, abortSignal?, eventReader? }` — the exact fields actually read. `packages/cli`'s
real `CommandContext` is a superset and satisfies it at every call site with no cast.

## Ink

`ink`/`react`/`ink-testing-library` are real dependencies of this package (see its own
`package.json`) — a root-level `overrides` entry in the repo's top-level `package.json`
pins `ink`'s and `ink-testing-library`'s own `react` peer to `18.3.1` (a monorepo-wide
react@19 pulled in transitively by an unrelated `prisma` devDependency would otherwise
collide, since ink-testing-library resolves `ink` via plain Node module resolution
starting from its own install location, which must share a single hoisted copy at repo
root with everything that needs it).

No JSX: Node's native TypeScript type-stripping (this repo's runtime, zero build step)
erases types but does not transform JSX syntax. Every Ink component is
`h(Component, props, ...children)` (`h` = `React.createElement`).

## Tests

Most `dashboard/**/*.test.ts` files live here with their production module. The
exception that stays in `packages/cli/commands/observe/dashboard/`: `data.test.ts`
(seeds through the real `taskmgr` CLI command). The flag/`--once`/`--help` tests live
in `packages/cli/commands/observe/dashboard.test.ts`. See
`tests/parity/moves/packages-split-cli.json` and `packages-split-tui.json` for the
historical file/test moves recorded for `jest-parity` (predates this migration; the v1/
pages-mode test files those records reference no longer exist).
