// packages/tui/dashboard/ink-components.ts — the production Ink Explorer's presentational
// component tree: tree pane, entity card (two-column body — Ink's real flexbox reconciles
// unequal column heights, unlike the deleted hand-rolled/pi-tui string-zip approach that
// broke on exactly that), task card, level stats, usage view. No JSX (see ink-theme.ts's
// header for why) — every component is `h(Component, props, ...children)`.
//
// Pure presentation: takes already-fetched data (ExplorerTree/OverviewDetail/UsageDetail
// from explorer-types.ts, built by tree.ts/entity-detail.ts/explorer-data.ts, untouched by
// this migration), returns a React element. No I/O, no polling, no keyboard handling —
// that's ink-app.ts's job.

import React from 'react';
import { Text, Box } from 'ink';
import { h, PALETTE, KIND_BADGE, PROVIDER_COLORS, CLASS_COLOR, statusColor, NoValue, Bar, ClassPill, StatChip } from './ink-theme.ts';
import type {
  AgentsDetail, AgentTraceEntry, EntityCardFields, ExplorerTree, ExplorerView, LevelStats, OverviewDetail, Selection, TreeNode, UsageDetail,
} from './explorer-types.ts';
import type { DashboardKpi, Freshness, SourceIdentity, UsageByModel } from './types.ts';
import { flattenTree } from './tree.ts';
import { MarkdownText } from './markdown.ts';


/** " done/total" plus " rework n" when rework lanes exist (they are not in done/total). */
export function progressText(p: { readonly done: number; readonly total: number; readonly rework?: number }): string {
  return ` ${p.done}/${p.total}${p.rework !== undefined && p.rework > 0 ? ` rework ${p.rework}` : ''}`;
}

// --- rv-t14 FIX (PR #5 verdict FIX): at the REAL dashboard pane width — ExplorerFrame
// hands TreePane min(40, floor(terminalWidth*0.3)) columns, i.e. 24 at an 80-col terminal —
// the old name-cell arithmetic let the id eat the whole cell (`● zener-harne 1/3`: human
// title lost entirely; at 36 cols `zener Zener…ness`). treeRowName re-budgets the
// cell: the id is CAPPED (≤ 12 cols and ≤ ~45% of the cell, so a long id can never crowd
// the title out) and a truncated title keeps a meaningful TAIL — the reviewer's 'never
// lose the identifying part' rule. Pure + exported so tests pin the contract directly. ---
export const TREE_ROW_ID_MAX_COLS = 12;

export function treeRowName(id: string, title: string, titleWidth: number): string {
  const width = Math.max(1, titleWidth);
  const idBudget = Math.max(1, Math.min(id.length, TREE_ROW_ID_MAX_COLS, Math.floor(width * 0.45)));
  const shownId = id.slice(0, idBudget);
  const titleBudget = Math.max(1, width - shownId.length - 1);
  let shownTitle: string;
  if (title.length <= titleBudget) {
    shownTitle = title;
  } else if (titleBudget >= 12) {
    // Roomy cell: keep both ends (the head often names the work, the tail disambiguates it).
    const head = Math.ceil((titleBudget - 1) / 2);
    const tail = Math.floor((titleBudget - 1) / 2);
    shownTitle = `${title.slice(0, head)}…${title.slice(-tail)}`;
  } else {
    // Tight cell: a whole head is worth less than a real tail — keep the END.
    shownTitle = titleBudget === 1 ? '…' : `…${title.slice(-(titleBudget - 1))}`;
  }
  return `${shownId} ${shownTitle}`.slice(0, width);
}

export function TreePane(props: { readonly tree: ExplorerTree; readonly selection: Selection | null; readonly collapsed: ReadonlySet<string>; readonly width: number; readonly height: number }): React.ReactElement {
  const rows = flattenTree(props.tree, props.collapsed);
  const selectedIndex = props.selection === null ? -1 : rows.findIndex((r) => r.node.kind === props.selection!.kind && r.node.id === props.selection!.id);
  const visibleRows = Math.max(1, props.height - 3);
  const maxStart = Math.max(0, rows.length - visibleRows);
  const [scrollStart, setScrollStart] = React.useState(0);
  let start = Math.min(scrollStart, maxStart);
  if (selectedIndex >= 0 && (selectedIndex < start || selectedIndex >= start + visibleRows)) {
    start = Math.min(selectedIndex < start ? selectedIndex : selectedIndex - visibleRows + 1, maxStart);
  }
  if (start !== scrollStart) setScrollStart(start);
  const windowed = rows.slice(start, start + visibleRows);
  return h(
    Box,
    { flexDirection: 'column', borderStyle: 'round', borderColor: PALETTE.brand, width: props.width, height: props.height, overflow: 'hidden', paddingX: 1, flexShrink: 0 },
    h(Text, { color: PALETTE.brand, bold: true }, '◆ TREE'),
    ...windowed.map(({ node, depth }) => {
      const isSelected = props.selection !== null && props.selection.kind === node.kind && props.selection.id === node.id;
      const caret = node.children.length > 0 ? (props.collapsed.has(`${node.kind}:${node.id}`) ? '▸' : '▾') : ' ';
      // Keep the counter in its own fixed-width cell. The title is truncated before
      // rendering, rather than relying on Ink's wrapping, so narrow panes still have
      // exactly one physical line per node. Width arithmetic intentionally assumes the
      // dashboard's current ASCII-only tree labels (CJK/emoji display width needs a
      // wcwidth-aware follow-up before those labels are enabled).
      // Ink's Box width includes its border and padding; the tree's rounded frame
      // therefore leaves two fewer content columns than the outer width arithmetic
      // suggests. Reserve those columns here so the fixed counter is never clipped.
      // The pane's own content width is `props.width - 4` (round border 2 + paddingX 2);
      // the row uses ALL of it — reserving extra 'just in case' columns was part of how the
      // name cell starved at the real 24-col pane (rv-t14). The one-line-per-node tests at
      // 24/36/60/80 + the 80-col frame test pin that nothing clips at this width.
      const rowWidth = Math.max(1, props.width - 4); // pane border/padding
      const counter = node.kind === 'task' ? '' : progressText(node.progress);
      const counterWidth = Math.max(1, ...rows.map((row) => row.node.kind === 'task' ? 0 : progressText(row.node.progress).length));
      const prefix = `${'  '.repeat(depth)}${caret} `;
      const marker = '● ';
      const titleWidth = Math.max(1, rowWidth - prefix.length - marker.length - counterWidth);
      const name = treeRowName(node.id, node.name, titleWidth);
      return h(
        Box,
        { key: `${node.kind}:${node.id}`, width: rowWidth, height: 1, flexDirection: 'row', flexShrink: 0 },
        h(Box, { width: prefix.length, flexShrink: 0 }, h(Text, { bold: isSelected, backgroundColor: isSelected ? PALETTE.selectedBg : undefined }, prefix)),
        h(Box, { width: marker.length, flexShrink: 0 }, h(Text, { color: statusColor(node.status), bold: isSelected, backgroundColor: isSelected ? PALETTE.selectedBg : undefined }, marker)),
        h(Box, { width: titleWidth, flexShrink: 0 }, h(Text, { bold: isSelected, backgroundColor: isSelected ? PALETTE.selectedBg : undefined }, name)),
        h(Box, { width: counterWidth, flexShrink: 0 }, h(Text, { color: 'gray', backgroundColor: isSelected ? PALETTE.selectedBg : undefined }, counter)),
      );
    }),
  );
}

