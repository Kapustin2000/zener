// cli/commands/observe/dashboard/entity-detail.ts — builds the right pane's per-view data
// (Overview/Usage) for the tree's current selection. Reuses the same readers data.ts and
// tree.ts already use — no second SQL path.
//
// The separate PRD/History tabs (F2/F3) were removed 2026-09-26 (owner: "completely
// useless") — buildPrdDetail/buildHistoryDetail and their view-specific helpers are gone.
// A PRD's intent blocks (problem/solution/success-criteria/out-of-scope) still render via
// the Overview entity card's `blocks` field (buildOverviewDetail below) — that path never
// depended on the removed PRD tab.

import { readFile } from 'node:fs/promises';
import type { Kysely } from 'kysely';
import type { Database } from '../../../src/store/index.ts';
import { showEntity, listEntity } from '../../../src/gateway/taskmgr/read-entity.ts';
import { taskmgrSchema } from '../../../src/store/repositories/taskmgr/schema.ts';
import { listTaskStateEventsForEntity } from '../../../src/store/repositories/taskmgr/task-state-event.ts';
import { listTaskDependencies, listAllTaskDependencies } from '../../../src/store/repositories/taskmgr/task-dependency.ts';
import { listExecutions } from '../../../src/store/repositories/executions/list.ts';
import type { RawEvent } from '../../../src/gateway/reads/types.ts';
import { env } from '../../../src/config/env.ts';
import { buildUsageSummary, buildEventRows, isUsageEvent } from './data.ts';
import { descendantTaskIds, findNode } from './tree.ts';
import type { ExplorerTree, TreeNode } from './explorer-types.ts';
import type {
  AgentsDetail, AgentTraceEntry, DependencyTarget, EntityCardFields, LabeledStatusCounts, LevelStats,
  OverviewDetail, Selection, TaskCardFields, UsageDetail, UsagePerTaskRow, PrdField,
} from './explorer-types.ts';
import type { EventRow } from './types.ts';

// Short display name for a tool in the hook_progress_observed summary: keep the last
// path segment only ("npx pi/lib/tools/read.ts" → "read.ts", "mcp__x__y" → "y"), never a
// rewritten or guessed name — purely a truncation of what the emitter actually reported.
function shortToolName(tool: string): string {
  const last = tool.split('/').pop() ?? tool;
  const tail = last.includes('__') ? (last.split('__').pop() ?? last) : last;
  return tail.length > 24 ? `${tail.slice(0, 23)}…` : tail;
}

function truncate(s: string, max = 160): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

// Note: several event types already carry real
// authored/observed content this summarizer was silently discarding into a bare
// event-type label (`default: return event.event_type`) — decision_recorded's
// chosen/summary/rationale (src/gateway/composition/local-harness.ts / src/gateway/
// maintenance/maintenance.ts), operator_message/message_ack's real text/target/status
// (src/communication/mailbox/operator-mailbox.ts), planner_decision's real
// runnable_now task-id list (src/orchestration/schedule/planning/decisions.ts), and —
// same event_type as a scheduler dispatch admission, but a DIFFERENT payload shape —
// child_admitted/started/completed/failed can ALSO represent OBSERVED intercom/protocol
// traffic carrying real redacted `text`/`direction`/`message_kind`
// (src/communication/persistence.ts) rather than a task-dispatch record. Checked first,
// since the same event_type string covers both real sources.
export function summarizeAgentEvent(event: RawEvent): string {
  const payload = event.payload as Record<string, unknown> | null;
  if (typeof payload?.text === 'string' && typeof payload.direction === 'string') {
    return `${String(payload.message_kind ?? 'message')} (${payload.direction}): "${truncate(payload.text)}"`;
  }
  switch (event.event_type) {
    case 'run_start': return `run started (role ${String(payload?.role ?? '?')}, ${String(payload?.provider ?? '?')}/${String(payload?.model ?? '?')})`;
    case 'run_end': return `run ended${payload?.reason !== undefined ? ` (${String(payload.reason)})` : ''}`;
    case 'agent_registered': return `agent registered (role ${String(payload?.role ?? '?')})`;
    // Real dispatch details — launch.ts's real child_admitted payload carries the full
    // TaskRecord under `record`: task_id/agent_id/provider/model. This is a scheduler
    // orchestrator's own trace entry for "I just dispatched task X to agent Y" — shown
    // whenever the payload actually carries a record (never fabricated when absent).
    case 'child_admitted': {
      const record = payload?.record as Record<string, unknown> | undefined;
      if (record === undefined) return 'child admitted';
      const target = record.provider !== undefined || record.model !== undefined ? `${String(record.provider ?? '?')}/${String(record.model ?? '?')}` : null;
      return `dispatched task ${String(record.task_id ?? '?')} to ${String(record.agent_id ?? 'agent')}${target !== null ? ` (${target})` : ''}`;
    }
    case 'child_started': return 'child started';
    case 'child_completed': return `child completed${payload?.outcome !== undefined ? ` (${String(payload.outcome)})` : ''}`;
    case 'child_failed': return `child failed${payload?.reason !== undefined ? ` (${String(payload.reason)})` : ''}`;
    case 'child_killed': return 'child killed';
    case 'pane_lifecycle': return String(payload?.transition ?? 'pane lifecycle');
    // hook_progress_observed (real emitter: src/orchestration/dispatch/attempt/
    // protocol-routing.ts routeHookProgress): payload carries condition/source/phase/
    // turn_index/tool_count/tool_errors/tools. Render the REAL tool count and short tool
    // names when both are present; a named absence when the emitter didn't report them —
    // never an invented count or list (evidence discipline).
    case 'integrity_condition': {
      if (payload?.condition === 'hook_progress_observed') {
        const phase = typeof payload.phase === 'string' ? payload.phase : null;
        const toolCount = typeof payload.tool_count === 'number' ? payload.tool_count : null;
        const tools = Array.isArray(payload.tools)
          ? (payload.tools as unknown[]).filter((t): t is string => typeof t === 'string')
          : null;
        const toolsPart = toolCount === null || tools === null
          ? 'tools not reported'
          : tools.length === 0
            ? 'no tools'
            : `${toolCount} tools: ${tools.slice(0, 4).map(shortToolName).join(', ')}${tools.length > 4 ? ', …' : ''}`;
        return `hook progress${phase !== null ? ` (${phase})` : ''}: ${toolsPart}`;
      }
      return String(payload?.condition ?? 'integrity condition');
    }
    // Real emitter: src/communication/delivery/session-binding.ts — status 'reported'
    // carries the actual pi_session_id the child reported; status 'not_reported' records
    // the named absence WITH its reason (child_closed_without_report |
    // provider_no_session_id | invalid_report). Never render a fabricated session id.
    case 'child_pi_session_binding': {
      if (payload?.status === 'reported' && typeof payload.pi_session_id === 'string') {
        return `pi session bound: ${payload.pi_session_id}`;
      }
      const reason = typeof payload?.reason === 'string' ? payload.reason : 'UNKNOWN';
      return `pi session not reported (${reason})`;
    }
    case 'usage_recorded': return 'usage recorded';
    // Declared record only (never model-internal reasoning) — but the declared fields
    // ARE real authored content, not a bare tag.
    case 'decision_recorded': return `decision: ${String(payload?.chosen ?? '?')} — ${truncate(String(payload?.summary ?? payload?.rationale ?? ''))}`;
    // Real per-tick scheduling content: which tasks the planner decided are runnable now.
    case 'planner_decision': {
      const runnable = Array.isArray(payload?.runnable_now) ? payload.runnable_now as unknown[] : [];
      return runnable.length > 0 ? `planner decision: runnable now — ${runnable.map(String).join(', ')}` : 'planner decision';
    }
    case 'operator_message': return `mailbox → ${String(payload?.target ?? '?')}: "${truncate(String(payload?.text ?? ''))}"`;
    case 'message_ack': return `mailbox ack: ${String(payload?.status ?? '?')}`;
    default: return event.event_type;
  }
}

