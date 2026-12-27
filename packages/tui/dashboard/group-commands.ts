// Command registry + keybindings for tab grouping. Pure reducer over view state; persistence is the caller's.
import { cyclePage, groupLanes, isGroupMode, nextGroupMode, pageForPane, type GroupMode } from './tab-groups.ts';
import type { MissionLane, GroupCommand, GroupViewState } from './types.ts';

const reset = (state: GroupViewState, mode: GroupMode): GroupViewState => ({ mode, tabIndex: 0, pages: {} });

export const GROUP_COMMANDS: readonly GroupCommand[] = [
  { id: 'group.mode.cycle', description: 'cycle by-product -> by-goal -> flat', run: (s) => reset(s, nextGroupMode(s.mode)) },
  { id: 'group.mode.set', description: 'set group mode (arg: by-product|by-goal|flat)', run: (s, _l, arg) => (isGroupMode(arg) ? reset(s, arg) : s) },
  { id: 'group.tab.next', description: 'next tab', run: (s, l) => { const n = groupLanes(l, s.mode).length; return n ? { ...s, tabIndex: (s.tabIndex + 1) % n } : s; } },
  { id: 'group.tab.prev', description: 'previous tab', run: (s, l) => { const n = groupLanes(l, s.mode).length; return n ? { ...s, tabIndex: (s.tabIndex - 1 + n) % n } : s; } },
  { id: 'group.page.next', description: 'next terminal page in tab', run: (s, l) => pageMove(s, l, 1) },
  { id: 'group.page.prev', description: 'previous terminal page in tab', run: (s, l) => pageMove(s, l, -1) },
  { id: 'group.roster.jump', description: 'jump to the page showing a pane (arg: pane id)', run: (s, l, arg) => {
    const tab = groupLanes(l, s.mode)[s.tabIndex]; const page = tab && arg ? pageForPane(tab, arg) : null;
    return tab && page !== null ? { ...s, pages: { ...s.pages, [tab.id]: page } } : s;
  } },
];
function pageMove(s: GroupViewState, l: readonly MissionLane[], delta: 1 | -1): GroupViewState {
  const tab = groupLanes(l, s.mode)[s.tabIndex];
  return tab ? { ...s, pages: { ...s.pages, [tab.id]: cyclePage(tab, s.pages[tab.id] ?? 0, delta) } } : s;
}

export const GROUP_KEYBINDINGS: Readonly<Record<string, string>> = { g: 'group.mode.cycle', n: 'group.page.next', p: 'group.page.prev', '>': 'group.tab.next', '<': 'group.tab.prev' };

export function runGroupCommand(id: string, state: GroupViewState, lanes: readonly MissionLane[], arg?: string): GroupViewState {
  const cmd = GROUP_COMMANDS.find((c) => c.id === id);
  return cmd ? cmd.run(state, lanes, arg) : state;
}
export const handleGroupKey = (key: string, state: GroupViewState, lanes: readonly MissionLane[]): GroupViewState => {
  const id = GROUP_KEYBINDINGS[key]; return id ? runGroupCommand(id, state, lanes) : state;
};
export type { GroupCommand, GroupViewState } from './types.ts';
