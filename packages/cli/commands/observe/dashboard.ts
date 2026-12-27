// packages/cli/commands/observe/dashboard.ts — `harness observe dashboard`: flag parsing,
// HELP text, and dispatch for the Ink-based read-only TUI over the Store (design decision
// 2026-09-27: move the UI to Ink; the hand-rolled render engine, pi-tui prototype, v1
// legacy flat-tab UI, and the pages/ drill-down mode are all deleted — v2 Explorer is now
// the sole UI, rendered by @zener/tui's ink-app.ts). Poll refresh defaults to 400ms (clamp
// 250..500 via --interval-ms).
//
// The engine itself (view-models, tree, entity-detail, and the Ink render/app layer)
// lives in @zener/tui — a pure package with zero imports from this one (v0 minimal honest
// split, owner decision). This file is the thin CLI verb: it parses flags/argv (a
// CLI-only concern — `Command`/`CommandContext` are this package's own frozen contract,
// docs/contracts/CLI-CONTRACT.md) and calls straight into @zener/tui's exported functions.
//
// `--once` renders a single frame to stdout (no interactivity) and exits — used for tests
// and smoke checks, never for interactive use.

import type { Command, CommandContext, CommandResult } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import { EXPLORER_VIEWS } from '@zener/tui/dashboard/explorer-types.ts';
import type { ExplorerView, Selection, TreeNodeKind } from '@zener/tui/dashboard/explorer-types.ts';
import { renderOnceInk, renderOnceDemoInk, runInteractiveInk, runInteractiveDemoInk } from '@zener/tui/dashboard/ink-app.ts';
import { readFile } from 'node:fs/promises';
import { readAllEvents } from '../../../../src/gateway/reads/queries.ts';
import { Db } from '../../../../src/store/index.ts';
import { listEntity } from '../../../../src/gateway/taskmgr/read-entity.ts';
import { listTaskStateEventsForEntity } from '../../../../src/store/repositories/taskmgr/task-state-event.ts';
import { taskmgrSchema } from '../../../../src/store/repositories/taskmgr/schema.ts';
import { buildMissionSnapshot, renderMissionControl, type MissionQuota, type MissionTaskmgrData } from '@zener/tui/dashboard/mission-control.ts';
import { runLiveRefresh } from '@zener/tui/dashboard/live-refresh.ts';
import { withLiveTails } from '@zener/tui/dashboard/live-tails.ts';
import { loadDashboardConfig, saveDashboardConfig } from '@zener/tui/dashboard/dashboard-config.ts';
import { isGroupMode } from '@zener/tui/dashboard/tab-groups.ts';
import { GROUP_KEYBINDINGS, handleGroupKey, type GroupViewState } from '@zener/tui/dashboard/group-commands.ts';
import { createHerdrPaneTextSource } from '../../../../src/runtime/herdr/pane-read.ts';
import type { PaneTextSource } from '../../../../src/runtime/ports/runtime-gateway.ts';

const MIN_INTERVAL_MS = 250;
const DEFAULT_INTERVAL_MS = 2000;

export const VALUE_FLAGS = ['interval-ms', 'view', 'select', 'quota-file', 'group-mode'] as const;
export const BOOL_FLAGS = ['once', 'help', 'demo', 'mission'] as const;

const HELP = `harness observe dashboard — read-only live TUI over the Store (Ink)

Usage: node packages/cli/harness.ts observe dashboard [flags]

Flags:
  --interval-ms N  poll interval in ms, minimum ${MIN_INTERVAL_MS} (default ${DEFAULT_INTERVAL_MS})
  --once           render one frame to stdout and exit
  --mission        render Mission Control (Store-only owner view)
  --quota-file PATH  owner-provided quota JSON for Mission Control
  --demo           render from a static fixture, ZERO Store connections — works fully with
                    Postgres/Docker down or absent. Same navigation grammar either way.
  --view <${EXPLORER_VIEWS.join('|')}>  explorer view for --once (default overview)
  --select <kind:id>  explorer tree selection for --once, e.g. task:dash-task-1
                       (kind is one of project|prd|epic|story|task; defaults to the first node)

Keys (interactive): q or Esc quit · ↑/↓ move selection · → or Enter expand ·
← collapse (or go to parent if already collapsed/a leaf) · Tab switch view (Overview/Usage).
`;