function buildRunTrace(allEvents: readonly RawEvent[], runId: string): EventRow[] {
  return allEvents
    .filter((e) => e.run_id === runId || e.correlation?.run_id === runId)
    .sort((a, b) => a.recorded_at.localeCompare(b.recorded_at))
    .map((e) => ({ recordedAt: e.recorded_at, eventType: e.event_type, runId: e.run_id, summary: summarizeAgentEvent(e) }));
}

/** Real cost (USD, APPROX) scoped to just THIS run's own `usage_recorded` events — finer
 * grained than the whole-subtree COST/USAGE panels (real per-run spend was computable but not
 * surfaced). `null` when this run has none (never a fabricated split of a subtree
 * total). */
function leafReportIds(allEvents: readonly RawEvent[], runId: string): string[] {
  return allEvents.filter((e) => e.event_type === 'leaf_report' && (e.run_id === runId || e.correlation?.run_id === runId))
    .map((e) => (e.payload as Record<string, unknown> | null)?.report_id)
    .filter((id): id is string => typeof id === 'string');
}

/** Run cost with an explicit measurement class: UNKNOWN (usage recorded but no cost
 * measured) is never folded into a measured 0. */
function buildRunCost(allEvents: readonly RawEvent[], runId: string): Pick<AgentTraceEntry, 'costUsd' | 'costClass'> {
  const scoped = allEvents.filter((e) => (e.run_id === runId || e.correlation?.run_id === runId) && isUsageEvent(e));
  if (scoped.length === 0) return { costUsd: null };
  const { byModel } = buildUsageSummary(scoped);
  if (byModel.length === 0) return { costUsd: null };
  const exact = byModel.filter((m) => (m.exactCostMeasurements ?? 0) > 0);
  const approx = byModel.flatMap((m) => m.approximateCosts ?? []);
  if (exact.length === 0 && approx.length === 0) return { costUsd: null, costClass: 'UNKNOWN' };
  const total = exact.reduce((n, m) => n + (m.exactCostUsd ?? 0), 0) + approx.reduce((n, c) => n + c.value, 0);
  return { costUsd: total, costClass: approx.length > 0 ? 'APPROXIMATE' : 'EXACT' };
}

/** Real, historical agent-run identity scoped to `taskIds` (visible at every level, not just the currently-dispatched task).
 *
 * Two DIFFERENT real sources, surfaced honestly rather than merged into one shape that
 * would pretend they were queried the same way:
 * - `role: 'leaf'` rows: the real `agent_executions` table (`listExecutions` — the repo
 *   only filters by a SINGLE taskId, not a set, so this is one query per task id).
 * - `role: 'orchestrator'` rows: today's executions projector (src/gateway/executions/
 *   projector.ts) hardcodes `CHILD_ROLE = 'leaf'` for `child_*` events and never projects
 *   an orchestrator admission into `agent_executions` at all — the ONLY record of an
 *   orchestrator run is its own `run_start`/`run_end` events, scanned directly from
 *   `allEvents` (already loaded) and matched to this node by the event's own `task_id`.
 *   `pane_lifecycle` `pane_assigned` events (same run_id) supply the real pane id.
 *
 * `tree`, when supplied, resolves each row's real task TITLE (not just its id) — omitted
 * by buildTaskCard's own call (the selected task already IS the title shown one level
 * up, no cross-task lookup needed there).
 *
 * Deliberately NOT included: any parent-run / "who launched whom" edge.
 * `agent_executions.parentExecutionId` is unconditionally written `null` by the current
 * projector (src/store/repositories/executions/upsert.ts), and `lineage_link` (the one
 * event that DOES carry a real parent_run_id/child_run_id edge) is only emitted on the
 * separate `launch_only` CLI path — the real task scheduler (`launchOne`) never writes
 * one. That is a genuine backend gap, not a UI omission; fabricating a spawn tree from
 * this data would violate this dashboard's evidence discipline, so this returns a flat,
 * role-tagged list and lets `trace` (built above) carry the "how did THIS run go"
 * evidence instead. */
