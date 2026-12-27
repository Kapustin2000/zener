// Pure tab grouping for Mission Control lanes (harness-t-zener-tab-groups).
// Tabs are unbounded (one per group); WITHIN a tab at most MAX_TERMINALS_PER_TAB terminals
// are drawn (2x2 grid, top by recorded activity), the rest are reachable by page or the roster.
import type { MissionLane, GroupMode, LaneTab } from './types.ts';

export const MAX_TERMINALS_PER_TAB = 4;
export const CELL_TAIL_LINES = 4;
export const GROUP_MODES = ['by-product', 'by-goal', 'flat'] as const;
export const DEFAULT_GROUP_MODE: GroupMode = 'by-product';


export const isGroupMode = (value: unknown): value is GroupMode => typeof value === 'string' && (GROUP_MODES as readonly string[]).includes(value);
export const nextGroupMode = (mode: GroupMode): GroupMode => GROUP_MODES[(GROUP_MODES.indexOf(mode) + 1) % GROUP_MODES.length] ?? DEFAULT_GROUP_MODE;

/** Seconds since last recorded activity; names UNKNOWN as +Infinity (sorts last, never as 0). */
const ageSeconds = (lane: MissionLane): number => {
  const m = /^(\d+)s$/.exec(lane.age);
  return m ? Number(m[1]) : Number.POSITIVE_INFINITY;
};
export const byActivity = (a: MissionLane, b: MissionLane): number => {
  const x = ageSeconds(a), y = ageSeconds(b);
  if (x !== y) return x < y ? -1 : 1;
  return a.pane < b.pane ? -1 : a.pane > b.pane ? 1 : 0;
};

const UNATTRIBUTED_PRODUCT = 'unattributed (no product)';
const UNATTRIBUTED_GOAL = 'unattributed (no goal)';

export function groupLanes(lanes: readonly MissionLane[], mode: GroupMode): LaneTab[] {
  if (mode === 'flat') return [{ id: 'flat', label: 'all lanes', lanes }];
  const keyOf = (lane: MissionLane): string => (mode === 'by-product' ? lane.product ?? UNATTRIBUTED_PRODUCT : lane.goal ?? UNATTRIBUTED_GOAL);
  const groups = new Map<string, MissionLane[]>();
  for (const lane of lanes) { const key = keyOf(lane); (groups.get(key) ?? groups.set(key, []).get(key)!).push(lane); }
  return [...groups].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([label, group]) => ({ id: `${mode}:${label}`, label, lanes: [...group].sort(byActivity) }));
}

export const pageCount = (tab: LaneTab): number => Math.max(1, Math.ceil(tab.lanes.length / MAX_TERMINALS_PER_TAB));
export const clampPage = (tab: LaneTab, page: number): number => Math.min(Math.max(0, Math.trunc(page) || 0), pageCount(tab) - 1);
/** Cycling wraps: last page + 1 -> first page. */
export const cyclePage = (tab: LaneTab, page: number, delta: 1 | -1 = 1): number => { const n = pageCount(tab); return (((clampPage(tab, page) + delta) % n) + n) % n; };
export const pageLanes = (tab: LaneTab, page: number): readonly MissionLane[] => { const p = clampPage(tab, page); return tab.lanes.slice(p * MAX_TERMINALS_PER_TAB, (p + 1) * MAX_TERMINALS_PER_TAB); };
/** Roster jump-to: page that shows `pane`, or null (named absence) when the pane is not in the tab. */
export const pageForPane = (tab: LaneTab, pane: string): number | null => { const i = tab.lanes.findIndex((lane) => lane.pane === pane); return i < 0 ? null : Math.floor(i / MAX_TERMINALS_PER_TAB); };

const fit = (text: string, width: number): string => (text.length > width ? `${text.slice(0, Math.max(0, width - 1))}…` : text.padEnd(width));
function cell(lane: MissionLane | undefined, width: number): string[] {
  if (!lane) return Array.from({ length: 3 + CELL_TAIL_LINES }, () => ' '.repeat(width));
  const tail = lane.tail.slice(-CELL_TAIL_LINES);
  return [`${lane.pane} ${lane.task}`, `${lane.provider}/${lane.model}/${lane.thinking}`, `age=${lane.age} step=${lane.step}`, ...Array.from({ length: CELL_TAIL_LINES }, (_, i) => tail[i] ?? '')].map((line) => fit(line, width));
}

/** 2x2 grid of at most four terminals for one page of a tab. */
export function renderTerminalGrid(lanes: readonly MissionLane[], cellWidth = 38): string[] {
  const shown = lanes.slice(0, MAX_TERMINALS_PER_TAB);
  const out: string[] = [];
  for (let row = 0; row < 2; row++) {
    const left = shown[row * 2], right = shown[row * 2 + 1];
    if (!left) break;
    const l = cell(left, cellWidth), r = cell(right, cellWidth);
    for (let i = 0; i < l.length; i++) out.push(right ? `${l[i]} │ ${r[i]}` : l[i]!.trimEnd());
  }
  return out;
}

export function renderTab(tab: LaneTab, page: number): string[] {
  const p = clampPage(tab, page);
  const lines = [`TAB ${tab.label} (${tab.lanes.length} lanes) page ${p + 1}/${pageCount(tab)}`];
  lines.push(...renderTerminalGrid(pageLanes(tab, p)).map((line) => `  ${line}`));
  lines.push(`  ROSTER: ${tab.lanes.map((lane, i) => `${i + 1}:${lane.pane}@p${Math.floor(i / MAX_TERMINALS_PER_TAB) + 1}`).join(' ') || 'none'}`);
  return lines;
}

export function renderTabGroups(lanes: readonly MissionLane[], mode: GroupMode, pages: Readonly<Record<string, number>> = {}, tabIndex = 0): string[] {
  const tabs = groupLanes(lanes, mode);
  const current = Math.min(Math.max(0, tabIndex), tabs.length - 1);
  const lines = [`TABS mode=${mode} (${tabs.length} tabs; max ${MAX_TERMINALS_PER_TAB} terminals per tab)  keys: g mode, n/p page, </> tab`];
  lines.push(`  ${tabs.map((tab, i) => (i === current ? `[${i + 1}:${tab.label} ${tab.lanes.length}]` : ` ${i + 1}:${tab.label} ${tab.lanes.length} `)).join(' ')}`);
  const tab = tabs[current];
  if (tab) lines.push(...renderTab(tab, pages[tab.id] ?? 0));
  return lines;
}
export type { LaneTab, GroupMode } from './types.ts';