// Note: small recognizable glyphs distinguishing an
// orchestrator run from a leaf run, and a run's state at a glance, reused by every
// agent-facing render (the Overview card's compact panel, the F3 list, and the F3
// drilled detail screen) so the same real role/state always LOOKS the same everywhere.
function agentRoleIcon(role: string): string {
  return role === 'orchestrator' ? '◆' : '●';
}
function agentStateIcon(state: string): string {
  if (state === 'completed' || state === 'ended') return '✓';
  if (state === 'failed' || state === 'killed') return '✗';
  return '▶';
}
/** Agent-run state gets its OWN color (green done / red failed / cyan live) — rv-t14 found
 * the F3 list painted the WHOLE row one role color, so state was visually indistinguishable
 * at a glance. Same 4-bucket semantics as statusColor, mapped onto agent-run states. */
export function agentStateColor(state: string): string {
  if (state === 'completed' || state === 'ended') return '#34d399';
  if (state === 'failed' || state === 'killed') return '#f87171';
  return PALETTE.liveWork;
}
/** Hard clip to exactly `budget` display columns (ASCII row content — same assumption the
 * TreePane row arithmetic documents), marking the cut with a single '…'. */
function clipToWidth(value: string, budget: number): string {
  if (value.length <= budget) return value;
  return budget <= 1 ? value.slice(0, Math.max(0, budget)) : `${value.slice(0, budget - 1)}…`;
}
export interface AgentRowSpan { readonly text: string; readonly color?: string; readonly bold?: boolean }

/** One F3 agents-list row as COLORED SPANS, laid out so the joined line NEVER exceeds
 * `rowWidth`. rv-t14 (PR #5 verdict FIX): the old single-string row truncated the whole
 * line from the right — at width 80 that silently ate the task title AND the cost, and at
 * 120 it stacked a line-level '…' after an already field-truncated one (`… …`). Now: fixed
 * fields are budgeted first, the task title absorbs what remains (truncated, never dropped
 * while ≥ 4 cols fit), and the cost span is ALWAYS emitted last and never clipped.
 * Colors: marker dim, role icon+word in the role color, identity bold/bright, model and
 * duration dim gray, state in agentStateColor, cost in the amber cost color. */
export function agentRowSpans(a: AgentTraceEntry, rowWidth: number, selected: boolean): readonly AgentRowSpan[] {
  const width = Math.max(30, rowWidth);
  const sep = '  ';
  const identity = clipToWidth(a.agentId ?? a.model ?? 'unknown agent', Math.max(8, Math.min(24, Math.floor(width * 0.14))));
  const model = a.model === null ? null : `(${clipToWidth(`${a.provider !== null ? `${a.provider}/` : ''}${a.model}`, Math.max(6, Math.floor(width * 0.16)) - 2)})`;
  const state = `${agentStateIcon(a.state)} ${a.state}`;
  // agentDurationText GROWS with the run's age ('12m so far' -> '9479m so far'), so unlike
  // the other fixed fields it must be clipped or an old run's row overflows its budget.
  const duration = clipToWidth(agentDurationText(a), Math.max(6, Math.floor(width * 0.14)));
  const cost = a.costUsd !== null ? `$${a.costUsd.toFixed(2)}` : null;
  const roleColor = a.role === 'orchestrator' ? PALETTE.brand : PALETTE.liveWork;
  const fixedLen = (selected ? '▸ '.length : '  '.length)
    + `${agentRoleIcon(a.role)} ${a.role}`.length
    + sep.length + identity.length
    + (model !== null ? sep.length + model.length : 0)
    + sep.length + state.length
    + sep.length + duration.length;
  const costLen = cost === null ? 0 : sep.length + cost.length;
  const titleBudget = Math.max(0, width - fixedLen - costLen - sep.length - '· '.length);
  const title = a.taskTitle === null || titleBudget < 4 ? null : clipToWidth(a.taskTitle, titleBudget);
  const spans: AgentRowSpan[] = [
    { text: selected ? '▸ ' : '  ', color: 'gray' },
    { text: `${agentRoleIcon(a.role)} ${a.role}`, color: roleColor },
    { text: `${sep}${identity}`, bold: true },
    ...(model !== null ? [{ text: `${sep}${model}`, color: 'gray' } satisfies AgentRowSpan] : []),
    { text: `${sep}${state}`, color: agentStateColor(a.state) },
    { text: `${sep}${duration}`, color: 'gray' },
    ...(title !== null ? [{ text: `${sep}· ${title}`, color: 'gray' } satisfies AgentRowSpan] : []),
    ...(cost !== null ? [{ text: `${sep}${cost}`, color: PALETTE.cost, bold: true } satisfies AgentRowSpan] : []),
  ];
  return spans;
}
function agentDurationText(a: AgentTraceEntry): string {
  if (a.startedAt === null) return 'not bound yet';
  if (a.endedAt !== null) return `${Math.max(0, Math.round((new Date(a.endedAt).getTime() - new Date(a.startedAt).getTime()) / 60000))}m`;
  return `${Math.max(0, Math.round((Date.now() - new Date(a.startedAt).getTime()) / 60000))}m so far`;
}
/** One small glyph per trace-line CATEGORY (the trace now carries real decision/mailbox/observed-
 * intercom content, distinct enough in KIND from plain lifecycle admits/starts to earn
 * its own icon, not just a timestamp + text wall). */
function traceEventIcon(eventType: string): string {
  if (eventType === 'decision_recorded' || eventType === 'planner_decision') return '◈';
  if (eventType === 'operator_message' || eventType === 'message_ack') return '✉';
  if (eventType === 'integrity_condition') return '⚠';
  if (eventType === 'usage_recorded') return '$';
  if (eventType === 'pane_lifecycle') return '▭';
  return '·';
}

/** Bounded parse of a real dispatch summary — the summaries are built by
 * summarizeAgentEvent (entity-detail.ts) from a real `child_admitted` payload's
 * `record` ("dispatched task X to agent (...)"). Returns the EXACT taskId, or `null`
 * when the summary isn't a dispatch record — never a fuzzy/partial match. This is the
 * ONLY task-id-to-task-id navigation edge built in this dashboard (no run-to-run or
 * parent/launch ancestry edge is fabricated from it). */
export function dispatchTaskIdOf(dispatchSummary: string): string | null {
  const m = dispatchSummary.match(/^dispatched task (\S+) to /);
  return m === null ? null : m[1]!;
}

export function AgentTraceRow(props: { readonly entry: AgentTraceEntry; readonly detailsExpanded: boolean }): React.ReactElement {
  const a = props.entry;
  const roleColor = a.role === 'orchestrator' ? PALETTE.brand : PALETTE.liveWork;
  return h(
    Box,
    { flexDirection: 'column', marginBottom: 1 },
    h(
      Text, {}, h(Text, { color: roleColor }, agentRoleIcon(a.role)), ` ${a.role} `,
      h(Text, { bold: true }, a.agentId ?? a.model ?? 'unknown agent'),
      a.model !== null ? h(Text, { color: 'gray' }, ` (${a.provider !== null ? `${a.provider}/` : ''}${a.model})`) : null,
    ),
    h(Text, { color: 'gray' }, `  ${agentStateIcon(a.state)} state ${a.state}${a.attempt !== null ? ` · attempt ${a.attempt}` : ''}${a.paneId !== null ? ` · pane ${a.paneId}` : ''}${a.thinking != null ? ` · ${a.thinking} thinking` : ''} · ${agentDurationText(a)}${a.costUsd !== null ? ` · $${a.costUsd.toFixed(4)}` : a.costClass === 'UNKNOWN' ? ' · cost UNKNOWN' : ''}${(a.leafReportIds?.length ?? 0) > 0 ? ` · reports ${a.leafReportIds!.join(',')}` : ''}`),
    a.taskTitle !== null ? h(Text, { color: 'gray' }, `  task ${a.taskTitle}`) : null,
    props.detailsExpanded && a.trace.length > 0
      ? h(Box, { flexDirection: 'column' }, ...a.trace.map((ev, i) => h(Text, { key: i, color: 'gray' }, `    ${ev.recordedAt.slice(0, 19).replace('T', ' ')}  ${traceEventIcon(ev.eventType)} ${ev.summary}`)))
      : null,
  );
}

