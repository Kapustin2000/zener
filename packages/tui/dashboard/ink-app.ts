// packages/tui/dashboard/ink-app.ts — the production Ink Explorer's entry points: a
// parameterized interactive `ExplorerApp` component (real Store polling OR the static
// `--demo` fixture, same component either way) and `renderOnceInk` for `--once`. No JSX
// (see ink-theme.ts's header — Node's native type-stripping rejects it; every element
// here is `h(Component, props, ...children)`).
//
// Replaces the deleted interactive.ts (raw-mode stdin, alt-screen, SIGWINCH, poll loop,
// serialized keypress handling) — Ink's own render loop / `useInput` / React state owns
// all of that now. Perf discipline carried over unchanged (owner-measured: opening a
// fresh `Db`/pg.Pool every ~400ms drove RSS from ~430MB to ~600MB+ and climbing): the
// live interactive path opens ONE `Db` for the whole session and reuses it every poll
// tick, and a poll tick that `probeFreshness` finds unchanged never re-reads/re-aggregates
// the event history — same two rules interactive.ts followed.

import { Writable } from 'node:stream';
import React, { useState, useEffect, useCallback, useRef } from 'react';
import { render, useInput, useApp, useStdin } from 'ink';
import { Db } from '../../../src/store/index.ts';
import { readAllEvents } from '../../../src/gateway/reads/queries.ts';
import { StoreUnavailableError } from '../../../src/gateway/reads/postgres-reader.ts';
import { taskmgrSchema } from '../../../src/store/repositories/taskmgr/schema.ts';
import { env } from '../../../src/config/env.ts';
import type { RawEvent } from '../../../src/gateway/reads/types.ts';
import { buildDashboardKpi, probeFreshness, freshnessProbesEqual } from './data.ts';
import {
  fetchTreeRows, buildTree, findNode, flattenTree, nodeKey, defaultCollapsedSet,
} from './tree.ts';
import { buildOverviewDetail, buildUsageDetail, buildAgentsDetail } from './entity-detail.ts';
import { buildExplorerFrameData } from './explorer-data.ts';
import { DEMO_TREE, demoDetail, DEMO_GENERATED_AT } from './explorer-demo-fixture.ts';
import { EXPLORER_VIEWS, type AgentsDetail, type ExplorerTree, type ExplorerView, type OverviewDetail, type Selection, type TreeNode, type UsageDetail } from './explorer-types.ts';
import type { DashboardCtx, Freshness, FreshnessProbe, SourceIdentity } from './types.ts';
import { h } from './ink-theme.ts';
import { ExplorerFrame, dispatchTaskIdOf } from './ink-components.ts';
import type { ExplorerDataSource } from './types.ts';

// --- shared interactive component: parameterized by a data source (real Store polling,
// or the static demo fixture with no polling) so both `--demo` and the live path share
// one implementation, same as the deleted interactive.ts's single `mode`-free explorer
// loop did. ---
export function snapshotsEqual<T>(previous: T, next: T): boolean {
  return JSON.stringify(previous) === JSON.stringify(next);
}