export function buildLifecycleAgentTrace(allEvents: readonly RawEvent[], taskIds: ReadonlySet<string>, tree?: ExplorerTree): AgentTraceEntry[] {
  const taskTitle = (taskId: string | null): string | null => {
    if (taskId === null || tree === undefined) return null;
    return findNode(tree, 'task', taskId)?.name ?? null;
  };
  return allEvents.filter((e) => e.event_type === 'child_admitted' && taskIds.has(eventTaskId(e) ?? ''))
    .map((admit): AgentTraceEntry | null => {
      const p = admit.payload as Record<string, unknown>;
      const record = (p.record as Record<string, unknown> | undefined) ?? p;
      const runId = typeof admit.run_id === 'string' ? admit.run_id : typeof record.run_id === 'string' ? record.run_id : null;
      const taskId = eventTaskId(admit) ?? (typeof record.task_id === 'string' ? record.task_id : null);
      if (runId === null || taskId === null) return null;
      const related = allEvents.filter((e) => e.run_id === runId || e.correlation?.run_id === runId);
      const pane = related.find((e) => e.event_type === 'pane_lifecycle' && (e.payload as Record<string, unknown>)?.transition === 'pane_assigned');
      const terminal = related.find((e) => ['child_completed', 'child_failed', 'child_killed'].includes(e.event_type));
      const started = related.find((e) => e.event_type === 'child_started');
      const state = terminal === undefined ? started === undefined ? 'admitted' : 'started' : terminal.event_type.replace('child_', '');
      return { runId, taskId, taskTitle: taskTitle(taskId), role: 'leaf',
        agentId: typeof record.agent_id === 'string' ? record.agent_id : null,
        provider: typeof record.provider === 'string' ? record.provider : null,
        model: typeof record.model === 'string' ? record.model : null,
        thinking: typeof record.thinking === 'string' ? record.thinking : null, state,
        attempt: typeof record.attempt === 'number' ? record.attempt : null,
        paneId: typeof (pane?.payload as Record<string, unknown> | undefined)?.pane_id === 'string' ? (pane!.payload as Record<string, unknown>).pane_id as string : null,
        startedAt: started?.recorded_at ?? admit.recorded_at, endedAt: terminal?.recorded_at ?? null,
        outcome: typeof (terminal?.payload as Record<string, unknown> | undefined)?.outcome === 'string' ? (terminal!.payload as Record<string, unknown>).outcome as string : null,
        leafReportIds: leafReportIds(allEvents, runId), ...buildRunCost(allEvents, runId), trace: buildRunTrace(allEvents, runId) };
    }).filter((x): x is AgentTraceEntry => x !== null);
}

async function buildAgentTrace(
  kdb: Kysely<Database>, schema: string, allEvents: readonly RawEvent[], taskIds: ReadonlySet<string>, tree?: ExplorerTree,
): Promise<AgentTraceEntry[]> {
  const taskTitle = (taskId: string | null): string | null => {
    if (taskId === null || tree === undefined) return null;
    return findNode(tree, 'task', taskId)?.name ?? null;
  };
  const leafRows = (await Promise.all(
    [...taskIds].map((taskId) => listExecutions(kdb, schema, { taskId })),
  )).flat();
  const leaf: AgentTraceEntry[] = leafRows.map((r) => ({
    runId: r.runId, taskId: r.taskId, taskTitle: taskTitle(r.taskId), role: r.role, agentId: r.agentId,
    provider: null, model: r.modelId, thinking: null, state: r.state, attempt: r.attempt,
    paneId: r.paneId, startedAt: r.startedAt, endedAt: r.endedAt, outcome: r.outcome,
    leafReportIds: leafReportIds(allEvents, r.runId), ...buildRunCost(allEvents, r.runId),
    trace: buildRunTrace(allEvents, r.runId),
  }));
  const orchestratorStarts = allEvents.filter((e) => {
    if (e.event_type !== 'run_start') return false;
    const payload = e.payload as Record<string, unknown> | null;
    if (payload?.role !== 'orchestrator') return false;
    return typeof e.task_id === 'string' && taskIds.has(e.task_id);
  });
  const lifecycle = buildLifecycleAgentTrace(allEvents, taskIds, tree);
  const orchestrator: AgentTraceEntry[] = orchestratorStarts.map((e) => {
    const payload = e.payload as Record<string, unknown> | null;
    const runId = typeof e.run_id === 'string' ? e.run_id : String(payload?.run_id ?? '');
    const ended = allEvents.find((x) => x.event_type === 'run_end' && (x.run_id === runId || x.correlation?.run_id === runId));
    const paneAssigned = allEvents.find((x) => x.event_type === 'pane_lifecycle' &&
      (x.run_id === runId || x.correlation?.run_id === runId) &&
      (x.payload as Record<string, unknown> | null)?.transition === 'pane_assigned');
    const paneId = (paneAssigned?.payload as Record<string, unknown> | null)?.pane_id;
    const eTaskId = typeof e.task_id === 'string' ? e.task_id : null;
    return {
      runId, taskId: eTaskId, taskTitle: taskTitle(eTaskId), role: 'orchestrator',
      agentId: typeof e.agent_id === 'string' ? e.agent_id : null,
      provider: typeof payload?.provider === 'string' ? payload.provider : null,
      model: typeof payload?.model === 'string' ? payload.model : null,
      thinking: typeof payload?.thinking === 'string' ? payload.thinking : null,
      state: ended !== undefined ? 'ended' : 'running',
      attempt: null, paneId: typeof paneId === 'string' ? paneId : null,
      startedAt: e.recorded_at, endedAt: ended?.recorded_at ?? null, outcome: null,
      leafReportIds: leafReportIds(allEvents, runId), ...buildRunCost(allEvents, runId),
      trace: buildRunTrace(allEvents, runId),
    };
  });
  // Lifecycle events are the authoritative fallback for launch-only runs; merge them
  // with the execution projector without duplicating a run. This keeps Store evidence
  // visible even before the projector catches up.
  const merged = new Map<string, AgentTraceEntry>();
  for (const row of [...lifecycle, ...leaf, ...orchestrator]) merged.set(row.runId, row);
  for (const row of leaf) {
    const live = lifecycle.find((x) => x.runId === row.runId);
    if (live !== undefined) merged.set(row.runId, { ...row, taskId: live.taskId, taskTitle: live.taskTitle, provider: live.provider, thinking: live.thinking, paneId: live.paneId ?? row.paneId, startedAt: live.startedAt ?? row.startedAt, endedAt: live.endedAt ?? row.endedAt, leafReportIds: live.leafReportIds, trace: live.trace });
  }
  return [...merged.values()].sort((a, b) => (a.startedAt ?? '').localeCompare(b.startedAt ?? ''));
}