function ChildCard(props: { readonly child: EntityCardFields['children'][number] }): React.ReactElement {
  const c = props.child;
  const cColor = statusColor(c.status);
  const borderColor = c.active ? cColor : 'gray';
  return h(
    Box,
    { borderStyle: 'round', borderColor, paddingX: 1, marginBottom: 1, marginRight: 1, flexDirection: 'column', width: '48%' },
    h(Text, {}, h(Text, { color: cColor }, '●'), ' ', h(Text, { bold: true }, c.name), c.active ? h(Text, { color: PALETTE.liveWork }, ' ● live') : null),
    h(Text, {}, h(Bar, { done: c.done, total: c.total, width: 12, color: cColor }), ' ', h(Text, { color: 'gray' }, progressText(c).trim())),
    h(
      Text, { color: 'gray' }, 'usage ',
      h(Text, { color: CLASS_COLOR['EXACT'] }, `${c.usage.exact} exact`), '  ',
      h(Text, { color: CLASS_COLOR['APPROXIMATE'] }, `${c.usage.approximate} approx`), '  ',
      h(Text, { color: CLASS_COLOR['UNKNOWN'] }, `${c.usage.unknown} unknown`),
    ),
  );
}

/** The entity card body: a two-column layout — left = narrative (About/Dependencies/
 * Metadata), right = active work (Cost/Live Work/Children). Ink's Yoga flexbox
 * reconciles the two columns' unequal heights automatically (this is EXACTLY the layout
 * the hand-rolled/pi-tui manual string-zip approach could not do correctly — a real,
 * demonstrated engine advantage, not just a visual preference). */
function descriptionAbsence(kind: string, id: string): string {
  const flag = kind === 'project' ? '--project-id' : kind === 'epic' ? '--epic-id' : kind === 'story' ? '--story-id' : '--prd-id';
  return `no description recorded — amend: node packages/cli/harness.ts planning ${kind} amend ${flag} ${id} --description \"...\" --actor <actor>`;
}

function taskDescriptionAbsence(id: string): string {
  return `no description recorded — amend: node packages/cli/harness.ts planning task amend --task-id ${id} --description \"...\" --actor <actor>`;
}

export function EntityCard(props: { readonly entity: EntityCardFields; readonly detailsExpanded: boolean }): React.ReactElement {
  const e = props.entity;
  const badge = KIND_BADGE[e.kind] ?? PALETTE.brand;
  const edges = Object.entries(e.dependencies);
  return h(
    Box,
    { flexDirection: 'column' },
    h(
      Text,
      {},
      h(Text, { backgroundColor: badge, color: 'black', bold: true }, ` ${e.kind.toUpperCase()} `),
      ' ',
      h(Text, { color: statusColor(e.status) }, '●'),
      ' ',
      h(Text, { bold: true }, e.title),
      '  ',
      h(Text, { color: 'gray' }, e.status),
      e.mock === true ? h(Text, { color: PALETTE.cost }, ' · mock') : null,
    ),
    h(Box, { height: 1 }),
    h(
      Box,
      { flexDirection: 'row', flexShrink: 0 },
      h(
        Box,
        { flexDirection: 'column', flexGrow: 1, flexBasis: 0, marginRight: 2 },
        // Owner req 2026-09-27: each labeled section is its own bordered panel — a
        // small nested "terminal window" instead of a bare header + content run.
        h(
          Box,
          { borderStyle: 'round', borderColor: PALETTE.description, paddingX: 1, flexDirection: 'column', marginBottom: 1, flexShrink: 0 },
          h(Text, { color: PALETTE.description, bold: true }, '◇ ABOUT'),
          e.description !== null ? h(MarkdownText, { text: e.description }) : h(NoValue, { text: descriptionAbsence(e.kind, e.id) }),
          ...(e.openGates !== undefined && e.openGates.length > 0
            ? [h(Text, { color: PALETTE.cost, bold: true, key: 'gates-h' }, `open gates (${e.openGates.length})`),
               ...e.openGates.map((g, i) => h(Text, { key: `gate-${i}` }, `  ◌ ${g}`))]
            : []),
        ),
        h(
          Box,
          { borderStyle: 'round', borderColor: PALETTE.metadata, paddingX: 1, flexDirection: 'column', marginBottom: 1, flexShrink: 0 },
          h(Text, { color: PALETTE.metadata, bold: true }, '◇ METADATA'),
          h(Text, { color: 'gray' }, `  actor ${e.meta.actor ?? 'unknown'}`),
          h(Text, { color: 'gray' }, `  created ${e.meta.created?.slice(0, 19).replace('T', ' ') ?? '—'}`),
          h(Text, { color: 'gray' }, `  updated ${e.meta.updated?.slice(0, 19).replace('T', ' ') ?? '—'}`),
        ),
        // Owner req #1: long content (PRD intent blocks) is collapsed by default —
        // a hint instead of the block content, expanded via 'd' (ink-app.ts toggles a
        // per-node Set, matching the deleted hand-rolled engine's expandedDetails).
        e.blocks.length > 0
          ? h(
              Box,
              { borderStyle: 'round', borderColor: PALETTE.description, paddingX: 1, flexDirection: 'column', marginBottom: 1, flexShrink: 0 },
              h(Text, { color: PALETTE.description, bold: true }, `◇ DETAILS${props.detailsExpanded ? '' : ` (${e.blocks.length}, press d to expand)`}`),
              props.detailsExpanded
                ? h(Box, { flexDirection: 'column' }, ...e.blocks.map((b) => h(
                    Box,
                    { key: b.label, flexDirection: 'column' },
                    h(Text, { color: PALETTE.description }, b.label),
                    h(Text, {}, '  ', b.value.trim().length === 0 ? h(NoValue, {}) : b.value.split(/\r?\n/).join(', ')),
                  )))
                : null,
            )
          : null,
        h(
          Box,
          { borderStyle: 'round', borderColor: PALETTE.dependencies, paddingX: 1, flexDirection: 'column', marginBottom: 1, flexShrink: 0 },
          h(Text, { color: PALETTE.dependencies, bold: true }, '◇ DEPENDENCIES'),
          edges.length === 0
            ? h(Text, {}, '  ', h(NoValue, { text: 'no dependency edges recorded for this selection (create with: planning task dependency add --task-id <task-id> --depends-on-task-id <task-id> --kind <ordinary|contract>)' }))
            : h(Box, { flexDirection: 'column' }, ...edges.flatMap(([from, targets]) => [
                h(Text, { key: `${from}-hdr` }, `  ${from} depends on:`),
                ...targets.map((target) => h(
                  Text,
                  { key: `${from}-${target.id}` },
                  '    ',
                  h(Text, { color: statusColor(target.status) }, '●'),
                  ` ${target.name}`,
                  h(Text, { color: 'gray' }, `  ${target.status}`),
                  target.blocking === undefined ? null : h(Text, { color: target.blocking ? 'red' : 'green' }, target.blocking ? ' · BLOCKING' : ' · satisfied'),
                  target.fromStatus === undefined ? null : h(Text, { color: 'gray' }, ` (from ${target.fromStatus})`),
                  target.kind === undefined ? null : h(Text, { color: 'gray' }, ` [${target.kind}]`),
                  target.outsideScope === true ? h(Text, { color: PALETTE.dependencies }, ' (outside selection)') : null,
                  target.externalProject !== null ? h(Text, { color: PALETTE.dependencies }, ` (external — project ${target.externalProject})`) : null,
                  e.dependenciesMock === true ? h(Text, { color: PALETTE.cost }, ' · mock') : null,
                )),
              ])),
        ),
      ),
      h(
        Box,
        { flexDirection: 'column', flexGrow: 1, flexBasis: 0 },
        h(
          Box,
          { borderStyle: 'round', borderColor: PALETTE.cost, paddingX: 1, flexDirection: 'column', marginBottom: 1, flexShrink: 0 },
          h(Text, { color: PALETTE.cost, bold: true }, '◇ COST'),
          h(Text, {}, '  ', e.costUsd === null ? h(NoValue, { text: 'not bound yet' }) : `$${e.costUsd.toFixed(4)} (APPROX)`),
        ),
        h(
          Box,
          { borderStyle: 'round', borderColor: PALETTE.liveWork, paddingX: 1, flexDirection: 'column', marginBottom: 1, flexShrink: 0 },
          h(Text, { color: PALETTE.liveWork, bold: true }, `◇ AGENTS${e.agents.length > 0 ? ` (${e.agents.length})` : ''}${props.detailsExpanded ? '' : ' (press d for trace)'}`),
          e.agents.length === 0
            ? h(Text, {}, '  ', h(NoValue, { text: 'none' }))
            : h(Box, { flexDirection: 'column' }, ...e.agents.map((a, i) => h(AgentTraceRow, { key: a.runId || i, entry: a, detailsExpanded: props.detailsExpanded }))),
        ),
        h(
          Box,
          { borderStyle: 'round', borderColor: PALETTE.children, paddingX: 1, flexDirection: 'column', flexShrink: 0 },
          h(Text, { color: PALETTE.children, bold: true }, `◇ ${e.kind === 'project' ? 'PRDS' : e.kind === 'prd' ? 'EPICS' : 'CHILDREN'} (${e.children.length})`),
          h(Box, { flexDirection: 'row', flexWrap: 'wrap' }, ...e.children.map((c) => h(ChildCard, { key: c.id, child: c }))),
        ),
      ),
    ),
  );
}