function clampInterval(n: number): number {
  return Math.max(MIN_INTERVAL_MS, Math.round(n));
}

function parseView(raw: string | true | undefined): ExplorerView | undefined {
  if (typeof raw !== 'string') return undefined;
  return (EXPLORER_VIEWS as readonly string[]).includes(raw) ? (raw as ExplorerView) : undefined;
}

const TREE_NODE_KINDS: readonly TreeNodeKind[] = ['project', 'prd', 'epic', 'story', 'task'];

/** `--select <kind:id>` — an explicit "kind:id" pair (unambiguous across the four tables).
 * A bare id with no `kind:` prefix is refused (exit 2): ids are not guaranteed unique
 * across project/epic/story/task, so guessing would silently pick the wrong entity. */
function parseSelect(raw: string | true | undefined): { ok: true; value: Selection | undefined } | { ok: false; error: string } {
  if (typeof raw !== 'string') return { ok: true, value: undefined };
  const idx = raw.indexOf(':');
  if (idx < 0) return { ok: false, error: '--select must be <kind:id>, e.g. task:dash-task-1' };
  const kind = raw.slice(0, idx);
  const id = raw.slice(idx + 1);
  if (!TREE_NODE_KINDS.includes(kind as TreeNodeKind) || id.length === 0) {
    return { ok: false, error: `--select kind must be one of ${TREE_NODE_KINDS.join('|')}, with a non-empty id` };
  }
  return { ok: true, value: { kind: kind as TreeNodeKind, id } };
}

