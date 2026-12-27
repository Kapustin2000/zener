//! Snapshot contract and the on-demand task detail
//! (`observe task`). Pure data: all rules live on the harness side; this crate only renders these fields.
use serde::Deserialize;
use std::collections::HashMap;

pub type Counts = HashMap<String, u64>;

#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Rules {
    pub open_statuses: Vec<String>,
    pub status_order: Vec<String>,
    pub stuck_dispatched_after_hours: u64,
}
#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Freshness {
    pub tasks_updated_at: Option<String>,
    pub executions_started_at: Option<String>,
    pub runs_stale: bool,
    pub runs_stale_reason: Option<String>,
}
#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct StuckRef {
    pub task_id: String,
    pub title: String,
    pub status: String,
    pub since: String,
}
#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct NeedsAttention {
    pub failed: u64,
    pub blocked: u64,
    pub oldest: Option<StuckRef>,
}
#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Running {
    pub id: String,
    pub task_id: Option<String>,
    pub model_id: String,
    pub role: String,
    pub state: String,
    pub started_at: String,
}
#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Task {
    pub id: String,
    pub title: String,
    pub status: String,
    pub priority: Option<String>,
    pub product_id: Option<String>,
    pub project_id: Option<String>,
    pub project_product_id: Option<String>,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub updated_at: String,
    pub orphan_project_id: Option<String>,
}
#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Stuck {
    pub task_id: String,
    pub title: String,
    pub status: String,
    pub reason: String,
    pub project_id: Option<String>,
    pub product_id: Option<String>,
    pub since: String,
    pub age_hours: u64,
}
#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Group {
    pub key: String,
    pub kind: String,
    pub project_id: Option<String>,
    pub project_product_id: Option<String>,
    pub name: String,
    pub description: String,
    pub task_counts: Counts,
    pub open_counts: Counts,
    pub needs_attention: NeedsAttention,
    pub last_activity_at: Option<String>,
    pub dispatched_tasks: u64,
    pub running: Vec<Running>,
    pub running_source: String,
}
#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ScopeTotals {
    pub projects: u64,
    pub tasks: u64,
    pub agents: u64,
    pub executions: u64,
    pub task_counts: Counts,
}
#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Scope {
    pub product_id: String,
    pub status: String,
    pub repository_path: String,
    pub totals: ScopeTotals,
    pub open_counts: Counts,
    pub needs_attention: NeedsAttention,
    pub groups: Vec<Group>,
    pub tasks: Vec<Task>,
    pub tasks_truncated: bool,
    pub tasks_complete: bool,
    pub attention: Vec<Stuck>,
    pub running: Vec<Running>,
    pub running_source: String,
    pub freshness: Freshness,
}
#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct CoreProduct {
    pub id: String,
    pub status: String,
    pub projects: u64,
    pub tasks: u64,
    pub task_counts: Counts,
    pub open_counts: Counts,
    pub failed: u64,
    pub blocked: u64,
    pub dispatched: u64,
    pub ready: u64,
    pub progress_pct: Option<u64>,
    pub health: String,
    pub last_activity_at: Option<String>,
    pub running_now: u64,
    pub oldest_stuck: Option<StuckRef>,
}
#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Decision {
    pub id: String,
    pub title: String,
    pub product_id: Option<String>,
    pub ask: String,
    pub recommended: String,
    pub since: String,
    pub urgency: String,
}
#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Budget {
    pub provider: String,
    pub window: String,
    pub used_pct: Option<f64>,
    pub resets_at: Option<String>,
    pub note: String,
}
#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Warning {
    pub code: String,
    pub text: String,
    pub product_id: Option<String>,
}
#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct CoreTotals {
    pub products: u64,
    pub stuck: u64,
    pub decisions: Option<u64>,
    pub worst_budget_pct: Option<f64>,
}
#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Core {
    pub products: Vec<CoreProduct>,
    pub stuck: Vec<Stuck>,
    pub owner_decisions: Option<Vec<Decision>>,
    pub budgets: Option<Vec<Budget>>,
    pub warnings: Vec<Warning>,
    pub totals: CoreTotals,
}
/// PRDs/epics/stories/tasks whose project was removed: a separate group in the overview, never hidden (computed by the harness).
#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct OrphanPrd {
    pub id: String,
    pub name: String,
    pub status: String,
}
#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct OrphanEpic {
    pub id: String,
    pub name: String,
    pub status: String,
    pub prd_id: Option<String>,
}
#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct OrphanStory {
    pub id: String,
    pub title: String,
    pub status: String,
    pub epic_id: Option<String>,
}
#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct OrphanGroup {
    pub missing_project_id: String,
    pub prds: Vec<OrphanPrd>,
    pub epics: Vec<OrphanEpic>,
    pub stories: Vec<OrphanStory>,
    pub task_counts: Counts,
    pub tasks: Vec<Task>,
    pub tasks_truncated: bool,
}
#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct OrphanTotals {
    pub groups: u64,
    pub prds: u64,
    pub epics: u64,
    pub stories: u64,
    pub tasks: u64,
}
#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Orphaned {
    pub groups: Vec<OrphanGroup>,
    pub totals: OrphanTotals,
}
#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Snapshot {
    pub schema: String,
    pub schema_minor: u64,
    pub generated_at: String,
    pub rules: Rules,
    pub freshness: Freshness,
    pub core: Core,
    pub scopes: HashMap<String, Scope>,
    pub orphaned: Orphaned,
    pub slice: Option<String>,
}

// ---- on-demand task detail (observe task --task-id ID --json) ----
#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct DetailTask {
    pub id: String,
    pub title: String,
    pub status: String,
    pub priority: Option<String>,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub thinking: Option<String>,
    pub reversibility: Option<String>,
    pub estimated_cost: Option<String>,
    pub markdown: String,
}
#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RunRow {
    pub id: String,
    pub state: String,
    pub model_id: String,
    pub role: String,
    pub outcome: Option<String>,
    pub started_at: String,
    pub ended_at: Option<String>,
}
#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct HistoryRow {
    pub at: String,
    pub from: Option<String>,
    pub to: String,
    pub actor: Option<String>,
    pub note: Option<String>,
}
#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct GraphNode {
    pub id: String,
    pub title: String,
    pub status: String,
    pub depth: u32,
    #[serde(rename = "self")]
    pub is_self: bool,
}
#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct GraphEdge {
    pub from: String,
    pub to: String,
    pub kind: String,
}
#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Graph {
    pub nodes: Vec<GraphNode>,
    pub edges: Vec<GraphEdge>,
}
#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct TaskDetail {
    pub task: DetailTask,
    pub history: Vec<HistoryRow>,
    pub runs: Vec<RunRow>,
    pub graph: Graph,
}

pub fn count(c: &Counts, k: &str) -> u64 {
    c.get(k).copied().unwrap_or(0)
}
pub fn total(c: &Counts) -> u64 {
    c.values().sum()
}