export function LevelOnly(props: { readonly stats: LevelStats }): React.ReactElement {
  const s = props.stats;
  return h(
    Box,
    { flexDirection: 'column' },
    h(
      Box,
      { borderStyle: 'round', borderColor: PALETTE.brand, paddingX: 1, flexDirection: 'column', marginBottom: 1, flexShrink: 0 },
      h(Text, {}, h(Text, { color: PALETTE.brand, bold: true }, '◇ PROGRESS'), '  ', h(Bar, { done: s.progress.done, total: s.progress.total, width: 24 }), ' ', h(Text, { color: 'gray' }, progressText(s.progress).trim())),
    ),
    h(
      Box,
      { borderStyle: 'round', borderColor: PALETTE.brand, paddingX: 1, flexDirection: 'column', marginBottom: 1, flexShrink: 0 },
      h(Text, { color: PALETTE.brand, bold: true }, '◇ TASK STATUS'),
      h(
        Box,
        { flexDirection: 'row', flexWrap: 'wrap' },
        ...Object.entries(s.taskStatusCounts).map(([k, v]) => h(
          Box,
          { key: k, marginRight: 2 },
          h(Text, {}, h(Text, { color: statusColor(k) }, '●'), ` ${k} `, h(Text, { bold: true }, String(v))),
        )),
      ),
    ),
    s.childStatusCounts === null
      ? null
      : h(
          Box,
          { borderStyle: 'round', borderColor: PALETTE.children, paddingX: 1, flexDirection: 'column', marginBottom: 1, flexShrink: 0 },
          h(Text, { color: PALETTE.children, bold: true }, `◇ ${s.childStatusCounts.label.toUpperCase()}`),
          h(
            Box,
            { flexDirection: 'row', flexWrap: 'wrap' },
            ...Object.entries(s.childStatusCounts.counts).map(([k, v]) => h(
              Box,
              { key: k, marginRight: 2 },
              h(Text, {}, h(Text, { color: statusColor(k) }, '●'), ` ${k} `, h(Text, { bold: true }, String(v))),
            )),
          ),
        ),
    // Real, subtree-scoped usage (levelStatsFor already computes it, filtered by
    // descendantTaskIds) was computed and silently dropped on the floor — never
    // rendered anywhere on the entity's own Overview card. Owner req 2026-09-27: "prd, epic, task each must have
    // usage block with providers & models & tokens count & price in usd" — the SAME
    // UsageByModelTable the separate Usage tab (F2) uses, now also shown directly here.
    h(
      Box,
      { borderStyle: 'round', borderColor: PALETTE.cost, paddingX: 1, flexDirection: 'column', flexShrink: 0 },
      h(Text, { color: PALETTE.cost, bold: true }, `◇ USAGE${s.usage.usageEvents > 0 ? ` (${s.usage.usageEvents})` : ''}`),
      s.usage.usageEvents === 0
        ? h(Text, {}, '  ', h(NoValue, { text: 'no usage events recorded yet' }))
        : h(
            Box,
            { flexDirection: 'column' },
            h(Text, {}, h(ClassPill, { cls: 'EXACT' }), ` ${s.usage.qualifiers.EXACT} exact  `, h(ClassPill, { cls: 'APPROXIMATE' }), ` ${s.usage.qualifiers.APPROXIMATE} approx  `, h(ClassPill, { cls: 'UNKNOWN' }), ` ${s.usage.qualifiers.UNKNOWN} unknown`),
            s.usage.unobservableCount > 0 ? h(Text, { color: 'gray' }, `  ${s.usage.unobservableCount} unobservable (integrity condition, not folded into the counts above)`) : null,
            h(Box, { height: 1 }),
            h(UsageByModelTable, { byModel: s.usage.byModel }),
          ),
    ),
  );
}