function eventTaskId(event: RawEvent): string | undefined {
  if (typeof event.task_id === 'string') return event.task_id;
  const corrTaskId = event.correlation?.task_id;
  if (typeof corrTaskId === 'string') return corrTaskId;
  const payloadTaskId = (event.payload as Record<string, unknown> | null)?.task_id;
  return typeof payloadTaskId === 'string' ? payloadTaskId : undefined;
}

function str(row: Record<string, unknown>, key: string): string {
  const v = row[key];
  return typeof v === 'string' ? v : 'UNKNOWN';
}
function nstr(row: Record<string, unknown>, key: string): string | null {
  const v = row[key];
  return typeof v === 'string' ? v : null;
}
function nnum(row: Record<string, unknown>, key: string): number | null {
  const v = row[key];
  return typeof v === 'number' ? v : null;
}

/** `task_state_events.recordedAt` is a `timestamptz` column; pg/Kysely returns it as a real
 * `Date` object (not a string), so `String(v)` would render its LOCALE toString() ("Fri Sep
 * 25 2026 ...") instead of an ISO instant — inconsistent with every other timestamp this
 * dashboard renders (event_stream's `recorded_at`, already a string). Always normalize to
 * ISO here, once, rather than at each of this file's two call sites. */
function toIso(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  return typeof v === 'string' ? v : String(v);
}

// Owner req 2026-09-26/27: preview what wiring real agent-run identity in would surface.
// Shared by buildTaskCard and buildOverviewDetail's entity branch — same "real wins, mock
// only fills an empty gap" discipline every other mock fallback in this file follows
// (never unconditionally overwrites real agents, unlike the old MOCK_LIVE_WORK bug this
// replaces).
const MOCK_AGENT_TRACE: AgentTraceEntry[] = [
  {
    runId: 'ORCH-MOCK-0001', taskId: null, taskTitle: null, role: 'orchestrator', agentId: 'openai-codex-1',
    provider: 'openai-codex', model: 'gpt-5.6-terra', thinking: 'medium', state: 'running', attempt: null, paneId: 'wB:p1',
    startedAt: '2026-09-27T11:13:00.000Z', endedAt: null, outcome: null, leafReportIds: [], costUsd: null,
    trace: [
      { recordedAt: '2026-09-27T11:13:00.000Z', eventType: 'run_start', runId: 'ORCH-MOCK-0001', summary: 'run started (role orchestrator, openai-codex/gpt-5.6-terra)' },
      { recordedAt: '2026-09-27T11:14:12.000Z', eventType: 'child_admitted', runId: 'ORCH-MOCK-0001', summary: 'child admitted' },
    ],
  },
  {
    runId: 'R-MOCK-0002', taskId: 'A3-T1', taskTitle: 'capability policy on launch path', role: 'leaf', agentId: 'zai-coding-cn-1',
    provider: null, model: 'glm-5.3-flash', thinking: null, state: 'started', attempt: 1, paneId: 'wB:p2',
    startedAt: '2026-09-27T11:14:20.000Z', endedAt: null, outcome: null, leafReportIds: [], costUsd: null,
    trace: [
      { recordedAt: '2026-09-27T11:14:20.000Z', eventType: 'child_admitted', runId: 'R-MOCK-0002', summary: 'child admitted' },
      { recordedAt: '2026-09-27T11:14:35.000Z', eventType: 'child_started', runId: 'R-MOCK-0002', summary: 'child started' },
    ],
  },
  {
    runId: 'R-MOCK-0003', taskId: 'A5-T1', taskTitle: 'task_id ambiguity', role: 'leaf', agentId: 'openai-codex-2',
    provider: null, model: 'gpt-5.6-luna', thinking: null, state: 'completed', attempt: 1, paneId: 'wB:p3',
    startedAt: '2026-09-27T10:50:00.000Z', endedAt: '2026-09-27T10:54:00.000Z', outcome: 'completed', leafReportIds: [], costUsd: 1.25,
    trace: [
      { recordedAt: '2026-09-27T10:50:00.000Z', eventType: 'child_admitted', runId: 'R-MOCK-0003', summary: 'child admitted' },
      { recordedAt: '2026-09-27T10:50:15.000Z', eventType: 'child_started', runId: 'R-MOCK-0003', summary: 'child started' },
      { recordedAt: '2026-09-27T10:54:00.000Z', eventType: 'child_completed', runId: 'R-MOCK-0003', summary: 'child completed (completed)' },
    ],
  },
];