export function ExplorerApp(props: { readonly dataSource: ExplorerDataSource }): React.ReactElement {
  const { exit } = useApp();
  const { stdin } = useStdin();
  useEffect(() => {
    const onFunctionKey = (chunk: Buffer | string): void => {
      const sequence = String(chunk);
      if (sequence === '\u001bOP' || sequence === '\u001b[11~') setView('overview');
      else if (sequence === '\u001bOQ' || sequence === '\u001b[12~') setView('usage');
      else if (sequence === '\u001bOR' || sequence === '\u001b[13~') setView('agents');
    };
    stdin.on('data', onFunctionKey);
    return () => { stdin.off('data', onFunctionKey); };
  }, [stdin]);
  const [tree, setTree] = useState(props.dataSource.initialTree);
  const [source, setSource] = useState(props.dataSource.initialSource);
  const [systemKpi, setSystemKpi] = useState(props.dataSource.initialSystemKpi);
  const [freshness, setFreshness] = useState<Freshness>({ lastGoodAt: new Date().toISOString(), staleMs: 0, lastPollFailed: false, lastPollError: undefined });
  const snapshotRef = useRef<{ readonly tree: ExplorerTree; readonly source: SourceIdentity; readonly systemKpi?: import('./types.ts').DashboardKpi }>({ tree: props.dataSource.initialTree, source: props.dataSource.initialSource, systemKpi: props.dataSource.initialSystemKpi });
  const [collapsed, setCollapsed] = useState<Set<string>>(() => defaultCollapsedSet(props.dataSource.initialTree));
  const [showTerminal, setShowTerminal] = useState(false);
  const [selection, setSelection] = useState<Selection | null>(() => {
    const first = props.dataSource.initialTree.roots[0];
    return first === undefined ? null : { kind: first.kind, id: first.id };
  });
  const [view, setView] = useState<ExplorerView>('overview');
  const [detail, setDetail] = useState<OverviewDetail | UsageDetail | AgentsDetail | null>(null);
  const [columns, setColumns] = useState(process.stdout.columns || 100);
  const [rows, setRows] = useState(process.stdout.rows || 30);
  const [contentScroll, setContentScroll] = useState(0);
  const [focus, setFocus] = useState(false);
  const [expandedDetails, setExpandedDetails] = useState<Set<string>>(new Set());
  // F3 Agents view: which row is selected in the list, and whether we've drilled into
  // its own dedicated screen. Reset alongside contentScroll/detail
  // whenever the tree selection or view changes (below) — a stale index/drilled state
  // from a DIFFERENT node's agent list would silently point at the wrong agent.
  const [agentIndex, setAgentIndex] = useState(0);
  const [agentDrilled, setAgentDrilled] = useState(false);
  // F3 drilled screen: which DISPATCHED row is selected (→/enter jumps to the agent
  // entry whose real taskId exactly equals that dispatch record's task id). Reset
  // alongside agentIndex/agentDrilled on any selection/view change.
  const [dispatchedIndex, setDispatchedIndex] = useState(0);

  useEffect(() => {
    const onResize = () => { setColumns(process.stdout.columns || 100); setRows(process.stdout.rows || 30); };
    process.stdout.on('resize', onResize);
    return () => { process.stdout.off('resize', onResize); };
  }, []);

  const selectedNode = selection === null ? null : findNode(tree, selection.kind, selection.id);

  // Lazy per-(view, entity-id) detail fetch — mirrors the deleted interactive.ts's
  // `ensureDetail`: never runs on a poll tick by itself, only when the selection or view
  // actually changed. A request-generation guard drops a stale response if the user moved
  // on before it resolved.
  const requestGen = useRef(0);
  useEffect(() => {
    const myGen = ++requestGen.current;
    // Clear immediately: `detail`'s shape is tied to `view` (OverviewDetail vs
    // UsageDetail) — leaving the PREVIOUS view's detail in state while `view` has
    // already switched crashes the wrong-shaped pane (a real bug caught in manual
    // testing: Tab-switching to Usage while an Overview detail was still in flight
    // read `undefined.byModel`). `null` renders `NoValue` for one frame instead.
    setDetail(null);
    setContentScroll(0);
    setAgentIndex(0);
    setAgentDrilled(false);
    setDispatchedIndex(0);
    if (selectedNode === null) return;
    props.dataSource.fetchDetail(selectedNode, view).then((d) => {
      if (requestGen.current === myGen) setDetail(d);
    }).catch(() => { /* a detail-fetch failure keeps the cleared (named-absence) detail on screen, same spirit as a failed poll tick never fabricating content */ });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedNode?.kind, selectedNode?.id, view]);

  // Poll loop (live Store only — the demo data source has no `poll`).
  useEffect(() => {
    if (props.dataSource.poll === undefined) return;
    const poll = props.dataSource.poll;
    let cancelled = false;
    const timer = setInterval(() => {
      poll.check(showTerminal).then((result) => {
        if (cancelled) return;
        if (result !== null && !snapshotsEqual(snapshotRef.current, result)) {
          snapshotRef.current = result;
          setTree(result.tree); setSource(result.source); if (result.systemKpi !== undefined) setSystemKpi(result.systemKpi);
          setFreshness({ lastGoodAt: new Date().toISOString(), staleMs: 0, lastPollFailed: false, lastPollError: undefined });
        }
      }).catch((error: unknown) => {
        if (cancelled) return;
        setFreshness((prev) => ({ ...prev, lastPollFailed: true, lastPollError: error instanceof Error ? error.message : String(error) }));
      });
    }, poll.intervalMs);
    return () => { cancelled = true; clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showTerminal]);

  useEffect(() => {
    if (props.dataSource.loadTree === undefined) return;
    let cancelled = false;
    props.dataSource.loadTree(showTerminal).then((result) => {
      if (!cancelled) { setTree(result.tree); setSource(result.source); setCollapsed(defaultCollapsedSet(result.tree)); }
    }).catch(() => { /* preserve the last known tree on a failed history read */ });
    return () => { cancelled = true; };
  }, [showTerminal, props.dataSource]);

  const moveSelection = useCallback((delta: 1 | -1) => {
    const rows = flattenTree(tree, collapsed);
    if (rows.length === 0) return;
    const idx = selection === null ? -1 : rows.findIndex((r) => r.node.kind === selection.kind && r.node.id === selection.id);
    const nextIdx = idx < 0 ? 0 : Math.min(rows.length - 1, Math.max(0, idx + delta));
    const next = rows[nextIdx];
    if (next !== undefined) setSelection({ kind: next.node.kind, id: next.node.id });
  }, [tree, collapsed, selection]);

  // F3 Agents view's own list, when that's the active detail shape — `null` otherwise
  // (browsing overview/usage, or the fetch hasn't landed yet), so useInput can branch
  // cleanly without re-deriving this per keypress.
  const agentsList = detail !== null && 'kind' in detail && detail.kind === 'agents' ? detail.agents : null;
  // The drilled agent's real dispatch rows (bounded-parsed task ids, via
  // dispatchTaskIdOf — never fuzzy matching). Empty for a leaf run (no sub-agents).
  const dispatchedRows = agentsList === null || !agentDrilled
    ? []
    : (agentsList[agentIndex]?.trace ?? []).filter((e) => dispatchTaskIdOf(e.summary) !== null);

  useInput((input, key) => {
    if (input === 'q') { exit(); return; }
    if (key.escape) {
      // Escape backs OUT of a drilled agent screen first (owner req 2026-09-27's own
      // drill-down needs a way back); only exits the app when there's nothing to back
      // out of, matching '←' below.
      if (view === 'agents' && agentDrilled) { setAgentDrilled(false); return; }
      exit(); return;
    }
    if (key.tab) { setView((v) => EXPLORER_VIEWS[(EXPLORER_VIEWS.indexOf(v) + 1) % EXPLORER_VIEWS.length] ?? v); return; }
    // Function keys are direct bindings for the visible F1/F2/F3 tabs; Tab remains
    // the discoverable cycling fallback for terminals that do not report F-keys.
    if (input === '\u001bOP' || input === '\u001b[11~') { setView('overview'); return; }
    if (input === '\u001bOQ' || input === '\u001b[12~') { setView('usage'); return; }
    if (input === '\u001bOR' || input === '\u001b[13~') { setView('agents'); return; }
    if (input === ']') { setContentScroll((s) => s + 3); return; }
    if (input === '[') { setContentScroll((s) => Math.max(0, s - 3)); return; }
    if (input === 'f') { setFocus((f) => !f); return; }
    // History toggle: terminal hierarchy nodes stay hidden for a live-work view, while
    // `h` explicitly requests the historical tree (DONE/VOID/ABANDONED/ARCHIVED).
    if (input === 'h') { setShowTerminal((visible) => !visible); return; }
    // Note: up/down
    // must still change WHICH project/prd/epic/task's agents are shown (tree
    // navigation), by default. Agent-list browsing/drill-down only takes over ↑/↓/→/←
    // when `focus` is on — the SAME toggle Overview/Usage already use to mean "stop
    // moving the tree, start interacting with the detail pane's own content" — never a
    // competing mode with its own key.
    if (view === 'agents' && agentsList !== null && focus) {
      if (input === 'd') {
        if (agentDrilled) {
          const agent = agentsList[agentIndex];
          if (agent !== undefined) {
            const k = `agent:${agent.runId}`;
            setExpandedDetails((prev) => { const next = new Set(prev); if (next.has(k)) next.delete(k); else next.add(k); return next; });
          }
        }
        return;
      }
      if (key.upArrow) {
        if (agentDrilled) {
          // With real dispatch rows present, ↑/↓ select among them (the dispatched
          // panel is the drilled screen's interactive surface); scroll otherwise.
          if (dispatchedRows.length > 0) setDispatchedIndex((i) => Math.max(0, i - 1));
          else setContentScroll((s) => Math.max(0, s - 1));
        } else { setAgentIndex((i) => Math.max(0, i - 1)); }
        return;
      }
      if (key.downArrow) {
        if (agentDrilled) {
          if (dispatchedRows.length > 0) setDispatchedIndex((i) => Math.min(dispatchedRows.length - 1, i + 1));
          else setContentScroll((s) => s + 1);
        } else { setAgentIndex((i) => Math.min(Math.max(0, agentsList.length - 1), i + 1)); }
        return;
      }
      if (key.rightArrow || key.return) {
        if (!agentDrilled && agentsList.length > 0) setAgentDrilled(true);
        else if (agentDrilled) {
          // Exact taskId jump ONLY: the selected dispatch record's parsed task id must
          // EXACTLY equal some agent entry's real taskId. A no-match is a named
          // non-navigation — stay put, never a fuzzy/prefix jump, never a fabricated
          // run-to-run or parent edge.
          const ev = dispatchedRows[dispatchedIndex];
          const tid = ev === undefined ? null : dispatchTaskIdOf(ev.summary);
          const target = tid === null ? -1 : agentsList.findIndex((a) => a.taskId === tid);
          if (target >= 0) { setAgentIndex(target); setAgentDrilled(false); setDispatchedIndex(0); }
        }
        return;
      }
      if (key.leftArrow) {
        if (agentDrilled) { setAgentDrilled(false); setDispatchedIndex(0); }
        return;
      }
      return;
    }
    if (input === 'd') {
      if (selection !== null) {
        const k = nodeKey(selection.kind, selection.id);
        setExpandedDetails((prev) => { const next = new Set(prev); if (next.has(k)) next.delete(k); else next.add(k); return next; });
      }
      return;
    }
    if (key.upArrow) { if (focus) { setContentScroll((s) => Math.max(0, s - 1)); } else { moveSelection(-1); } return; }
    if (key.downArrow) { if (focus) { setContentScroll((s) => s + 1); } else { moveSelection(1); } return; }
    if (key.rightArrow || key.return) {
      if (selectedNode !== null && selectedNode.children.length > 0) {
        setCollapsed((prev) => { const next = new Set(prev); next.delete(nodeKey(selectedNode.kind, selectedNode.id)); return next; });
      }
      return;
    }
    if (key.leftArrow) {
      if (selectedNode !== null && selectedNode.children.length > 0 && !collapsed.has(nodeKey(selectedNode.kind, selectedNode.id))) {
        setCollapsed((prev) => { const next = new Set(prev); next.add(nodeKey(selectedNode.kind, selectedNode.id)); return next; });
      }
      return;
    }
  });

  return h(ExplorerFrame, {
    source, freshness, tree, selection, collapsed, showTerminal, view, detail, selectedNode, terminalWidth: columns, terminalHeight: rows, contentScroll,
    systemKpi,
    focus, detailsExpanded: selection !== null && expandedDetails.has(nodeKey(selection.kind, selection.id)),
    agentIndex, agentDrilled,
    agentDispatchedIndex: dispatchedIndex,
    agentDetailsExpanded: agentsList !== null && agentsList[agentIndex] !== undefined && expandedDetails.has(`agent:${agentsList[agentIndex].runId}`),
  });
}

// --- live Store data source ---
function liveDataSource(ctx: DashboardCtx, db: Db, initialTree: ExplorerTree, initialSource: SourceIdentity, intervalMs: number, initialSystemKpi?: import('./types.ts').DashboardKpi): ExplorerDataSource {
  let lastProbe: FreshnessProbe | null = null;
  return {
    initialTree,
    initialSource,
    initialSystemKpi,
    loadTree: async (showTerminal) => {
      const rows = await fetchTreeRows(db.kyselyDb);
      return { tree: buildTree(rows, { showTerminal }), source: { schema: taskmgrSchema(), authority: env.db.storeAuthority ?? 'UNKNOWN' } };
    },
    fetchDetail: async (node, view) => {
      const allEvents = await readAllEvents(undefined, ctx.eventReader?.());
      const kdb = db.kyselyDb;
      const rows = await fetchTreeRows(kdb);
      const freshTree = buildTree(rows);
      const freshNode = findNode(freshTree, node.kind, node.id) ?? node;
      return view === 'overview'
        ? buildOverviewDetail(kdb, allEvents, freshNode, freshTree, ctx.now?.() ?? new Date())
        : view === 'usage' ? buildUsageDetail(allEvents, freshTree, freshNode)
          : buildAgentsDetail(kdb, allEvents, freshNode, freshTree);
    },
    poll: {
      intervalMs,
      check: async (showTerminal = false) => {
        const schema = taskmgrSchema();
        const probe = await probeFreshness(db, schema);
        if (lastProbe !== null && freshnessProbesEqual(lastProbe, probe)) return null;
        lastProbe = probe;
        const rows = await fetchTreeRows(db.kyselyDb);
        const tree = buildTree(rows, { showTerminal });
        const events = await readAllEvents(undefined, ctx.eventReader?.());
        return { tree, source: { schema, authority: env.db.storeAuthority ?? 'UNKNOWN' }, systemKpi: buildDashboardKpi(events) };
      },
    },
  };
}

// --- static demo data source (zero Store imports — explorer-demo-fixture.ts already
// guarantees this transitively, same contract the deleted demo.test.ts enforced) ---
function demoDataSource(): ExplorerDataSource {
  return {
    initialTree: DEMO_TREE,
    initialSource: { schema: 'demo (no Store connection)', authority: 'demo' },
    fetchDetail: async (node, view) => demoDetail(node, view),
  };
}

const ENTER_ALT_SCREEN = '\x1b[?1049h';
const LEAVE_ALT_SCREEN = '\x1b[?1049l';

/** Ink has no built-in alt-screen toggle — by default it renders inline, appending to
 * the terminal's normal scrollback. When the content pane's height varies a lot between
 * frames (an expanded entity card vs. a bare level view, a long LIVE WORK tree vs. none),
 * that makes the WHOLE TERMINAL scroll/jump on every navigation keypress — a real, owner-
 * reported bug. The deleted hand-rolled engine's diff.ts always
 * entered the alternate screen buffer for exactly this reason (a fixed viewport that
 * repaints in place, never grows the real scrollback). Restored here for both
 * interactive entry points; `--once`'s single static frame is unaffected (it was never
 * the source of the jump — only the live/demo loop repaints repeatedly). */
async function withAltScreen(run: () => Promise<void>): Promise<void> {
  process.stdout.write(ENTER_ALT_SCREEN);
  try {
    await run();
  } finally {
    process.stdout.write(LEAVE_ALT_SCREEN);
  }
}

const MIN_INTERVAL_MS = 250;

export async function runInteractiveInk(
  ctx: DashboardCtx, intervalMs: number,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }> {
  const clamped = Math.max(MIN_INTERVAL_MS, Math.round(intervalMs));
  const db = new Db();
  try {
    const schema = taskmgrSchema();
    const rows = await fetchTreeRows(db.kyselyDb);
    const tree = buildTree(rows);
    const source: SourceIdentity = { schema, authority: env.db.storeAuthority ?? 'UNKNOWN' };
    const initialEvents = await readAllEvents(undefined, ctx.eventReader?.());
    const dataSource = liveDataSource(ctx, db, tree, source, clamped, buildDashboardKpi(initialEvents));
    await withAltScreen(async () => {
      const instance = render(h(ExplorerApp, { dataSource }));
      await instance.waitUntilExit();
    });
    return { ok: true };
  } catch (error) {
    // The initial tree fetch (unlike every poll tick after the app has mounted,
    // which fails soft via the App component's own try/catch around `poll.check()`)
    // is not yet inside Ink's render tree — an unguarded throw here previously
    // crashed the whole Node process with a raw stack trace instead of the same
    // graceful STORE_UNAVAILABLE report `--once` gives (caught in manual testing:
    // launching the live interactive dashboard against an unmigrated schema threw
    // a raw `relation does not exist` Postgres error straight through).
    if (error instanceof StoreUnavailableError) return { ok: false, error: { code: error.reason, message: error.message } };
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: { code: 'DASHBOARD_READ_FAILED', message } };
  } finally {
    await db.close();
  }
}