export function OverviewPane(props: { readonly detail: OverviewDetail; readonly detailsExpanded: boolean }): React.ReactElement {
  const detail = props.detail;
  if (detail.kind === 'task') {
    const c = detail.card;
    return h(
      Box,
      { flexDirection: 'column' },
      h(Text, {}, h(Text, { backgroundColor: KIND_BADGE.task ?? PALETTE.brand, color: 'black', bold: true }, ' TASK '), ' ', h(Text, { color: statusColor(c.status) }, '●'), ' ', h(Text, { bold: true }, c.title), ' ', h(Text, { color: 'gray' }, c.status), c.mock === true ? h(Text, { color: PALETTE.cost }, ' · mock') : null),
      h(Box, { height: 1 }),
      // Same two-column grid as EntityCard — left = static
      // identity/config, right = live/derived state.
      h(
        Box,
        { flexDirection: 'row', flexShrink: 0 },
        h(
          Box,
          { flexDirection: 'column', flexGrow: 1, flexBasis: 0, marginRight: 2 },
          h(
            Box,
            { borderStyle: 'round', borderColor: PALETTE.description, paddingX: 1, flexDirection: 'column', marginBottom: 1, flexShrink: 0 },
            h(Text, { color: PALETTE.description, bold: true }, '◇ ABOUT'),
            c.description !== undefined && c.description !== null && c.description.trim().length > 0
              ? h(MarkdownText, { text: c.description })
              : h(NoValue, { text: taskDescriptionAbsence(c.id) }),
          ),
          h(
            Box,
            { borderStyle: 'round', borderColor: PALETTE.metadata, paddingX: 1, flexDirection: 'column', marginBottom: 1, flexShrink: 0 },
            h(Text, { color: PALETTE.metadata, bold: true }, '◇ METADATA'),
            h(Text, { color: 'gray' }, `  created ${c.meta.created?.slice(0, 19).replace('T', ' ') ?? '—'}`),
            h(Text, { color: 'gray' }, `  updated ${c.meta.updated?.slice(0, 19).replace('T', ' ') ?? '—'}`),
          ),
          h(
            Box,
            { borderStyle: 'round', borderColor: PALETTE.description, paddingX: 1, flexDirection: 'column', marginBottom: 1, flexShrink: 0 },
            h(Text, { color: PALETTE.description, bold: true }, '◇ ROUTING'),
            h(Text, { color: 'gray' }, `  priority ${c.priority ?? 'no value'}`),
            h(Text, { color: 'gray' }, `  model ${c.requiredProvider ?? '?'}/${c.requiredModel ?? '?'}${c.requiredThinking !== null ? ` (${c.requiredThinking} thinking)` : ''}`),
            h(Text, { color: 'gray' }, `  story ${c.storyId ?? 'no value'}`),
            c.checkCommand !== null ? h(Text, { color: 'gray' }, `  check ${c.checkCommand}`) : null,
            c.reversibility !== null ? h(Text, { color: 'gray' }, `  reversibility ${c.reversibility}`) : null,
            c.estimatedCost !== null ? h(Text, { color: 'gray' }, `  estimated cost ${c.estimatedCost}`) : null,
            c.taskCardPath !== null ? h(Text, { color: 'gray' }, `  task card ${c.taskCardPath}`) : null,
          ),
          // Same collapse-by-default pattern as EntityCard's PRD blocks ('d' toggles
          // props.detailsExpanded) — the task card file's content is real markdown,
          // often long, and a hint beats truncated/garbled content until asked for.
          h(
            Box,
            { borderStyle: 'round', borderColor: PALETTE.description, paddingX: 1, flexDirection: 'column', marginBottom: 1, flexShrink: 0 },
            h(Text, { color: PALETTE.description, bold: true }, `◇ DETAILS${props.detailsExpanded || c.content === null ? '' : ' (press d to expand)'}`),
            c.content === null
              ? h(Text, {}, '  ', h(NoValue, { text: 'task card file not found' }))
              : props.detailsExpanded
                ? h(MarkdownText, { text: c.content })
                : null,
          ),
          h(
            Box,
            { borderStyle: 'round', borderColor: PALETTE.dependencies, paddingX: 1, flexDirection: 'column', flexShrink: 0 },
            h(Text, { color: PALETTE.dependencies, bold: true }, `◇ DEPENDENCIES${c.dependsOn.length > 0 ? ` (${c.dependsOn.length})` : ''}`),
            c.dependsOn.length === 0
              ? h(Text, {}, '  ', h(NoValue, { text: 'no dependency edges recorded for this task (create with: planning task dependency add --task-id <task-id> --depends-on-task-id <task-id> --kind <ordinary|contract>)' }))
              : h(Box, { flexDirection: 'column' }, ...c.dependsOn.map((d) => h(
                  Text,
                  { key: d.dependsOnTaskId },
                  '  ', h(Text, { color: statusColor(d.status) }, '●'), ` ${d.name} `,
                  h(Text, { color: 'gray' }, `(${d.dependsOnTaskId} · ${d.status} · ${d.kind})`),
                ))),
          ),
        ),
        h(
          Box,
          { flexDirection: 'column', flexGrow: 1, flexBasis: 0 },
          h(
            Box,
            { borderStyle: 'round', borderColor: PALETTE.cost, paddingX: 1, flexDirection: 'column', marginBottom: 1, flexShrink: 0 },
            h(Text, { color: PALETTE.cost, bold: true }, '◇ COST'),
            h(Text, {}, '  ', c.costUsd === null ? h(NoValue, { text: 'not bound yet' }) : `$${c.costUsd.toFixed(4)} (APPROX)`),
          ),
          // Owner req 2026-09-27: "prd, epic, task each must have usage block with
          // providers & models & tokens count & price in usd" — same UsageByModelTable
          // the separate Usage tab already renders, scoped to just this task's events.
          h(
            Box,
            { borderStyle: 'round', borderColor: PALETTE.cost, paddingX: 1, flexDirection: 'column', marginBottom: 1, flexShrink: 0 },
            h(Text, { color: PALETTE.cost, bold: true }, '◇ USAGE'),
            c.byModel.length === 0 ? h(Text, {}, '  ', h(NoValue, { text: 'no usage events recorded yet' })) : h(UsageByModelTable, { byModel: c.byModel }),
          ),
          h(
            Box,
            { borderStyle: 'round', borderColor: PALETTE.liveWork, paddingX: 1, flexDirection: 'column', marginBottom: 1, flexShrink: 0 },
            h(Text, { color: PALETTE.liveWork, bold: true }, `◇ AGENTS${c.agents.length > 0 ? ` (${c.agents.length})` : ''}${props.detailsExpanded ? '' : ' (press d for trace)'}`),
            c.agents.length === 0
              ? h(Text, {}, '  ', h(NoValue, { text: 'none' }))
              : h(Box, { flexDirection: 'column' }, ...c.agents.map((a, i) => h(AgentTraceRow, { key: a.runId || i, entry: a, detailsExpanded: props.detailsExpanded }))),
          ),
          h(
            Box,
            { borderStyle: 'round', borderColor: PALETTE.metadata, paddingX: 1, flexDirection: 'column', marginBottom: 1, flexShrink: 0 },
            h(Text, { color: PALETTE.metadata, bold: true }, `◇ STATUS HISTORY${c.statusHistory.length > 0 ? ` (${c.statusHistory.length})` : ''}`),
            c.statusHistory.length === 0
              ? h(Text, {}, '  ', h(NoValue, { text: 'no recorded transitions' }))
              : h(Box, { flexDirection: 'column' }, ...c.statusHistory.map((s, i) => h(
                  Text,
                  { key: i },
                  `  ${s.recordedAt.slice(0, 19).replace('T', ' ')}  `,
                  h(Text, { color: 'gray' }, `${s.fromStatus ?? '—'} → `),
                  h(Text, { color: statusColor(s.toStatus) }, s.toStatus),
                  h(Text, { color: 'gray' }, `  (${s.actor})`),
                ))),
          ),
        ),
      ),
    );
  }
  if (detail.kind === 'entity') {
    return h(
      Box,
      { flexDirection: 'column' },
      h(EntityCard, { entity: detail.entity, detailsExpanded: props.detailsExpanded }),
      h(Box, { height: 1 }),
      h(LevelOnly, { stats: detail.stats }),
    );
  }
  return h(LevelOnly, { stats: detail.stats });
}