export async function buildTaskCard(kdb: Kysely<Database>, taskId: string, allEvents: readonly RawEvent[] = [], now: Date = new Date()): Promise<TaskCardFields | null> {
  const schema = taskmgrSchema();
  const row = await showEntity(kdb, 'task', taskId);
  if (row === undefined) return null;
  const [history, deps] = await Promise.all([
    listTaskStateEventsForEntity(kdb, schema, 'task', taskId),
    listTaskDependencies(kdb, schema, taskId),
  ]);
  const status = str(row, 'status');
  const scopedEvents = allEvents.filter((e) => eventTaskId(e) === taskId);
  const usage = buildUsageSummary(scopedEvents);
  const costModels = usage.byModel.filter((m) => (m.exactCostMeasurements ?? 0) > 0 || (m.approximateCosts?.length ?? 0) > 0);
  const realCost = costModels.length === 0 ? null : costModels.reduce((n, m) => n + (m.exactCostUsd ?? 0) + (m.approximateCosts?.reduce((sum, cost) => sum + cost.value, 0) ?? 0), 0);
  // MOCK DETAILS (owner: UI-first preview, same flag the entity cards use): a task's own
  // cost is real usage-derived data, but usage_records is empty today — fall back to a
  // plausible fake number ONLY under the explicit mock flag, tagged so it is never
  // confused with real evidence.
  const MOCK_DETAILS = env.dashboard.mockDetails;
  const realAgents = await buildAgentTrace(kdb, schema, allEvents, new Set([taskId]));
  return {
    id: str(row, 'id'),
    title: str(row, 'title'),
    status,
    description: nstr(row, 'description'),
    priority: nnum(row, 'priority'),
    requiredProvider: nstr(row, 'requiredProvider'),
    requiredModel: nstr(row, 'requiredModel'),
    requiredThinking: nstr(row, 'requiredThinking'),
    checkCommand: nstr(row, 'checkCommand'),
    reversibility: nstr(row, 'reversibility'),
    estimatedCost: nstr(row, 'estimatedCost'),
    taskCardPath: nstr(row, 'taskCardPath'),
    // The task card IS the task's own instructions file — real markdown content on disk
    // at spawn time (launch.ts writes it, the leaf agent's first message is `@<path>`).
    // By the time a completed task is viewed here the file may have been cleaned up as a
    // run artifact, or the path may point somewhere no longer readable — either is a
    // named absence (`null`), never a crash over an optional read of a file we don't own
    // the lifecycle of.
    content: await (async () => {
      const p = nstr(row, 'taskCardPath');
      if (p === null) return null;
      try { return await readFile(p, 'utf8'); } catch { return null; }
    })(),
    storyId: nstr(row, 'storyIdentityId'),
    dependsOn: await Promise.all(deps.map(async (d) => {
      const target = await showEntity(kdb, 'task', String(d.dependsOnTaskId));
      return {
        dependsOnTaskId: String(d.dependsOnTaskId), kind: String(d.kind),
        // Named absence, never a fabricated name/status: a dependency can point at a
        // task_id that's been deleted/renamed since the edge was recorded.
        name: target === undefined ? '(unknown task)' : str(target, 'title'),
        status: target === undefined ? 'unknown' : str(target, 'status'),
      };
    })),
    statusHistory: history.map((h) => ({
      recordedAt: toIso(h.recordedAt), fromStatus: h.fromStatus === null ? null : String(h.fromStatus),
      toStatus: String(h.toStatus), actor: String(h.actor),
    })),
    costUsd: realCost ?? (MOCK_DETAILS ? 3.1415 : null),
    // Same per-provider/model breakdown shape the separate Usage tab already renders
    // (owner req: "prd, epic, task each must have usage block with providers & models &
    // tokens count & price in usd") — real usage.byModel is already scoped to just this
    // task's own events. Mock fallback reuses the task's REAL required_provider/model
    // (never a fabricated model name) and matches the mocked costUsd total above.
    byModel: usage.byModel.length > 0 ? usage.byModel : (MOCK_DETAILS ? [{
      provider: nstr(row, 'requiredProvider') ?? 'unknown', model: nstr(row, 'requiredModel') ?? 'unknown',
      tokens: 210_000, tokensClass: 'APPROXIMATE' as const, costUsd: 3.1415, costClass: 'APPROXIMATE' as const,
    }] : []),
    // Real agent_executions rows scoped to just this task id. Mock fallback only fills the gap when real is empty (real-first, same
    // discipline byModel above already follows) — never overwrites real evidence.
    agents: realAgents.length > 0 ? realAgents : (MOCK_DETAILS ? MOCK_AGENT_TRACE : []),
    meta: { created: nstr(row, 'createdAt'), updated: nstr(row, 'updatedAt') },
    mock: MOCK_DETAILS && realCost === null,
  };
}

function statusCounts(nodes: readonly TreeNode[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const n of nodes) counts[n.status] = (counts[n.status] ?? 0) + 1;
  return counts;
}

function collectTaskNodes(node: TreeNode): TreeNode[] {
  return node.kind === 'task' ? [node] : node.children.flatMap(collectTaskNodes);
}

const KIND_PLURAL: Readonly<Record<TreeNode['kind'], string>> = {
  project: 'Products', prd: 'PRDs', epic: 'Epics', story: 'Stories', task: 'Tasks',
};

/** Direct-children status counts, labeled by kind — `null` when the children ARE tasks (a
 * story's children), since `taskStatusCounts` already covers that exact population and
 * showing both would just repeat the same numbers under two headings. */
function childStatusCountsFor(node: TreeNode): LabeledStatusCounts | null {
  if (node.children.length === 0) return null;
  const kinds = [...new Set(node.children.map((c) => c.kind))];
  if (kinds.length === 1 && kinds[0] === 'task') return null;
  return { label: kinds.map((k) => KIND_PLURAL[k]).join('/'), counts: statusCounts(node.children) };
}

