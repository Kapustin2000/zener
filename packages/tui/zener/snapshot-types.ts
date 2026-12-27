// Zener snapshot v1.1 — contract types. Mirrors
// Pure types: no I/O, no Store imports (UIs must stay Store-free). All rules/derivations live in snapshot-build.ts
// (the harness side); consumers render these fields and compute nothing about statuses, scope, progress or stuck.

export const SNAPSHOT_SCHEMA = 'zener-snapshot/1' as const;
export const SNAPSHOT_MINOR = 1 as const;
export type Counts = Record<string, number>;

/** Single source of vocabulary and rules (consumers must not hardcode these). */
export interface SnapRules {
  openStatuses: string[]; closedStatuses: string[]; stuckStatuses: string[]; statusOrder: string[];
  terminalExecutionStates: string[];
  /** A dispatched task with no live run counts as stuck after this many hours. */
  stuckDispatchedAfterHours: number;
  /** Product attribution rule: a task belongs to tasks.productId; its project is a second, independent axis. */
  taskProductSource: 'tasks.productId';
}
export interface SnapRunning { id: string; taskId: string | null; modelId: string; role: string; state: string; startedAt: string }
export interface SnapStuckRef { taskId: string; title: string; status: string; since: string; updatedAt: string }
export interface SnapNeedsAttention { failed: number; blocked: number; oldest: SnapStuckRef | null }

export interface SnapProduct {
  id: string; status: string; repositoryPath: string; projectCount: number;
  /** Counts of tasks with tasks.productId = this product (project link irrelevant). */
  taskCounts: Counts; openCounts: Counts; executionCounts: Counts; lastUpdatedAt: string | null;
  /** Tasks of this product that live in a project of ANOTHER product. */
  foreignProjectTasks: number;
}
export interface SnapProject {
  id: string; productId: string | null; name: string; description: string; status: string;
  prdCount: number; epicCount: number; storyCount: number;
  /** Counts by project LINK (task -> story -> epic/prd -> project), any task product. */
  taskCounts: Counts; openCounts: Counts; executionCounts: Counts;
  /** Deprecated: max(project row, tasks). Use lastActivityAt. */
  lastUpdatedAt: string | null;
  /** Latest task update / run end-or-start in this project (tasks + runs only); null = none recorded. */
  lastActivityAt: string | null;
  needsAttention: SnapNeedsAttention;
  /** Deprecated alias of needsAttention.oldest. */
  oldestStuck: SnapStuckRef | null;
  dispatchedTasks: number;
  /** Running NOW. source says where it came from: live executions, or (when the run table is stale) dispatched tasks. */
  running: SnapRunning[]; runningSource: 'executions' | 'dispatched-tasks';
}
export interface SnapTask {
  id: string; title: string; status: string; priority: string | null;
  /** tasks.productId. */
  productId: string | null;
  /** Linked project (null = no story/project link). */
  projectId: string | null;
  /** Product of the linked project (null if no project). Differs from productId for "foreign" tasks. */
  projectProductId: string | null;
  storyId: string | null; provider: string | null; model: string | null; updatedAt: string;
  /** Set when the task's story chain points at a project that was REMOVED (the task is orphaned, never hidden). */
  orphanProjectId: string | null;
}
export interface SnapStuck {
  taskId: string; title: string; status: string; reason: 'failed' | 'blocked' | 'dispatched_no_live_run';
  projectId: string | null; productId: string | null; since: string; updatedAt: string; ageHours: number;
}
export interface SnapAgent { name: string; productId: string; syncedAt: string }
export interface SnapExecution {
  id: string; taskId: string | null; agentId: string | null; modelId: string; role: string; state: string;
  outcome: string | null; startedAt: string; endedAt: string | null; projectId: string | null; productId: string | null;
}
export interface SnapFreshness {
  tasksUpdatedAt: string | null; executionsStartedAt: string | null;
  /** The run table is not trustworthy as "who runs now" (no recent run while tasks are dispatched, or very old). */
  runsStale: boolean; runsStaleReason: string | null;
}
export interface SnapActivity { days: string[]; tasksCompleted: number[]; executionsStarted: number[] }

