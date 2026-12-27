// Shim inventory: explorer-types.ts re-exports the explorer model types; group-commands.ts re-exports GroupCommand and GroupViewState; ink-app.ts re-exports ExplorerDataSource; mission-control.ts re-exports Mission* types; tab-groups.ts re-exports GroupMode and LaneTab; tree.ts re-exports TreeRows and FlatTreeRow.
// packages/tui/dashboard/types.ts — pure data types shared by the v2 Explorer's data
// layer (data.ts/explorer-data.ts/entity-detail.ts/tree.ts) and its Ink render layer.
// No I/O, no ANSI.
//
// Trimmed 2026-09-27 (owner: move the UI to Ink, delete the v1 legacy flat-tab engine and
// the pages/ drill-down mode — v2 Explorer is the sole surviving UI). Removed:
// DASHBOARD_TABS/DashboardTab, NeedsYouKind/NeedsYouItem, EntityRow, CensusSummary,
// ViewModel/ViewModelResult — all v1-ViewModel-only shapes with no v2 consumer (verified
// via the pre-migration inventory: v2's entity-detail.ts/explorer-data.ts import only
// DashboardCtx/SourceIdentity/StoreUnavailable/EventRow/UsageSummary from this file).

import type { EventReader } from '../../../src/store/event-store/types.ts';
import type { StoredEvent } from '../../../src/store/guard/types.ts';
import type { CensusReport, AdmittedPane } from '../../../src/runtime/census/types.ts';

/** The minimal, structural slice of the CLI's `CommandContext` (packages/cli/context.ts)
 * this package actually reads. Deliberately NOT an import of CommandContext itself — this
 * package has zero imports from @zener/cli (v0 minimal honest split, owner decision): the
 * real CommandContext a command builds is a superset of this shape and satisfies it
 * structurally at every call site in packages/cli, with no cast needed. */
export interface DashboardCtx {
  readonly now?: () => Date;
  readonly abortSignal?: AbortSignal;
  readonly eventReader?: () => EventReader;
}

/** EXACT/APPROXIMATE/UNKNOWN classification counts — the three MUST stay distinct
 * (never collapsed into one number) per the usage-aggregate accounting rule. */
export interface UsageQualifierCounts {
  readonly EXACT: number;
  readonly APPROXIMATE: number;
  readonly UNKNOWN: number;
}

export interface UsageSummary {
  readonly usageEvents: number;
  readonly groups: number;
  readonly qualifiers: UsageQualifierCounts;
  /** usage_unobservable integrity conditions — a NAMED absence, distinct from a
   * generic UNKNOWN measurement and from a silent zero. Never folded into `qualifiers`. */
  readonly unobservableCount: number;
  readonly modelCoverage: readonly string[];
  /** Per provider/model rollup (owner req 2026-09-26): tokens + $ cost, each carrying its
   * own evidence class — the same qualifier discipline as the aggregate totals above. */
  readonly byModel: readonly UsageByModel[];
}

export interface UsageByModel {
  readonly provider: string;
  readonly model: string;
  readonly tokens: number;
  readonly tokensClass: 'EXACT' | 'APPROXIMATE' | 'UNKNOWN';
  readonly costUsd: number;
  readonly costClass: 'EXACT' | 'APPROXIMATE' | 'UNKNOWN';
  readonly pricingVersion?: string;
  /** Separate class totals; these are never combined into the legacy scalar fields. */
  readonly exactTokens?: number;
  readonly exactCostUsd?: number;
  /** Number of EXACT token measurements contributing to exactTokens (0 → no exact value exists). */
  readonly exactTokenMeasurements?: number;
  /** Number of raw EXACT cost measurements contributing to exactCostUsd. */
  readonly exactCostMeasurements?: number;
  readonly approximateTokens?: readonly { readonly value: number; readonly pricingVersion: string }[];
  readonly approximateCosts?: readonly { readonly value: number; readonly pricingVersion: string }[];
  readonly unknownTokenMeasurements?: number;
  readonly unknownCostMeasurements?: number;
}

export interface EventRow {
  readonly recordedAt: string;
  readonly eventType: string;
  readonly runId: string | undefined;
  readonly summary: string;
}

/** Data-source identity shown in the header — never a credential or a URL with one. */
export interface SourceIdentity {
  readonly schema: string;
  readonly authority: string;
}

/** A cheap "has anything changed" signal: two monotonic, append-only high-water marks
 * (event_stream's identity column, task_state_events' identity column — the ONE log every
 * taskmgr entity create/transition writes to, so it stands in for project/epic/task
 * freshness without querying those three tables). Both are `bigint identity` columns, so
 * equality here is sufficient: append-only means a higher value never goes missing. */