/** Every ancestor of the node (kind,id), keyed by kind (including the node itself, so
 * `ancestorChain(tree,'project',x).project` also works) — searches ALL of `tree`'s roots
 * (fetchTreeRows fetches every project, not just the selected one), so a node that lives
 * under a DIFFERENT project than the one currently being viewed still resolves. `undefined`
 * = not found anywhere in the currently-loaded tree (a genuinely external or stale
 * reference — a named gap, not a crash). */
function ancestorChain(tree: ExplorerTree, kind: TreeNode['kind'], id: string): Partial<Record<TreeNode['kind'], TreeNode>> | undefined {
  function walk(node: TreeNode, chain: readonly TreeNode[]): readonly TreeNode[] | undefined {
    const nextChain = [...chain, node];
    if (node.kind === kind && node.id === id) return nextChain;
    for (const c of node.children) {
      const found = walk(c, nextChain);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  for (const root of tree.roots) {
    const chain = walk(root, []);
    if (chain !== undefined) {
      const byKind: Partial<Record<TreeNode['kind'], TreeNode>> = {};
      for (const n of chain) byKind[n.kind] = n;
      return byKind;
    }
  }
  return undefined;
}

/** Lifts real task_dependencies edges to the owning entity at `level` ('epic' for a PRD
 * card's children, 'prd' for a project card's children) — same-parent edges are dropped
 * (already visible one level down, at the task card), edges whose task isn't found in the
 * tree are dropped (a named gap, never a fabricated node). A target owned by a DIFFERENT
 * project than `ownProjectId` carries `externalProject` (the other project's name) instead of a bare
 * id, so a cross-project wait is visible, not silently indistinguishable from a local edge.
 * The target's own real status travels with it (owner req 2026-09-27: readable, not just
 * arrows — lets the renderer color-code "is this actually blocking me right now"). */
export function liftDependencyEdges(
  tree: ExplorerTree,
  taskEdges: readonly { taskId: string; dependsOnTaskId: string; kind?: string }[],
  descendantTaskIdsForNode: ReadonlySet<string>,
  ownProjectId: string,
): Record<string, DependencyTarget[]> {
  // Keep the recorded task edge as the display edge. The old implementation first
  // collapsed both ends to an epic/PRD and consequently dropped edges whenever the
  // hierarchy did not contain that level (and never showed epic/story cards). Scope is
  // applied only to the outgoing task: a dependency crossing the selection remains
  // visible and is explicitly marked outside-scope.
  const out = new Map<string, Map<string, DependencyTarget>>();
  for (const edge of taskEdges) {
    if (!descendantTaskIdsForNode.has(edge.taskId)) continue;
    const fromChain = ancestorChain(tree, 'task', edge.taskId);
    const toChain = ancestorChain(tree, 'task', edge.dependsOnTaskId);
    const fromNode = fromChain?.task;
    const toNode = toChain?.task;
    if (fromNode === undefined) continue;
    const targetStatus = toNode?.status ?? 'unknown';
    const toProject = toChain?.project;
    const target: DependencyTarget = {
      id: edge.dependsOnTaskId,
      name: toNode?.name ?? '(unknown task)',
      status: targetStatus,
      fromStatus: fromNode.status,
      kind: edge.kind ?? 'ordinary',
      blocking: targetStatus !== 'completed',
      externalProject: toProject !== undefined && toProject.id !== ownProjectId ? toProject.name : null,
      outsideScope: !descendantTaskIdsForNode.has(edge.dependsOnTaskId),
    };
    const set = out.get(fromNode.id) ?? new Map<string, DependencyTarget>();
    set.set(`${target.id}:${target.kind}`, target);
    out.set(fromNode.id, set);
  }
  return Object.fromEntries([...out.entries()].map(([k, v]) => [k, [...v.values()]]));
}

/** Overview: a full task card for a task selection, a full entity card (title/status/
 * description + the PRD's intent blocks) for prd/epic/story, or per-level stats for a
 * project — `taskStatusCounts` is ALWAYS over the node's descendant TASKS (sum ==
 * `progress.total`, the same population `progress` counts), never the node's direct
 * children's own status (a project's status count is not "how many epics", it is "how many
 * of my tasks are in each state"). `childStatusCounts` is a SEPARATE, explicitly labeled
 * breakdown of the direct children themselves (e.g. "Epics: DRAFT=1 IN_PROGRESS=1"). */
async function levelStatsFor(allEvents: readonly RawEvent[], node: TreeNode): Promise<LevelStats> {
  const taskIds = new Set(descendantTaskIds(node));
  const scopedEvents = allEvents.filter((e) => {
    const tid = eventTaskId(e);
    return tid !== undefined && taskIds.has(tid);
  });
  return {
    taskStatusCounts: statusCounts(collectTaskNodes(node)),
    childStatusCounts: childStatusCountsFor(node),
    progress: node.progress,
    usage: buildUsageSummary(scopedEvents),
    latestEvents: buildEventRows(scopedEvents),
  };
}

/** PRDs carry no `description` column and `planning prd amend` refuses `--description` by
 * design (prd is absent from the amendable-description kinds), so the ABOUT panel's primary
 * text for a PRD is its intent fields — problem first, falling through to the other
 * accepted fields; when ALL of them are empty, the named absence names only the amend
 * flags the CLI actually accepts, never `--description` (backfill finding 2026-09-29: the
 * old hint pointed at a flag the CLI refuses). */
export function prdAboutDescription(row: Record<string, unknown>, id: string): string {
  const primary = [row.problem, row.solution, row.successCriteria, row.outOfScope]
    .find((v): v is string => typeof v === 'string' && v.trim().length > 0);
  if (primary !== undefined) return primary;
  return `(missing; amend with: planning prd amend --prd-id ${id} --problem "<text>" --solution "<text>" --success-criteria "<text>" --out-of-scope "<text>")`;
}

/** Open gates recorded in a task_state_events `detail` payload: `open_gates` (string array)
 * and/or `open_gate` (single string). Anything else yields an empty list — never guessed. */
export function openGatesFromDetail(detail: unknown): string[] {
  if (detail === null || typeof detail !== 'object' || Array.isArray(detail)) return [];
  const d = detail as Record<string, unknown>;
  const out: string[] = [];
  const push = (v: unknown): void => { if (typeof v === 'string' && v.trim().length > 0) out.push(v.trim()); };
  if (Array.isArray(d.open_gates)) d.open_gates.forEach(push); else push(d.open_gates);
  push(d.open_gate);
  return out;
}

/** Latest (by recordedAt, id) state event's open gates for an IN_PROGRESS epic/story; `[]`
 * for any other kind/status. Read-only via the existing state-event reader. */
async function openGatesFor(kdb: Kysely<Database>, kind: string, id: string, status: string): Promise<string[]> {
  if ((kind !== 'epic' && kind !== 'story') || status !== 'IN_PROGRESS') return [];
  const events = await listTaskStateEventsForEntity(kdb, taskmgrSchema(), kind, id);
  const latest = events[events.length - 1];
  return latest === undefined ? [] : openGatesFromDetail(latest.detail);
}

export async function buildOverviewDetail(
  kdb: Kysely<Database>, allEvents: readonly RawEvent[], node: TreeNode, tree: ExplorerTree, now: Date = new Date(),
): Promise<OverviewDetail> {
  if (node.kind === 'task') {
    const card = await buildTaskCard(kdb, node.id, allEvents, now);
    if (card === null) {
      return {
        kind: 'level',
        stats: { taskStatusCounts: {}, childStatusCounts: null, progress: node.progress, usage: buildUsageSummary([]), latestEvents: [] },
      };
    }
    return { kind: 'task', card };
  }
  const stats = await levelStatsFor(allEvents, node);
  // project/prd/epic/story:
  // the overview pane shows the ENTITY's own row, not bare level stats. Row via showEntity —
  // the same reader the task card uses, no second SQL path. Column note: prds/epics/projects
  // carry `name`, stories carry `title`; only prds have the four intent fields
  // (projects/epics/stories carry a plain nullable `description`).
  const row = await showEntity(kdb, node.kind, node.id);
  if (row === undefined) {
    // Named empty state, never a crash: the tree knows the node (built from the same
    // tables), so only a mid-poll deletion should land here — degrade to bare level stats.
    return { kind: 'level', stats };
  }
  // MOCK DETAILS (owner: UI-first preview, 2026-09-26): ZENER_MOCK_DETAILS=1 fills the
  // sections that lack backend data with plausible fake values. Every mock section is
  // labeled "(mock)" by the renderer — never indistinguishable from real evidence.
  const MOCK_DETAILS = env.dashboard.mockDetails;
  const MOCK_COST = 42.137;
  const MOCK_DEPS: Record<string, DependencyTarget[]> = {
    'A7': (['A1', 'A2', 'A3', 'A4', 'A5', 'A6'] as const).map((id) => ({ id, name: id, status: 'completed', externalProject: null })),
    'A5': [{ id: 'A1', name: 'A1', status: 'completed', externalProject: null }],
  };
  const MOCK_PRD_DEPS: Record<string, DependencyTarget[]> = {
    'pages-tui': [
      { id: 'mvp-packages', name: 'mvp-packages', status: 'DRAFT', externalProject: null },
      { id: 'roadmap-2027', name: 'roadmap-2027', status: 'DRAFT', externalProject: 'zener-mobile' },
    ],
  };
  // Owner req 2026-09-26: mock Usage per-provider/model breakdown — sums to MOCK_COST so
  // the COST section and the Usage/byModel rows agree with each other.
  const MOCK_BY_MODEL = [
    { provider: 'zai-coding-cn', model: 'glm-5.3-flash', tokens: 812345, tokensClass: 'APPROXIMATE' as const, costUsd: 12.4821, costClass: 'APPROXIMATE' as const },
    { provider: 'openai-codex', model: 'gpt-5.6-luna', tokens: 340210, tokensClass: 'APPROXIMATE' as const, costUsd: 10.9032, costClass: 'APPROXIMATE' as const },
    { provider: 'anthropic', model: 'claude-sonnet-5', tokens: 96420, tokensClass: 'EXACT' as const, costUsd: 6.7517, costClass: 'EXACT' as const },
    { provider: 'anthropic', model: 'claude-sonnet-4-6', tokens: 88012, tokensClass: 'EXACT' as const, costUsd: 7.0000, costClass: 'EXACT' as const },
    { provider: 'anthropic', model: 'claude-haiku-4-5', tokens: 41207, tokensClass: 'EXACT' as const, costUsd: 5.0000, costClass: 'EXACT' as const },
  ];
  // Real dependency lifting (owner req 2026-09-26 — this was previously always empty/mock,
  // a real gap): task_dependencies edges lifted to epic-level (prd card) or prd-level
  // (project card), including cross-project targets (task.id has no project scoping at
  // all — see liftDependencyEdges's header). Epic/story cards carry no NEW dependencies
  // section of their own beyond what task/prd cards already show.
  let dependencies: Record<string, DependencyTarget[]> = {};
  let dependenciesMock = false;
  {
    const ownProjectId = node.kind === 'project' ? node.id : ancestorChain(tree, node.kind, node.id)?.project?.id;
    if (ownProjectId !== undefined) {
      const allTaskDeps = await listAllTaskDependencies(kdb, taskmgrSchema());
      dependencies = liftDependencyEdges(tree, allTaskDeps, new Set(descendantTaskIds(node)), ownProjectId);
    }
    if (Object.keys(dependencies).length === 0 && MOCK_DETAILS) {
      dependencies = node.kind === 'project' ? MOCK_PRD_DEPS : MOCK_DEPS;
      dependenciesMock = true;
    }
  }
  // Real cost is a real derived number: `stats.usage.byModel` is ALREADY scoped to this
  // node's own descendant tasks (levelStatsFor above filters allEvents by
  // descendantTaskIds(node)) — summing its costUsd gives a genuine per-entity subtree
  // cost rollup, not a flat constant. Mock only fills the gap when real data is empty
  // (same "real wins, mock is a fallback" discipline the task card's own costUsd
  // already follows) — this was a real bug before: `mockStats` unconditionally
  // overwrote `stats.usage.byModel` with MOCK_BY_MODEL whenever MOCK_DETAILS was set,
  // even when real per-node usage data already existed.
  const costModels = stats.usage.byModel.filter((m) => (m.exactCostMeasurements ?? 0) > 0 || (m.approximateCosts?.length ?? 0) > 0);
  const realCost = costModels.length === 0 ? null : costModels.reduce((n, m) => n + (m.exactCostUsd ?? 0) + (m.approximateCosts?.reduce((sum, cost) => sum + cost.value, 0) ?? 0), 0);
  const mockStats = stats.usage.byModel.length === 0 && MOCK_DETAILS
    ? { ...stats, usage: { ...stats.usage, byModel: MOCK_BY_MODEL } }
    : stats;
  const realAgents = await buildAgentTrace(kdb, taskmgrSchema(), allEvents, new Set(descendantTaskIds(node)), tree);
  const rawContent = row.content;
  const contentBlocks: PrdField[] = rawContent && typeof rawContent === 'object' && !Array.isArray(rawContent)
    ? Object.entries(rawContent as Record<string, unknown>)
        .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].trim() !== '')
        .map(([label, value]) => ({ label, value, list: false }))
    : [];
  const openGates = await openGatesFor(kdb, node.kind, node.id, str(row, 'status'));
  const entity: EntityCardFields = {
    kind: node.kind,
    ...(openGates.length > 0 ? { openGates } : {}),
    id: str(row, 'id'),
    title: str(row, node.kind === 'story' ? 'title' : 'name'),
    status: str(row, 'status'),
    description: node.kind === 'prd' ? prdAboutDescription(row, node.id) : nstr(row, 'description'),
    children: node.children.map((c) => {
      const cTasks = collectTaskNodes(c);
      const active = cTasks.some((t) => t.status === 'dispatched');
      const cEvents = allEvents.filter((e) => {
        const tid = eventTaskId(e);
        return tid !== undefined && cTasks.some((t) => t.id === tid);
      });
      const u = buildUsageSummary(cEvents);
      return {
        kind: c.kind, id: c.id, name: c.name, status: c.status, done: c.progress.done, total: c.progress.total,
        ...(c.progress.rework !== undefined ? { rework: c.progress.rework } : {}),
        active,
        usage: { events: u.usageEvents, exact: u.qualifiers.EXACT, approximate: u.qualifiers.APPROXIMATE, unknown: u.qualifiers.UNKNOWN },
      };
    }),
    dependencies,
    dependenciesMock,
    costUsd: realCost ?? (MOCK_DETAILS ? MOCK_COST : null),
    // Real, historical agent-run identity across the whole subtree (owner req
    // 2026-09-27) — mock fallback only fills the gap when real is empty (real-first,
    // same discipline cost/byModel above already follow) — never overwrites real
    // evidence, unlike the old MOCK_LIVE_WORK bug this replaces.
    agents: realAgents.length > 0 ? realAgents : (MOCK_DETAILS ? MOCK_AGENT_TRACE : []),
    meta: { created: nstr(row, 'createdAt'), updated: nstr(row, 'updatedAt'), actor: nstr(row, 'actor') },
    mock: MOCK_DETAILS,
    blocks: contentBlocks.length > 0 ? contentBlocks : node.kind === 'prd'
      ? [
          { label: 'Problem', value: str(row, 'problem'), list: false },
          { label: 'Solution', value: str(row, 'solution'), list: false },
          { label: 'Success Criteria', value: str(row, 'successCriteria'), list: true },
          { label: 'Out of Scope', value: str(row, 'outOfScope'), list: true },
        ]
      : [],
  };
  return { kind: 'entity', entity, stats: mockStats };
}

