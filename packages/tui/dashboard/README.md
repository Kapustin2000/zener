# `harness observe dashboard` — module map

design decision 2026-09-27: move the UI to Ink (github.com/vadimdemedes/ink), delete the
hand-rolled ANSI render engine, the `@earendil-works/pi-tui` prototype
(`zener-tui-proto/`), the v1 legacy flat-tab UI (`needs`/`projects`/`epics`/`tasks`/
`usage`/`events` tabs, its command grammar, `render/`), and the v3 pages drill-down mode
(`pages/`). **v2 "Style-1 explorer" is now the sole UI** — a lazygit-style persistent tree
(project → prd → epic → story → task) plus a detail pane that follows the selection
through two views (Overview/Usage).

This is a read-only, in-process Store view — no HTTP, no websocket, no browser (owner
ruling, unchanged from before this migration).

## Why Ink, why no JSX

Two throwaway design-comparison prototypes preceded this decision (`zener-tui-ink/` and
the deleted `zener-tui-proto/`, see their git history and `docs/research/
tui-engine-research.md`): pi-tui has no styling API of its own (every pixel was content
this codebase wrote by hand — the same fragility class as the deleted hand-rolled
engine, and it broke on a genuine two-column layout a manual ANSI string-zip approach
can't reconcile), while Ink's real Yoga flexbox layout engine handles that same layout
correctly for free. The owner's call: adopt Ink, delete both alternatives.

**No JSX anywhere in this package.** This repo's runtime model is Node's native
TypeScript type-stripping (`packages/cli/harness.ts`'s own header: "Erasable types
only" — deliberately zero build step). JSX is a syntax TRANSFORM, not type erasure —
Node's `--experimental-strip-types` rejects it outright (verified empirically: a
trivial `.tsx` file throws `SyntaxError: Unexpected token '<'`). Every Ink component
here is `h(Component, props, ...children)` (`h` = `React.createElement`, aliased in
`ink-theme.ts`) instead.

## Files

```
types.ts                 shared types: DashboardCtx, SourceIdentity, Freshness,
                          FreshnessProbe, StoreUnavailable, Usage*
data.ts                   isUsageEvent/buildUsageSummary/buildEventRows (usage
                          aggregation, reused by entity-detail.ts) and
                          probeFreshness/freshnessProbesEqual (the cheap "has
                          anything changed" poll-skip check the Ink app's refresh
                          loop reuses)
tree.ts                   fetchTreeRows/buildTree/findNode/flattenTree/
                          defaultCollapsedSet — the persistent left tree
explorer-types.ts         ExplorerTree/TreeNode/EntityCardFields/OverviewDetail/
                          UsageDetail/LiveWorkEntry/etc — the v2 data shapes
entity-detail.ts          buildOverviewDetail/buildUsageDetail — the detail pane's
                          per-view data for the tree's current selection
explorer-data.ts          buildExplorerFrameData — assembles one stateless frame's
                          worth of data (tree + selection + detail), used by --once
explorer-demo-fixture.ts  DEMO_TREE/demoDetail — the static --demo fixture (ZERO
                          Store/kysely/pg imports, transitively)
ink-theme.ts              color palette, statusColor, Bar/ClassPill/StatChip/NoValue
                          — small presentational primitives
ink-components.ts         the component tree: TreePane, EntityCard (two-column body
                          — Ink's flexbox reconciles unequal column heights, the one
                          thing the deleted hand-rolled/pi-tui approach could not do
                          correctly), LiveWorkRow, OverviewPane, UsagePane,
                          ExplorerFrame (the composing frame both --once and the
                          live app use)
ink-app.ts                entry points: ExplorerApp (the interactive component —
                          poll loop + useInput, parameterized over a real-Store or
                          static-demo data source), runInteractiveInk,
                          runInteractiveDemoInk, renderOnceInk, renderOnceDemoInk
```

## Tree scrolling

The Overview tree keeps its current top row while selection remains visible. It scrolls only when selection crosses a viewport edge, in either direction; moving selection does not recenter the tree on every arrow key.
The Overview KPI strip stays mounted while selection details load; unavailable selected values show `updating` until the new detail arrives, so arrow navigation does not remove the strip or change the frame height.

## State marker (glyphs)

There is no separate glyph module. Every status renders the same `●` bullet; color
(`ink-theme.ts`'s `statusColor`) carries the state distinction (green=verified,
cyan=running, red=blocked, gray=other) — a decision made before this migration (owner
reviewed a five-symbol "state alphabet" on 2026-09-25 and dropped it) and carried over
unchanged.

## `--demo` gate

`observe dashboard --demo` renders from `explorer-demo-fixture.ts`'s static
`DEMO_TREE`/`demoDetail` — ZERO Store connections, works fully with Postgres/Docker
down or absent. Same navigation grammar as the live path (arrows, expand/collapse, Tab
switch view, q/Esc quit).

Proof mechanism: weaker than before this migration, and worth naming honestly. The
deleted `demo.test.ts`/`explorer-demo.test.ts` did a static import-graph scan starting
at a Store-import-free ENTRY FILE (`demo.ts`/`explorer-demo.ts`), which worked because
the demo and live paths were separate files. `ink-app.ts` now holds BOTH paths in one
file (it imports `Db` etc. at the top, for the live path's own use), so a whole-file
import scan would false-positive. The real guarantee is narrower and verified by
inspection instead: `demoDataSource()` (and `renderOnceDemoInk`) only ever call
`explorer-demo-fixture.ts`'s pure functions — never `new Db()`, never `fetchTreeRows`.
`explorer-demo-fixture.ts` ITSELF still has zero Store/kysely/pg imports (verifiable by
reading its own import list, unchanged from before this migration).

## `ZENER_MOCK_DETAILS=1`

Read via `src/config/env.ts`'s `env.dashboard.mockDetails` (not a raw `process.env`
read — see `src/config/env-boundary.test.ts`'s ratchet). Gates whether
`entity-detail.ts`'s builders fill sections lacking real backend data (cost,
dependencies, live-work) with plausible fake values — every mock value tagged
`· mock` by the renderer, never indistinguishable from real evidence. Orthogonal to
`--demo` (which swaps the entire data source; this flag instead patches gaps in real-
Store detail rendering).

## What was deleted, and why it's safe

- **v1 legacy flat-tab UI** (`render/`, `grammar/`, `demo.ts`, `demo-fixture.ts`,
  `needs-you.ts`, `entity-card-render.ts`'s v1-adjacent helpers, `interactive.ts`'s
  `legacy`/`pages` modes): no functionality was ported forward — the owner's explicit
  scope decision was "only v2 Explorer" when asked. `--tab` and the `dashboard
  commands` CLI subcommand no longer exist.
- **v3 pages drill-down mode** (`pages/`): same decision — not reachable from any CLI
  flag before this migration either (only via an in-session `v` keypress), dropped
  entirely.
- **`diff.ts`** (the hand-rolled ANSI diff-repaint composer): obsolete once Ink owns
  the render loop.
- **`zener-tui-proto/`** (the pi-tui prototype): a throwaway design-comparison
  artifact, never wired into the production CLI, zero external consumers.

`data.ts`/`types.ts` were TRIMMED, not deleted — the functions/types the v2 Explorer's
data layer actually reuses (`isUsageEvent`/`buildUsageSummary`/`buildEventRows`/
`probeFreshness`/`freshnessProbesEqual`; `SourceIdentity`/`Freshness`/`FreshnessProbe`/
`StoreUnavailable`/`EventRow`/`UsageSummary`/`DashboardCtx`) survive; the v1-only
ViewModel/EntityRow/CensusSummary/DashboardTab/NeedsYouItem shapes do not.
