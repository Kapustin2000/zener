// cli/commands/observe/dashboard/explorer-types.ts — pure data types for the dashboard v2
// "Style-1 explorer": a persistent left tree (project -> epic -> story -> task, labeled
// "Product" at the root per the owner-approved copy) plus a 4-view right pane
// (Overview/PRD/History/Usage) that follows the tree selection. No I/O, no ANSI — tree.ts
// and entity-detail.ts build these from the Store; explorer-render.ts turns them into text.

import type { EventRow, UsageByModel, UsageSummary } from './types.ts';

export const EXPLORER_VIEWS = ['overview', 'usage', 'agents'] as const;


/** `total` counts descendant TASKS only (never the node itself); `done` counts those with
 * status `verified`. `{done:0,total:0}` is a real, computed zero — never confused with
 * UNKNOWN (which this type cannot express; a node always has SOME computed progress). */





/** One task-level dependency edge, carrying the target task's OWN real name/status
 * — same "is this actually blocking me right now"
 * status-color discipline the entity-level DependencyTarget already uses, just with the
 * dependency `kind` (ordinary/contract) task_dependencies rows carry that entity-level
 * edges don't. */


/** One real, historical agent-run row (visible at every
 * level, project/prd/epic/story/task alike, not just the currently-dispatched task).
 *
 * Sourced from TWO different real places, surfaced honestly rather than merged into one
 * fabricated shape:
 * - `role: 'leaf'` rows come from the real `agent_executions` table (`listExecutions`) —
 *   `agentId`/`model`/`state`/`attempt`/`paneId`/`startedAt`/`endedAt`/`outcome` are all
 *   real columns.
 * - `role: 'orchestrator'` rows come from `run_start`/`run_end` events directly (today's
 *   executions projector never writes an orchestrator admission into `agent_executions`
 *   at all — see entity-detail.ts's buildAgentTrace header for the exact gap) —
 *   `provider`/`model` are real (the run_start payload), `attempt`/`outcome` are always
 *   `null` (not tracked for an orchestrator run today), `state` is only ever the binary
 *   'running'/'ended' this dashboard can actually observe.
 *
 * `trace` is this run's OWN chronological event list (§retrace) — filtered from
 * `allEvents` by run_id, real, possibly empty (a run whose events predate this
 * dashboard's read window, never fabricated to look non-empty).
 *
 * NOT included: any parent-run / "who launched whom" edge. `agent_executions.
 * parentExecutionId` is unconditionally written `null` by the current projector, and
 * `lineage_link` (the one event that DOES carry a real parent_run_id) is only emitted on
 * a separate CLI path the real task scheduler never uses — a genuine backend gap, not a
 * UI omission. Fabricating a spawn tree from this data would violate this dashboard's
 * evidence discipline; this type stays a flat, role-tagged list until that gap closes. */


/** One dependency target, grouped under the `from` node's id in
 * `EntityCardFields.dependencies`. Carries the target's own real status (for at-a-glance
 * "is this actually blocking me right now" coloring in the renderer, reusing the same
 * status-color rule every other status dot uses) and `externalProject` (the OTHER
 * project's name) when the edge crosses a project boundary — `null` for a same-project
 * edge. */





/** Agents (F3): every real agent-run row for the current selection's WHOLE subtree
 * (project/prd/epic/story/task alike — `descendantTaskIds` already collapses a task
 * selection to just itself), full trace always shown (a dedicated page has the width a
 * half-column Overview card panel doesn't). Same AgentTraceEntry shape the Overview card's
 * compact AGENTS panel already renders — one real source, two views of it. */
export type { AgentsDetail, UsageDetail, UsagePerTaskRow, PrdField, EntityCardFields, DependencyTarget, EntityChildSummary, AgentTraceEntry, OverviewDetail, LevelStats, LabeledStatusCounts, TaskCardFields, TaskDependencyRow, TaskStatusHistoryEntry, Selection, ExplorerTree, TreeNode, Progress, TreeNodeKind, ExplorerView } from './types.ts';