export const dashboard: Command = async (ctx: CommandContext): Promise<CommandResult> => {
  const parsed = parseFlags(ctx.argv, { value: VALUE_FLAGS, boolean: BOOL_FLAGS });
  if ('error' in parsed) {
    ctx.stderr(`harness dashboard: ${parsed.error}`);
    return { exitCode: 2 };
  }
  const flags = parsed.parsed.flags;
  if (flags.has('help')) {
    ctx.stdout(HELP);
    return { exitCode: 0 };
  }

  let intervalMs = DEFAULT_INTERVAL_MS;
  const intervalFlagRaw = flags.get('interval-ms');
  if (typeof intervalFlagRaw === 'string') {
    const n = Number(intervalFlagRaw);
    if (!Number.isFinite(n) || n <= 0) {
      ctx.stderr('harness dashboard: --interval-ms must be a positive number');
      return { exitCode: 2 };
    }
    intervalMs = clampInterval(n);
  }

  if (flags.has('mission') || flags.get('view') === 'mission') {
    try {
      const events = await readAllEvents(undefined, ctx.eventReader?.());
      const db = new Db();
      let taskmgr: MissionTaskmgrData;
      try {
        const kdb = db.kyselyDb;
        const [projects, tasks, products, epics] = await Promise.all([
          listEntity(kdb, 'project', {}, 10000),
          listEntity(kdb, 'task', {}, 10000),
          listEntity(kdb, 'product', {}, 10000),
          listEntity(kdb, 'epic', {}, 10000),
        ]);
        const transitions: Record<string, unknown>[] = [];
        for (const task of tasks) {
          const id = typeof task.id === 'string' ? task.id : undefined;
          if (id) transitions.push(...await listTaskStateEventsForEntity(kdb, taskmgrSchema(), 'task', id) as unknown as Record<string, unknown>[]);
        }
        taskmgr = { projects, tasks, products, epics, transitions };
      } finally { await db.close(); }
      let quotas: MissionQuota[] = [];
      const quotaPath = flags.get('quota-file');
      if (typeof quotaPath === 'string') {
        const parsedQuota = JSON.parse(await readFile(quotaPath, 'utf8')) as { providers?: Record<string, MissionQuota> };
        quotas = Object.entries(parsedQuota.providers ?? {}).map(([provider, q]) => ({ provider, window: String(q.window), remaining_pct: Number(q.remaining_pct), resets_at: String(q.resets_at) }));
      }
      // Persisted group mode (default by-product); --group-mode overrides for this run only.
      const groupFlag = flags.get('group-mode');
      if (typeof groupFlag === 'string' && !isGroupMode(groupFlag)) { ctx.stderr('harness dashboard: --group-mode must be by-product|by-goal|flat'); return { exitCode: 2 }; }
      let view: GroupViewState = { mode: typeof groupFlag === 'string' && isGroupMode(groupFlag) ? groupFlag : loadDashboardConfig().groupMode, tabIndex: 0, pages: {} };
      // READ-ONLY terminal text for census-admitted live panes only (lanes are census-gated).
      const paneText: PaneTextSource = (ctx as unknown as { paneTextSource?: PaneTextSource }).paneTextSource ?? createHerdrPaneTextSource();
      let current = buildMissionSnapshot(events as never, ctx.now?.() ?? new Date(), quotas, taskmgr);
      const frame = (): string => renderMissionControl(current, { groupMode: view.mode, pages: view.pages, tabIndex: view.tabIndex }).join('\\n');
      const load = async (evs: typeof events): Promise<void> => {
        const snap = buildMissionSnapshot(evs as never, ctx.now?.() ?? new Date(), quotas, taskmgr);
        current = view.mode === 'flat' ? snap : await withLiveTails(snap, paneText);
      };
      await load(events);
      const snapshot = frame();
      for (const line of snapshot.split('\\n')) ctx.stdout(line);
      if (!flags.has('once')) await runLiveRefresh({
        intervalMs, initial: snapshot,
        refresh: async () => { await load(await readAllEvents(undefined, ctx.eventReader?.())); return frame(); },
        onKey: (input) => {
          const key = input.trim();
          if (!(key in GROUP_KEYBINDINGS)) return undefined;
          const before = view.mode;
          view = handleGroupKey(key, view, current.lanes);
          if (view.mode !== before) { if (typeof groupFlag !== 'string') saveDashboardConfig({ groupMode: view.mode }); void load(events).then(() => undefined); }
          return frame();
        },
        render: (next) => { for (const line of next.split('\\n')) ctx.stdout(line); },
      });
      return { exitCode: 0 };
    } catch (error) { ctx.stderr(`harness dashboard: MISSION_CONTROL_READ_FAILED: ${error instanceof Error ? error.message : String(error)}`); return { exitCode: 1 }; }
  }

  const viewFlagRaw = flags.get('view');
  let view: ExplorerView = 'overview';
  if (viewFlagRaw !== undefined && viewFlagRaw !== 'mission') {
    const parsedView = parseView(viewFlagRaw);
    if (parsedView === undefined) {
      ctx.stderr(`harness dashboard: --view must be one of ${EXPLORER_VIEWS.join(' | ')}`);
      return { exitCode: 2 };
    }
    view = parsedView;
  }
  const selectFlagRaw = flags.get('select');
  const selectParsed = parseSelect(selectFlagRaw);
  if (!selectParsed.ok) {
    ctx.stderr(`harness dashboard: ${selectParsed.error}`);
    return { exitCode: 2 };
  }

  if (flags.has('demo')) {
    // Zero Store connections: this branch never calls a real-Store path — it only calls
    // into @zener/tui/dashboard/ink-app.ts's demo functions, which render static fixture
    // data (explorer-demo-fixture.ts). See explorer-demo-fixture.test.ts for the proof
    // (a static scan for any store/kysely/pg import in its transitive closure).
    if (flags.has('once')) {
      renderOnceDemoInk(view, selectParsed.value ?? null, ctx.stdout);
      return { exitCode: 0 };
    }
    await runInteractiveDemoInk();
    return { exitCode: 0 };
  }

  if (flags.has('once')) {
    const now = ctx.now ?? (() => new Date());
    const result = await renderOnceInk(ctx, now, view, selectParsed.value ?? null);
    if (!result.ok) {
      ctx.stderr(`harness dashboard: ${result.error.code}: ${result.error.message}`);
      return { exitCode: 1 };
    }
    return { exitCode: 0 };
  }

  const interactiveResult = await runInteractiveInk(ctx, intervalMs);
  if (!interactiveResult.ok) {
    ctx.stderr(`harness dashboard: ${interactiveResult.error.code}: ${interactiveResult.error.message}`);
    return { exitCode: 1 };
  }
  return { exitCode: 0 };
};