// Shared by UsagePane (full-tab view), LevelOnly (project/prd/epic/story overview), and
// the task card's own USAGE panel (owner req: "prd, epic, task each must have usage
// block with providers & models & tokens count & price in usd") — one real per-provider/
// model breakdown renderer, never three copies to drift apart.
export function UsageByModelTable(props: { readonly byModel: readonly UsageByModel[] }): React.ReactElement {
  const byModel = props.byModel;
  const byProvider = new Map<string, UsageByModel[]>();
  for (const m of byModel) {
    const list = byProvider.get(m.provider) ?? [];
    list.push(m);
    byProvider.set(m.provider, list);
  }
  const modelExactCost = (m: UsageByModel): number => m.exactCostUsd ?? (m.approximateCosts === undefined && m.costClass === 'EXACT' ? m.costUsd : 0);
  const modelApproxCosts = (m: UsageByModel): readonly { value: number; pricingVersion: string }[] => m.approximateCosts ?? (m.costClass === 'APPROXIMATE' ? [{ value: m.costUsd, pricingVersion: m.pricingVersion ?? 'unknown pricing version' }] : []);
  // A value exists only where at least one measurement of that class was recorded; an
  // all-UNKNOWN model must never render as EXACT 0 tok / $0.0000.
  const hasExactTokens = (m: UsageByModel): boolean => m.exactTokenMeasurements !== undefined ? m.exactTokenMeasurements > 0 : (m.exactTokens === undefined && m.tokensClass === 'EXACT');
  const hasExactCost = (m: UsageByModel): boolean => m.exactCostMeasurements !== undefined ? m.exactCostMeasurements > 0 : (m.exactCostUsd === undefined && m.approximateCosts === undefined && m.costClass === 'EXACT');
  const modelApproxTokens = (m: UsageByModel): readonly { value: number; pricingVersion: string }[] => m.approximateTokens ?? (m.tokensClass === 'APPROXIMATE' ? [{ value: m.tokens, pricingVersion: m.pricingVersion ?? 'unknown pricing version' }] : []);
  const modelKnownCost = (m: UsageByModel): number | null => {
    const approx = modelApproxCosts(m);
    if (!hasExactCost(m) && approx.length === 0) return null;
    return (hasExactCost(m) ? modelExactCost(m) : 0) + approx.reduce((n, v) => n + v.value, 0);
  };
  const sumKnown = (ms: readonly UsageByModel[]): number | null => {
    const vals = ms.map(modelKnownCost).filter((v): v is number => v !== null);
    return vals.length === 0 ? null : vals.reduce((n, v) => n + v, 0);
  };
  const grandCost = sumKnown(byModel);
  const providers = [...byProvider.entries()];
  if (byModel.length === 0) return h(NoValue, {});
  return h(
    Box,
    { flexDirection: 'column' },
    ...providers.map(([provider, models], pi) => {
      const color = PROVIDER_COLORS[pi % PROVIDER_COLORS.length] ?? PALETTE.brand;
      const subCost = sumKnown(models);
      const share = subCost === null || grandCost === null || grandCost === 0 ? 0 : subCost / grandCost;
      return h(
        Box,
        { key: provider, flexDirection: 'column', marginBottom: 1 },
        h(Text, {}, h(Text, { color, bold: true }, `■ ${provider}`), ' ', h(Text, { color: 'gray' }, subCost === null ? '$ UNKNOWN' : `$${subCost.toFixed(4)} (${(share * 100).toFixed(0)}%)`)),
        ...(subCost === null ? [] : [h(Bar, { done: Math.round(share * 100), total: 100, width: 30, color })]),
        ...models.map((m) => {
          const unknownN = (m.unknownTokenMeasurements ?? 0) + (m.unknownCostMeasurements ?? 0);
          return h(
            Text,
            { key: m.model, color: 'gray' },
            `  ${m.model.padEnd(20).slice(0, 20)} `,
            ...(hasExactTokens(m) || hasExactCost(m)
              ? [h(Text, { color: 'gray', key: 'exact' }, `EXACT${hasExactTokens(m) ? ` ${(m.exactTokens ?? m.tokens).toLocaleString()} tok` : ''}${hasExactCost(m) ? ` $${modelExactCost(m).toFixed(4)}` : ''}  `)]
              : []),
            ...modelApproxTokens(m).map((v) => h(Text, { color: 'yellow', key: `at-${v.pricingVersion}` }, `APPROXIMATE ${v.value.toLocaleString()} tok (${v.pricingVersion})  `)),
            ...modelApproxCosts(m).map((v) => h(Text, { color: 'yellow', key: `ac-${v.pricingVersion}` }, `$${v.value.toFixed(4)} (${v.pricingVersion})  `)),
            ...(unknownN > 0 ? [h(Text, { color: 'gray', key: 'unknown' }, `UNKNOWN (${unknownN} measurement${unknownN === 1 ? '' : 's'})`)] : []),
          );
        }),
      );
    }),
    h(Text, { bold: true }, grandCost === null ? 'TOTAL  UNKNOWN' : `TOTAL  $${grandCost.toFixed(4)}`),
  );
}

export function UsagePane(props: { readonly detail: UsageDetail }): React.ReactElement {
  const detail = props.detail;
  return h(
    Box,
    { flexDirection: 'column' },
    h(Text, { color: PALETTE.brand, bold: true }, '◇ USAGE — BY PROVIDER/MODEL'),
    h(Box, { height: 1 }),
    h(UsageByModelTable, { byModel: detail.summary.byModel }),
  );
}

/** Agents (F3) — a selectable, icon-led list of every real agent run in the current
 * subtree; ↑/↓ moves the selection, →/enter drills into ONE agent's own dedicated detail
 * screen. */
export function AgentsPane(props: {
  readonly detail: AgentsDetail;
  readonly width?: number;
  readonly selectedIndex: number;
  readonly drilled: boolean;
  readonly detailsExpanded: boolean;
  readonly dispatchedIndex: number;
}): React.ReactElement {
  const agents = props.detail.agents;
  if (props.drilled) {
    const agent = agents[props.selectedIndex];
    return agent === undefined ? h(NoValue, { text: 'no agent selected' }) : h(AgentDetailScreen, { entry: agent, detailsExpanded: props.detailsExpanded, dispatchedIndex: props.dispatchedIndex });
  }
  return h(
    Box,
    { flexDirection: 'column' },
    h(Text, { color: PALETTE.liveWork, bold: true }, `◇ AGENTS${agents.length > 0 ? ` (${agents.length}) — ↑/↓ select, →/enter open` : ''}`),
    h(Box, { height: 1 }),
    agents.length === 0
      ? h(NoValue, { text: 'no agent runs recorded for this subtree yet' })
      : h(Box, { flexDirection: 'column' }, ...agents.map((a, i) => {
          const selected = i === props.selectedIndex;
          const rowWidth = Math.max(30, (props.width ?? 120) - 6);
          return h(
            Text,
            { key: a.runId || i, bold: selected, underline: selected, wrap: 'truncate' },
            ...agentRowSpans(a, rowWidth, selected).map((s, si) => h(Text, { key: si, color: s.color, bold: s.bold }, s.text)),
          );
        })),
  );
}

/** One agent's own dedicated screen, same two-column grid every other card in this
 * dashboard uses — LEFT (static identity: ABOUT, DISPATCHED), RIGHT (derived/live state:
 * COST, TRACE). ABOUT/DISPATCHED (real sub-tasks THIS run admitted, when it's an
 * orchestrator — parsed from its own trace's real `child_admitted` dispatch summaries,
 * never a fabricated ancestry edge), COST (real, scoped to just this run's own
 * usage_recorded events), TRACE (last 5 events collapsed — high overview — or the full real trace
 * expanded via 'd', same DETAILS-toggle discipline every other card already uses, now
 * with a per-category icon per line). The DISPATCHED rows are SELECTABLE when focus is
 * on (ink-app.ts moves `dispatchedIndex`): →/enter on a selected row jumps to the F3
 * agent entry whose real `taskId` EXACTLY equals that dispatch record's task id — a
 * no-match stays put (named non-navigation), never a fuzzy jump. */