/** Usage: the entity and its children — a summary scoped to descendant task ids, plus a
 * per-task breakdown (task name resolved from the tree, not a second query). */
export async function buildUsageDetail(
  allEvents: readonly RawEvent[], tree: ExplorerTree, node: TreeNode,
): Promise<UsageDetail> {
  const taskIds = descendantTaskIds(node);
  const idSet = new Set(taskIds);
  const scopedEvents = allEvents.filter((e) => {
    const tid = eventTaskId(e);
    return tid !== undefined && idSet.has(tid);
  });
  const perTask: UsagePerTaskRow[] = taskIds.map((taskId) => {
    const taskNode = findNode(tree, 'task', taskId);
    const count = scopedEvents.filter((e) => eventTaskId(e) === taskId && isUsageEvent(e)).length;
    return { taskId, taskName: taskNode?.name ?? 'UNKNOWN', usageEvents: count };
  });
  return { summary: buildUsageSummary(scopedEvents), perTask };
}

/** Agents (F3): every real agent-run row for `node`'s WHOLE subtree — the SAME
 * `buildAgentTrace` the task/entity Overview cards already call, just not truncated to
 * one node's own scope; a dedicated page (owner req 2026-09-27: full trace needs room a
 * half-column card panel doesn't have). */
export async function buildAgentsDetail(
  kdb: Kysely<Database>, allEvents: readonly RawEvent[], node: TreeNode, tree?: ExplorerTree,
): Promise<AgentsDetail> {
  const agents = await buildAgentTrace(kdb, taskmgrSchema(), allEvents, new Set(descendantTaskIds(node)), tree);
  return { kind: 'agents', agents };
}