export interface FreshnessProbe {
  readonly eventStreamMaxId: string | null;
  readonly taskStateMaxId: string | null;
}

/** A read failure, named by code (never a stack). */
export interface StoreUnavailable {
  readonly code: string;
  readonly message: string;
}

/** Poll freshness for the header/footer: how long since the last GOOD read, and
 * whether the most recent poll attempt itself failed (last good frame is kept). */
export interface Freshness {
  readonly lastGoodAt: string;
  readonly staleMs: number;
  readonly lastPollFailed: boolean;
  readonly lastPollError: string | undefined;
}

export interface DashboardKpi {
  readonly live: number;
  readonly liveAsOf: string | null;
  readonly liveSource: 'recorded_pane_evidence' | 'recorded_census' | 'unknown';
  /** Cost evidence classes are separate; they must never be arithmetically blended. */
  readonly exactCostUsd: number | null;
  readonly approximateCostUsd: number | null;
  readonly approximatePricingVersion: string | null;
  readonly unknownCostMeasurements: number;
}

// Cross-file dashboard type declarations centralized for C1 placement; origin modules re-export shims.

export interface AgentsDetail {
  readonly kind: 'agents';
  readonly agents: readonly AgentTraceEntry[];
}

export interface UsageDetail {
  readonly summary: UsageSummary;
  readonly perTask: readonly UsagePerTaskRow[];
}

export interface UsagePerTaskRow {
  readonly taskId: string;
  readonly taskName: string;
  readonly usageEvents: number;
}

export interface PrdField {
  readonly label: string;
  readonly value: string;
  readonly list: boolean;
}

export interface EntityCardFields {
  readonly kind: 'project' | 'prd' | 'epic' | 'story';
  readonly id: string;
  readonly title: string;
  readonly status: string;
  /** Primary narrative; null renders the named planning amend command. */
  readonly description: string | null;
  /** Direct children (prd -> epics, epic -> stories, story -> tasks) as mini-card rows —
   * owner-directed consolidation: opening a card shows what is inside without drilling. */
  readonly children: readonly EntityChildSummary[];
  /** Open gates recorded on the latest task_state_events detail (`open_gates` array or
   * `open_gate` string) of an IN_PROGRESS epic/story. Omitted/empty = none recorded. */
  readonly openGates?: readonly string[];
  /** Real edges lifted from task_dependencies to the owning epic (a PRD card's children)
   * or prd (a project card's children) — carries the target's own real status (for
   * at-a-glance "is this actually blocking me" coloring) and `externalProject` when it's
   * owned by a DIFFERENT project (task.id has no project scoping at all, so a task-level
   * edge can legitimately point cross-project). Empty until such edges exist.
   * `dependenciesMock` is a SEPARATE flag from the whole-card `mock` — the dependency
   * lifting can be real even while the card's cost/live-work sections are mock, or vice
   * versa, so this section tags itself independently, never borrowing the whole-card flag. */
  readonly dependencies: Readonly<Record<string, readonly DependencyTarget[]>>;
  readonly dependenciesMock?: boolean;
  /** True when mock values fill sections lacking backend data (rendered with a mock tag). */
  readonly mock?: boolean;
  /** Total cost so far (USD, APPROX class — derived from usage; null = not bound yet,
   * rendered as named absence until the usage-binding lane lands). */
  readonly costUsd: number | null;
  /** Every agent that has worked, or is working, in this subtree — historical, not just
   * the currently-dispatched task (see AgentTraceEntry for the role/source/trace shape).
   * Empty array is a named absence, never fabricated. */
  readonly agents: readonly AgentTraceEntry[];
  /** Card metadata line: created / updated / actor (named absence when unknown). */
  readonly meta: { readonly created: string | null; readonly updated: string | null; readonly actor: string | null };
  /** PRD only, display order — problem/solution/success-criteria/out-of-scope (the same
   * labeled fields the PRD view renders; `list` marks newline-separated checklists). Empty
   * for epic/story, which carry a plain `description` instead. */
  readonly blocks: readonly PrdField[];
}

export interface DependencyTarget {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  /** Status of the task that owns the outgoing edge. */
  readonly fromStatus?: string;
  /** Ordinary/contract is the recorded task_dependencies kind. */
  readonly kind?: string;
  /** True when the target is not terminal-completed and therefore still blocks. */
  readonly blocking?: boolean;
  readonly externalProject: string | null;
  /** True when the target is outside the selected entity's descendant scope. */
  readonly outsideScope?: boolean;
}