export function runInteractiveDemoInk(): Promise<void> {
  return withAltScreen(async () => {
    const instance = render(h(ExplorerApp, { dataSource: demoDataSource() }));
    await instance.waitUntilExit();
  });
}

/** A minimal `NodeJS.WriteStream` shim over a plain `(text) => void` callback — lets
 * `--once` respect the CLI's injectable `ctx.stdout` (the same pattern every other error/
 * help path in dashboard.ts already uses, and what dashboard.test.ts's fake-stdout tests
 * expect) instead of hardcoding the real `process.stdout`. Terminal capability (columns/
 * rows/color support) is still read from the REAL `process.stdout` — a test's fake
 * capture only intercepts the bytes, it doesn't change what terminal is actually running. */
function writableOver(write: (s: string) => void): NodeJS.WriteStream {
  const w = new Writable({
    write(chunk: Buffer | string, _enc: string, cb: () => void) {
      write(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
      cb();
    },
  });
  return Object.assign(w, {
    columns: process.stdout.columns, rows: process.stdout.rows, isTTY: process.stdout.isTTY,
  }) as unknown as NodeJS.WriteStream;
}

/** `--once`: render exactly one frame to stdout (no interactivity) and return — reuses
 * `explorer-data.ts`'s `buildExplorerFrameData`, which already assembles tree+selection+
 * detail in one call (a perfect fit for a stateless single frame; the interactive path
 * above uses the lower-level tree.ts/entity-detail.ts functions directly instead, because
 * it must preserve the user's own expand/collapse state across polls — something
 * `buildExplorerFrameData` deliberately does NOT do, by design, since it always reseeds
 * the default-collapsed set). */
export async function renderOnceInk(
  ctx: DashboardCtx & { readonly stdout?: (s: string) => void }, now: () => Date, view: ExplorerView, select: Selection | null,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }> {
  const result = await buildExplorerFrameData(ctx, now, view, select);
  if (!result.ok) return { ok: false, error: result.error };
  const { data } = result;
  const out = ctx.stdout === undefined ? process.stdout : writableOver(ctx.stdout);
  const instance = render(h(ExplorerFrame, {
    source: data.source,
    freshness: { lastGoodAt: data.generatedAt, staleMs: 0, lastPollFailed: false, lastPollError: undefined },
    tree: data.tree,
    selection: data.selection,
    collapsed: data.collapsed,
    showTerminal: false,
    view: data.view,
    detail: data.detail,
    selectedNode: data.selectedNode,
    terminalWidth: process.stdout.columns || 100, terminalHeight: process.stdout.rows || 30, contentScroll: 0, focus: false, detailsExpanded: false,
    selectedKpi: data.selectedKpi, systemKpi: data.systemKpi,
    // `--once` has no interactive selection — default to the first agent, drilled and
    // fully expanded, so a static snapshot of the F3 view stays useful (matches this
    // flag's established "always show full/expanded content" verification role).
    agentIndex: 0, agentDrilled: true, agentDetailsExpanded: true, agentDispatchedIndex: 0,
  }), { stdout: out, stdin: process.stdin, exitOnCtrlC: false, patchConsole: false });
  instance.unmount();
  return { ok: true };
}

export function renderOnceDemoInk(view: ExplorerView, select: Selection | null, write?: (s: string) => void): void {
  const node = select === null ? DEMO_TREE.roots[0] ?? null : (function find(nodes: readonly TreeNode[]): TreeNode | null {
    for (const n of nodes) {
      if (n.kind === select.kind && n.id === select.id) return n;
      const found = find(n.children);
      if (found !== null) return found;
    }
    return null;
  })(DEMO_TREE.roots);
  const collapsed = defaultCollapsedSet(DEMO_TREE);
  const selection = node === null ? null : { kind: node.kind, id: node.id };
  const out = write === undefined ? process.stdout : writableOver(write);
  const instance = render(h(ExplorerFrame, {
    source: { schema: 'demo (no Store connection)', authority: 'demo' },
    freshness: { lastGoodAt: DEMO_GENERATED_AT, staleMs: 0, lastPollFailed: false, lastPollError: undefined },
    tree: DEMO_TREE,
    selection,
    collapsed,
    showTerminal: false,
    view,
    detail: node === null ? null : demoDetail(node, view),
    selectedNode: node,
    terminalWidth: process.stdout.columns || 100, terminalHeight: process.stdout.rows || 30, contentScroll: 0, focus: false, detailsExpanded: false,
    agentIndex: 0, agentDrilled: true, agentDetailsExpanded: true, agentDispatchedIndex: 0,
  }), { stdout: out, stdin: process.stdin, exitOnCtrlC: false, patchConsole: false });
  instance.unmount();
}
export type { ExplorerDataSource } from './types.ts';