export function AgentDetailScreen(props: { readonly entry: AgentTraceEntry; readonly detailsExpanded: boolean; readonly dispatchedIndex: number }): React.ReactElement {
  const a = props.entry;
  const roleColor = a.role === 'orchestrator' ? PALETTE.brand : PALETTE.liveWork;
  const dispatched = a.trace.filter((e) => e.eventType === 'child_admitted' && e.summary.startsWith('dispatched task '));
  return h(
    Box,
    { flexDirection: 'column' },
    h(Text, { color: 'gray' }, '← press ← to go back to the list'),
    h(Box, { height: 1 }),
    h(Text, {}, h(Text, { color: roleColor }, agentRoleIcon(a.role)), ` ${a.role}  `, h(Text, { bold: true }, a.agentId ?? a.model ?? 'unknown agent')),
    h(Box, { height: 1 }),
    h(
      Box,
      { flexDirection: 'row', flexShrink: 0 },
      h(
        Box,
        { flexDirection: 'column', flexGrow: 1, flexBasis: 0, marginRight: 2 },
        h(
          Box,
          { borderStyle: 'round', borderColor: roleColor, paddingX: 1, flexDirection: 'column', marginBottom: 1, flexShrink: 0 },
          h(Text, { color: roleColor, bold: true }, '◇ ABOUT'),
          h(Text, { color: 'gray' }, `  run ${a.runId}`),
          a.taskId !== null ? h(Text, { color: 'gray' }, `  task ${a.taskId}${a.taskTitle !== null ? ` — ${a.taskTitle}` : ''}`) : null,
          h(Text, { color: 'gray' }, `  model ${a.provider !== null ? `${a.provider}/` : ''}${a.model ?? '?'}${a.thinking != null ? ` (${a.thinking} thinking)` : ''}`),
          h(Text, { color: 'gray' }, `  ${agentStateIcon(a.state)} state ${a.state}${a.attempt !== null ? ` · attempt ${a.attempt}` : ''}`),
          a.paneId !== null ? h(Text, { color: 'gray' }, `  pane ${a.paneId}`) : null,
          h(Text, { color: 'gray' }, `  duration ${agentDurationText(a)}`),
        ),
        h(
          Box,
          { borderStyle: 'round', borderColor: PALETTE.children, paddingX: 1, flexDirection: 'column', flexShrink: 0 },
          h(Text, { color: PALETTE.children, bold: true }, `◇ DISPATCHED${dispatched.length > 0 ? ` (${dispatched.length}) — ↑/↓ select · →/enter open` : ''}`),
          dispatched.length === 0
            ? h(Text, {}, '  ', h(NoValue, { text: 'none (a leaf run has no sub-agents of its own)' }))
            : h(Box, { flexDirection: 'column' }, ...dispatched.map((e, i) => {
                const selected = i === props.dispatchedIndex;
                return h(Text, { key: i, color: 'gray', bold: selected }, `  ${selected ? '▸' : '●'} ${e.summary.slice('dispatched task '.length)}`);
              })),
        ),
      ),
      h(
        Box,
        { flexDirection: 'column', flexGrow: 1, flexBasis: 0 },
        h(
          Box,
          { borderStyle: 'round', borderColor: PALETTE.cost, paddingX: 1, flexDirection: 'column', marginBottom: 1, flexShrink: 0 },
          h(Text, { color: PALETTE.cost, bold: true }, '◇ COST'),
          h(Text, {}, '  ', a.costUsd === null ? h(NoValue, { text: 'not bound yet' }) : `$${a.costUsd.toFixed(4)} (APPROX)`),
        ),
        h(
          Box,
          { borderStyle: 'round', borderColor: 'gray', paddingX: 1, flexDirection: 'column', flexShrink: 0 },
          h(Text, { bold: true }, `◇ TRACE (${a.trace.length})${props.detailsExpanded || a.trace.length <= 5 ? '' : ' — press d for full trace'}`),
          a.trace.length === 0
            ? h(Text, {}, '  ', h(NoValue, { text: 'no events recorded' }))
            : h(
                Box,
                { flexDirection: 'column' },
                ...(props.detailsExpanded ? a.trace : a.trace.slice(-5)).map((e, i) => h(
                  Text, { key: i, color: 'gray' }, `  ${e.recordedAt.slice(0, 19).replace('T', ' ')}  ${traceEventIcon(e.eventType)} ${e.summary}`,
                )),
              ),
        ),
      ),
    ),
  );
}

export interface ExplorerFrameProps {
  readonly source: SourceIdentity;
  readonly freshness: Freshness;
  readonly tree: ExplorerTree;
  readonly selection: Selection | null;
  readonly collapsed: ReadonlySet<string>;
  readonly showTerminal?: boolean;
  readonly view: ExplorerView;
  readonly detail: OverviewDetail | UsageDetail | AgentsDetail | null;
  readonly selectedNode: TreeNode | null;
  readonly terminalWidth: number;
  readonly terminalHeight: number;
  readonly contentScroll: number;
  readonly focus: boolean;
  readonly detailsExpanded: boolean;
  /** F3 Agents view only: which row is selected in the list, whether it's drilled into
   * its own dedicated screen, and that screen's own DETAILS-toggle state (separate from
   * `detailsExpanded` above, which is keyed per tree node, not per agent run). */
  readonly agentIndex: number;
  readonly agentDrilled: boolean;
  readonly agentDetailsExpanded: boolean;
  /** F3 drilled screen only: which DISPATCHED row is selected (→/enter navigates to the
   * agent entry with the exact same real taskId, or stays put when there is none). */
  readonly agentDispatchedIndex: number;
  readonly selectedKpi?: DashboardKpi;
  readonly systemKpi?: DashboardKpi;
}

/** The header's second Text span (schema/authority/freshness) truncated so the WHOLE
 * header line (with the leading '⬢ ZENER' brand span, plus the bordered Box's own
 * border+paddingX overhead of 4 cols) never exceeds `terminalWidth` — i.e. never wraps
 * to a second line. This matters beyond cosmetics: `rowHeight` below assumes the header
 * is EXACTLY 3 rows (border-top, one text row, border-bottom). A real bug found by
 * reproducing at 80x24 (the header text was long enough to wrap there): when the header
 * silently grows to 4 rows, the fixed `terminalHeight` budget (outer Box, `overflow:
 * 'hidden'`) is 1 row short, and Yoga shrinks the ONE sibling Box with no explicit
 * height/flexShrink — the stat-chip strip — squeezing each chip's 2 text rows
 * (label, value) into 1, which Ink then draws overlapping (value overwrites the start
 * of the label). Truncating here keeps the header's real height matching the constant
 * the budget arithmetic assumes, at any terminal width. */
export function formatKpiCost(kpi: DashboardKpi): string {
  const exact = kpi.exactCostUsd === null ? 'EXACT no value' : `EXACT $${kpi.exactCostUsd.toFixed(4)}`;
  const approximate = kpi.approximateCostUsd === null ? 'APPROXIMATE no value' :
    `APPROXIMATE $${kpi.approximateCostUsd.toFixed(4)}${kpi.approximatePricingVersion === null ? '' : ` (${kpi.approximatePricingVersion})`}`;
  return `${exact} · ${approximate} · UNKNOWN ${kpi.unknownCostMeasurements} measurements`;
}

function headerTail(props: ExplorerFrameProps): string {
  const ageSeconds = Math.max(0, Math.floor((Date.now() - Date.parse(props.freshness.lastGoodAt)) / 1000));
  const age = ageSeconds < 60 ? `${ageSeconds}s ago` : `${Math.floor(ageSeconds / 60)}m ago`;
  const full = ` · schema=${props.source.schema} · ${props.source.authority}  updated ${age}${props.freshness.lastPollFailed ? ' (last poll failed, showing last good)' : ''}`;
  const brandLen = '⬢ ZENER'.length;
  const overhead = 4; // round border (2) + paddingX (2)
  const maxLen = Math.max(0, props.terminalWidth - overhead - brandLen);
  if (full.length <= maxLen) return full;
  return maxLen <= 1 ? full.slice(0, maxLen) : `${full.slice(0, maxLen - 1)}…`;
}