export interface EntityChildSummary {
  readonly kind: TreeNode['kind'];
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly done: number;
  readonly total: number;
  readonly rework?: number;
  /** True when any descendant task is `dispatched` — agents are working on it right now. */
  readonly active: boolean;
  /** Usage events scoped to the child's descendant tasks (owner-directed live spend). */
  readonly usage: { readonly events: number; readonly exact: number; readonly approximate: number; readonly unknown: number };
}

export interface AgentTraceEntry {
  readonly runId: string;
  readonly taskId: string | null;
  /** The real task's own title, resolved from the tree — `null` when unresolved (a
   * cross-project/stale reference, or the task-card's own single-agent list, where the
   * selected task already IS the title shown one level up). Never a fabricated name. */
  readonly taskTitle: string | null;
  readonly role: string;
  readonly agentId: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly thinking?: string | null;
  readonly state: string;
  readonly attempt: number | null;
  readonly paneId: string | null;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  readonly outcome: string | null;
  /** Durable leaf-report event ids filed for this run (named absence when none). */
  readonly leafReportIds?: readonly string[];
  /** Real cost (USD, APPROX) scoped to just THIS run's own usage_recorded events — a
   * finer-grained number than the whole-subtree COST/USAGE panels, `null` when this run
   * has none (never a fabricated split of the subtree total). */
  readonly costUsd: number | null;
  /** UNKNOWN = usage was recorded but no cost measured (costUsd null); absent = no usage. */
  readonly costClass?: 'EXACT' | 'APPROXIMATE' | 'UNKNOWN';
  readonly trace: readonly EventRow[];
}

export type OverviewDetail =
  | { readonly kind: 'task'; readonly card: TaskCardFields }
  | { readonly kind: 'entity'; readonly entity: EntityCardFields; readonly stats: LevelStats }
  | { readonly kind: 'level'; readonly stats: LevelStats };

export interface LevelStats {
  /** Status counts over every descendant TASK (never the node's own children's status) —
   * sum always equals `progress.total`, the same task population `progress` counts. */
  readonly taskStatusCounts: Readonly<Record<string, number>>;
  /** Direct-children status counts, labeled by kind (e.g. a project's direct epics, an
   * epic's direct stories) — `null` when the node's direct children ARE tasks (a story),
   * since `taskStatusCounts` already covers that population. */
  readonly childStatusCounts: LabeledStatusCounts | null;
  readonly progress: Progress;
  readonly usage: UsageSummary;
  readonly latestEvents: readonly EventRow[];
}

export interface LabeledStatusCounts {
  readonly label: string; // e.g. "Epics", "Stories" — which kind these counts are over
  readonly counts: Readonly<Record<string, number>>;
}

export interface TaskCardFields {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  /** Optional task description; older task rows may not carry the column yet. */
  readonly description?: string | null;
  readonly priority: number | null;
  readonly requiredProvider: string | null;
  readonly requiredModel: string | null;
  readonly requiredThinking: string | null;
  readonly checkCommand: string | null;
  readonly reversibility: string | null;
  readonly estimatedCost: string | null;
  readonly taskCardPath: string | null;
  /** The task card FILE's own real markdown content, read from `taskCardPath` — `null`
   * when there's no path, or the file is unreadable (cleaned-up run artifact, moved,
   * etc.). A named absence, never a crash over an optional read this card doesn't own
   * the lifecycle of. */
  readonly content: string | null;
  readonly storyId: string | null;
  readonly dependsOn: readonly TaskDependencyRow[];
  readonly statusHistory: readonly TaskStatusHistoryEntry[];
  /** Own usage-derived cost so far (USD, APPROX class; null = not bound yet) — same
   * discipline as EntityCardFields.costUsd, scoped to just this one task's events. */
  readonly costUsd: number | null;
  /** Own per-provider/model usage breakdown (tokens + $), scoped to just this task's
   * events — same UsageByModel shape the separate Usage tab already renders, now also
   * available directly on the card (owner req: "prd, epic, task each must have usage
   * block with providers & models & tokens count & price in usd"). */
  readonly byModel: readonly UsageByModel[];
  /** Every real agent_executions row (plus any orchestrator run_start/run_end pair) whose
   * task_id is THIS task — historical, not just "currently dispatched" (owner req
   * 2026-09-27). Empty array is a named absence, never fabricated. */
  readonly agents: readonly AgentTraceEntry[];
  readonly meta: { readonly created: string | null; readonly updated: string | null };
  /** True when costUsd/agents are demo-fixture values (never indistinguishable from a
   * real Store-derived task card). */
  readonly mock?: boolean;
}