/** One node of a product's project tree (a project card). kind says how the group relates to the scope product. */
export interface SnapGroup {
  key: string; kind: 'project' | 'foreign-project' | 'no-project' | 'orphaned-project';
  projectId: string | null; projectProductId: string | null; name: string; description: string;
  /** Counts of THIS SCOPE PRODUCT's tasks in this group. */
  taskCounts: Counts; openCounts: Counts; needsAttention: SnapNeedsAttention;
  lastActivityAt: string | null; dispatchedTasks: number;
  running: SnapRunning[]; runningSource: 'executions' | 'dispatched-tasks';
}
export interface SnapScope {
  productId: string; status: string; repositoryPath: string;
  totals: { projects: number; prds: number; epics: number; stories: number; tasks: number; agents: number; executions: number; taskCounts: Counts };
  openCounts: Counts; needsAttention: SnapNeedsAttention;
  /** Projects whose projects.productId is this product. */
  projectIds: string[];
  /** The project tree: own projects (even empty), foreign projects holding this product's tasks, and "no project". */
  groups: SnapGroup[];
  /** Bounded per (project, status): all failed/blocked/dispatched/ready; at most 25 of proposed/completed/abandoned. */
  tasks: SnapTask[]; tasksTruncated: boolean;
  /** true in a per-product slice (`observe snapshot --slice ID`): `tasks` is the COMPLETE list of this product's tasks. */
  tasksComplete: boolean;
  attention: SnapStuck[];
  running: SnapRunning[]; runningSource: 'executions' | 'dispatched-tasks';
  executions: { byState: Counts; byModel: Counts; recent: SnapExecution[] };
  agents: SnapAgent[];
  freshness: SnapFreshness; activity: SnapActivity;
}
/** Planning entities whose project was removed (their identity still names it). Shown as a separate group, never hidden. */
export interface OrphanPrd { id: string; name: string; status: string }
export interface OrphanEpic { id: string; name: string; status: string; prdId: string | null }
export interface OrphanStory { id: string; title: string; status: string; epicId: string | null }
export interface OrphanGroup {
  /** The removed project every entity below pointed at. */
  missingProjectId: string;
  prds: OrphanPrd[]; epics: OrphanEpic[]; stories: OrphanStory[];
  taskCounts: Counts; tasks: SnapTask[]; tasksTruncated: boolean;
}
export interface SnapOrphaned {
  groups: OrphanGroup[];
  totals: { groups: number; prds: number; epics: number; stories: number; tasks: number };
}
export interface CoreProduct {
  id: string; status: string; projects: number; tasks: number;
  taskCounts: Counts; openCounts: Counts; failed: number; blocked: number; dispatched: number; ready: number;
  /** completed / (tasks - abandoned - cancelled), integer 0..100; null when the product has no tasks. */
  progressPct: number | null;
  health: 'bad' | 'warn' | 'ok' | 'idle';
  lastActivityAt: string | null; runs: number; runningNow: number; oldestStuck: SnapStuckRef | null;
}
export interface SnapDecision { id: string; title: string; productId: string | null; ask: string; recommended: string; since: string; urgency: 'high' | 'normal' | 'low' }
export interface SnapBudget { provider: string; window: string; usedPct: number | null; resetsAt: string | null; note: string }
export interface SnapWarning { code: string; text: string; productId: string | null }
export interface SnapCore {
  products: CoreProduct[]; stuck: SnapStuck[];
  ownerDecisions: SnapDecision[] | null; budgets: SnapBudget[] | null;
  warnings: SnapWarning[];
  totals: { products: number; stuck: number; decisions: number | null; worstBudgetPct: number | null };
  sources: { decisions: 'file' | 'store' | 'none'; budgets: 'store' | 'none' };
}

export interface Snapshot {
  schema: typeof SNAPSHOT_SCHEMA; schemaMinor: number;
  generatedAt: string;
  source: { schema: string; buildMs: number; truncatedReads: string[] };
  rules: SnapRules;
  totals: {
    products: number; projects: number; prds: number; epics: number; stories: number;
    tasks: number; agents: number; executions: number; taskCounts: Counts;
  };
  products: SnapProduct[];
  projects: SnapProject[];
  /** Tasks with no project link; byProduct splits them by tasks.productId. */
  unassigned: { taskCounts: Counts; byProduct: Record<string, Counts> };
  /** Union of every scope's bounded task list (newest first). */
  tasks: SnapTask[]; tasksTruncated: boolean;
  /** Global stuck list (= core.stuck), kept for compatibility. */
  attention: SnapStuck[];
  agents: SnapAgent[];
  executions: {
    byState: Counts; byModel: Counts; recent: SnapExecution[];
    byProduct: Record<string, { byState: Counts; byModel: Counts }>;
  };
  freshness: SnapFreshness;
  activity: SnapActivity & { byProduct: Record<string, { tasksCompleted: number[]; executionsStarted: number[] }> };
  core: SnapCore;
  /** PRDs/epics/stories/tasks whose project was removed, grouped by the missing project. Never hidden, never merged into products. */
  orphaned: SnapOrphaned;
  /** Per-product view, computed by the harness. Keyed by product id (core keeps its own scope; the overview is `core`). */
  scopes: Record<string, SnapScope>;
  /** Product id when this snapshot is a per-product slice (only that scope, full task list); null = the normal bounded snapshot. */
  slice: string | null;
}

/** Optional operator-maintained decisions file (--decisions FILE): zener-extras/1 or a bare array. */
export interface ExtrasDecision { id: string; title: string; product?: string | null; productId?: string | null; ask: string; recommended: string; since: string; urgency: 'high' | 'normal' | 'low' }