/** The full explorer frame: header, view tabs, a KPI strip in Overview, [tree pane |
 * detail pane], footer. The ONE composing
 * component both `--once` (a single static render) and the live interactive App use.
 *
 * CRITICAL: the outer Box is capped to `terminalHeight` with `overflow: 'hidden'`.
 * Without this, a tall entity card (long ABOUT text, many DEPENDENCIES/CHILDREN rows)
 * makes Ink print MORE physical terminal rows than the terminal has — a real,
 * owner-reported corruption bug: Ink's
 * `log-update` redraw repositions the cursor by moving it UP the exact row-count of the
 * PREVIOUS frame to overwrite it; when that count exceeds the terminal's own row count,
 * the cursor-up sequence clamps at row 1, so the rewrite lands in the wrong place and
 * stale rows from the taller previous frame are left behind, looking like duplicated
 * content with the header pushed off-screen. Capping height forces Ink to never emit
 * more rows than the terminal has, so the row-count math driving log-update's redraw
 * is always consistent with the real screen.
 * Content taller than its allotted region scrolls via `contentScroll`/`]`/`[`
 * (ink-app.ts) — the `]`/`[` content-scroll the deleted hand-rolled engine had,
 * re-implemented here via a fixed-height clip Box + a negative `marginTop` shift. */
export function ExplorerFrame(props: ExplorerFrameProps): React.ReactElement {
  const treeWidth = Math.min(40, Math.floor(props.terminalWidth * 0.3));
  const detail = props.detail;
  const showOverviewKpis = props.view === 'overview';
  const stats = detail !== null && 'stats' in detail ? detail.stats : undefined;
  const entity = detail !== null && 'stats' in detail && detail.kind === 'entity' ? detail.entity : undefined;
  const unavailable = detail === null ? 'updating' : 'no value';
  // Keep the Overview strip mounted across asynchronous selection-detail reads: it is a
  // fixed part of the frame, not a signal that the current request has completed.
  const rowHeight = Math.max(5, props.terminalHeight - 3 - 1 - (showOverviewKpis ? 4 : 0) - 1);
  return h(
    Box,
    { flexDirection: 'column', width: props.terminalWidth, height: props.terminalHeight, overflow: 'hidden' },
    h(
      Box,
      { borderStyle: 'round', borderColor: PALETTE.brand, paddingX: 1, flexShrink: 0 },
      h(Text, { color: PALETTE.brand, bold: true }, '⬢ ZENER'),
      h(Text, { color: 'gray' }, headerTail(props)),
      h(Text, { color: props.showTerminal === true ? PALETTE.metadata : 'gray' }, props.showTerminal === true ? '  [H] HISTORY' : '  [H] LIVE'),
    ),
    h(
      Box,
      { paddingX: 1, flexShrink: 0 },
      h(
        Text,
        {},
        h(Text, { color: props.view === 'overview' ? PALETTE.brand : 'gray', bold: props.view === 'overview', underline: props.view === 'overview' }, '[F1] Overview'),
        '    ',
        h(Text, { color: props.view === 'usage' ? PALETTE.brand : 'gray', bold: props.view === 'usage', underline: props.view === 'usage' }, '[F2] Usage'),
        '    ',
        h(Text, { color: props.view === 'agents' ? PALETTE.brand : 'gray', bold: props.view === 'agents', underline: props.view === 'agents' }, '[F3] Agents'),
      ),
    ),
    showOverviewKpis
      ? h(
          Box,
          { paddingX: 1, flexShrink: 0, flexDirection: 'row', flexWrap: 'wrap' },
          h(StatChip, { label: 'PROGRESS', value: stats === undefined ? unavailable : progressText(stats.progress).trim(), color: PALETTE.brand }),
          h(StatChip, { label: 'TASKS', value: stats === undefined ? unavailable : String(stats.progress.total), color: PALETTE.metadata }),
          h(StatChip, { label: 'COST', value: entity === undefined ? unavailable : entity.costUsd === null ? 'no value' : `$${entity.costUsd.toFixed(2)}`, color: PALETTE.cost }),
          h(StatChip, { label: 'LIVE (SELECTED)', value: props.selectedKpi === undefined ? unavailable : String(props.selectedKpi.live), color: PALETTE.liveWork }),
          props.systemKpi !== undefined ? h(StatChip, { label: 'LIVE (SYSTEM)', value: String(props.systemKpi.live), color: PALETTE.liveWork }) : null,
          props.systemKpi !== undefined ? h(StatChip, { label: 'COST (SYSTEM)', value: formatKpiCost(props.systemKpi), color: PALETTE.cost }) : null,
        )
      : null,
    h(
      Box,
      { flexDirection: 'row', paddingX: 1, height: rowHeight, overflow: 'hidden' },
      // Owner req: 'f' hides the tree pane (ink-app.ts toggles `focus`) — the detail
      // card takes the full frame width, matching the deleted hand-rolled engine's
      // `fullContent` behavior.
      props.focus ? null : h(TreePane, { tree: props.tree, selection: props.selection, collapsed: props.collapsed, width: treeWidth, height: rowHeight }),
      h(
        Box,
        { flexDirection: 'column', borderStyle: 'round', borderColor: 'gray', flexGrow: 1, paddingX: 1, marginLeft: props.focus ? 0 : 1, height: rowHeight, overflow: 'hidden' },
        h(Text, { color: PALETTE.brand, bold: true }, props.selectedNode ? `${props.selectedNode.kind.toUpperCase()} · ${props.selectedNode.name}` : 'nothing selected'),
        h(Box, { height: 1 }),
        // The real scroll region (owner req: content scrolls instead of being silently
        // truncated). `overflow:'hidden'` on this fixed-height Box clips anything past
        // its bottom edge; the inner Box's `marginTop: -contentScroll` shifts the
        // (possibly much taller) natural content UP by that many rows, so rows that
        // would otherwise be clipped at the bottom scroll into view. `]`/`[` (ink-app.ts)
        // drive `contentScroll`, reset to 0 on selection/view change.
        h(
          Box,
          { flexGrow: 1, overflow: 'hidden', flexDirection: 'column' },
          h(
            Box,
            { flexDirection: 'column', flexShrink: 0, marginTop: -props.contentScroll },
            detail === null
              ? h(NoValue, {})
              // Dispatch on detail's OWN shape, never on `props.view` alone: `view`
              // (keypress-driven state) and `detail` (async-fetched) can be one render
              // frame apart after a Tab press — the effect that refetches `detail` for
              // the new view runs AFTER the commit where `view` already changed, so a
              // single frame can carry the NEW view with the OLD detail shape. Trusting
              // `view` there crashed UsagePane on `undefined.byModel` (caught in manual
              // testing). `'summary' in detail` is UsageDetail's own discriminant;
              // AgentsDetail carries an explicit `kind: 'agents'` (a plain `'agents' in
              // detail` check produces an unhelpful intersection type here — neither
              // OverviewDetail variant has a top-level `agents` key, but TS can't narrow
              // that cleanly across a union-of-unions without an explicit tag).
              : 'summary' in detail ? h(UsagePane, { detail })
                : detail.kind === 'agents' ? h(AgentsPane, { detail, width: props.terminalWidth, selectedIndex: props.agentIndex, drilled: props.agentDrilled, detailsExpanded: props.agentDetailsExpanded, dispatchedIndex: props.agentDispatchedIndex })
                  : h(OverviewPane, { detail, detailsExpanded: props.detailsExpanded }),
          ),
        ),
      ),
    ),
    h(Box, { paddingX: 1, flexShrink: 0 }, h(Text, { color: 'gray' },
      props.view === 'agents' && props.focus
        ? (props.agentDrilled ? 'q quit · ← back · ↑/↓ select dispatch · →/enter open dispatch · d full trace · f unfocus' : 'q quit · ↑/↓ select · →/enter open · ← unfocus')
        : 'q quit · ↑/↓ move (scroll when focused) · →/enter expand · ← collapse · ]/[ scroll · f focus · d details · Tab switch view')),
  );
}