export interface TaskDependencyRow {
  readonly dependsOnTaskId: string;
  readonly kind: string;
  readonly name: string;
  readonly status: string;
}

export interface TaskStatusHistoryEntry {
  readonly recordedAt: string;
  readonly fromStatus: string | null;
  readonly toStatus: string;
  readonly actor: string;
}

export interface Selection {
  readonly kind: TreeNodeKind;
  readonly id: string;
}

export interface ExplorerTree {
  readonly roots: readonly TreeNode[];
  /** Tasks with no `storyIdentityId` cannot be placed in the tree — a task carries no
   * project/epic FK, only an optional `storyIdentityId` and an unrelated product_registry
   * `productId`. Counted here, never silently dropped and never fabricated into the tree. */
  readonly unassignedTaskCount: number;
}

export interface TreeNode {
  readonly kind: TreeNodeKind;
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly progress: Progress;
  readonly children: readonly TreeNode[];
}

export interface Progress {
  readonly done: number;
  readonly total: number;
  /** Rework lanes (task ids ending -fix/-fixN/-rN) under this node: NOT part of done/total.
   * Omitted when zero. */
  readonly rework?: number;
}

export type TreeNodeKind = 'project' | 'prd' | 'epic' | 'story' | 'task';

export type ExplorerView = 'overview' | 'usage' | 'agents';

export interface GroupCommand {
  readonly id: string;
  readonly description: string;
  run(state: GroupViewState, lanes: readonly MissionLane[], arg?: string): GroupViewState;
}

export interface GroupViewState { readonly mode: GroupMode; readonly tabIndex: number; readonly pages: Readonly<Record<string, number>> }

export interface ExplorerDataSource {
  readonly initialTree: ExplorerTree;
  readonly initialSource: SourceIdentity;
  readonly initialSystemKpi?: import('./types.ts').DashboardKpi;
  readonly fetchDetail: (node: TreeNode, view: ExplorerView) => Promise<OverviewDetail | UsageDetail | AgentsDetail>;
  /** `undefined` for the demo path (static fixture, never refetches). For the live path:
   * called on every poll tick; returns `null` when `probeFreshness` found nothing changed
   * (skip the tree rebuild), or a fresh `{tree, source}` when it did. */
  readonly loadTree?: (showTerminal: boolean) => Promise<{ readonly tree: ExplorerTree; readonly source: SourceIdentity }>;
  readonly poll?: { readonly intervalMs: number; readonly check: (showTerminal?: boolean) => Promise<{ readonly tree: ExplorerTree; readonly source: SourceIdentity; readonly systemKpi?: import('./types.ts').DashboardKpi } | null> };
}

export interface MissionRenderOptions { readonly groupMode?: GroupMode; readonly pages?: Readonly<Record<string, number>>; readonly tabIndex?: number }

export interface MissionSnapshot {
  lanes: readonly MissionLane[]; tokens: number | null; cost: number | null;
  tokensByClass: Readonly<Record<string, number>>; costByClass: Readonly<Record<string, number>>;
  usageAbsence: string | null; quota: readonly MissionQuota[]; progress: Record<string, Record<string, number>>;
  stuck: readonly string[]; events: readonly string[]; orchestration: readonly string[]
}

export interface MissionTaskmgrData {
  readonly projects?: readonly Record<string, unknown>[];
  readonly tasks?: readonly Record<string, unknown>[];
  readonly products?: readonly Record<string, unknown>[];
  readonly epics?: readonly Record<string, unknown>[];
  readonly transitions?: readonly Record<string, unknown>[];
}

export interface MissionLane { pane: string; task: string; provider: string; model: string; thinking: string; age: string; step: string; tail: readonly string[]; product?: string; goal?: string }

export interface MissionQuota { provider: string; window: string; remaining_pct: number; resets_at: string }

export interface LaneTab { readonly id: string; readonly label: string; readonly lanes: readonly MissionLane[] }

export type GroupMode = 'by-product' | 'by-goal' | 'flat';

export interface FlatTreeRow {
  readonly node: TreeNode;
  readonly depth: number;
}

export interface TreeRows {
  readonly projects: readonly Record<string, unknown>[];
  readonly prds: readonly Record<string, unknown>[];
  readonly epics: readonly Record<string, unknown>[];
  readonly stories: readonly Record<string, unknown>[];
  readonly tasks: readonly Record<string, unknown>[];
}
