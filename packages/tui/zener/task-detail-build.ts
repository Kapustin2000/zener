// Pure builder for the on-demand task detail (`observe task --task-id X --json`): the task card as Markdown,
// the status history (task_state_events, by task id only) and the dependency graph around the task.
// No I/O and no event_stream: the CLI reads task_state_events / task_dependencies / tasks and hands rows in.
type Row = Record<string, unknown>;
export interface TaskDetail {
  schema: 'zener-task/1'; generatedAt: string;
  task: { id: string; title: string; status: string; priority: string | null; productId: string | null; provider: string | null; model: string | null; thinking: string | null; reversibility: string | null; estimatedCost: string | null; updatedAt: string | null; markdown: string };
  history: Array<{ at: string; from: string | null; to: string; actor: string | null; note: string | null }>;
  /** Runs of THIS task from agent_executions (state table), newest first. */
  runs: Array<{ id: string; state: string; modelId: string; role: string; outcome: string | null; startedAt: string; endedAt: string | null }>;
  graph: { nodes: Array<{ id: string; title: string; status: string; depth: number; self: boolean }>; edges: Array<{ from: string; to: string; kind: string }> };
}
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);
const iso = (v: unknown): string | null => (v instanceof Date ? v.toISOString() : typeof v === 'string' ? v : null);

export function taskMarkdown(t: Row): string {
  const id = str(t.id) ?? '?'; const out: string[] = [`# ${str(t.title) ?? id}`, '', `\`${id}\` · **${str(t.status) ?? 'UNKNOWN'}**${str(t.priority) ? ` · priority ${str(t.priority)}` : ''}`];
  const desc = str(t.description); if (desc !== null) out.push('', '## Description', '', desc);
  const content = typeof t.content === 'object' && t.content !== null ? (t.content as Record<string, unknown>) : {};
  for (const [key, head] of [['what', 'What'], ['why', 'Why'], ['done', 'Done when']] as const) { const v = str(content[key]); if (v !== null) out.push('', `## ${head}`, '', v); }
  const paths = Array.isArray(t.ownedPaths) ? (t.ownedPaths as unknown[]).filter((p): p is string => typeof p === 'string') : [];
  if (paths.length > 0) out.push('', '## Owned paths', '', ...paths.map((p) => `- \`${p}\``));
  const check = str(t.checkCommand); if (check !== null) out.push('', '## Check', '', '```sh', check, '```');
  const card = str(t.taskCardPath); if (card !== null) out.push('', `_task card: \`${card}\`_`);
  return out.join('\n');
}

/** Task ids within `depthLimit` dependency hops of `id`, both directions, at most 40. Shared by the CLI (which tasks to fetch) and the graph. */
export function neighborhood(id: string, edges: Array<{ taskId: string; dependsOnTaskId: string }>, depthLimit = 2): Map<string, number> {
  const depth = new Map<string, number>([[id, 0]]); const queue = [id];
  while (queue.length > 0) {
    const cur = queue.shift()!; const d = depth.get(cur)!; if (d >= depthLimit) continue;
    for (const e of edges) {
      const next = e.taskId === cur ? e.dependsOnTaskId : e.dependsOnTaskId === cur ? e.taskId : null;
      if (next !== null && !depth.has(next) && depth.size < 40) { depth.set(next, d + 1); queue.push(next); }
    }
  }
  return depth;
}

export function buildTaskDetail(input: {
  task: Row; events: Row[]; runs?: Array<{ runId: string; state: string; modelId: string; role: string; outcome: string | null; startedAt: string; endedAt: string | null }>; edges: Array<{ taskId: string; dependsOnTaskId: string; kind: string }>; nodeTasks: Map<string, Row>; now: Date; depthLimit?: number;
}): TaskDetail {
  const id = str(input.task.id) ?? '';
  const detailNote = (d: unknown): string | null => { if (typeof d !== 'object' || d === null) return null; const o = d as Record<string, unknown>; return str(o.reason) ?? str(o.note) ?? str(o.message) ?? null; };
  const history = input.events.map((e) => ({ at: iso(e.recordedAt) ?? '', from: str(e.fromStatus), to: str(e.toStatus) ?? '?', actor: str(e.actor), note: detailNote(e.detail) }));
  const depth = neighborhood(id, input.edges, input.depthLimit ?? 2);
  const nodes = [...depth.entries()].map(([nid, dep]) => { const t = nid === id ? input.task : input.nodeTasks.get(nid); return { id: nid, title: str(t?.title) ?? nid, status: str(t?.status) ?? 'UNKNOWN', depth: dep, self: nid === id }; });
  const edges = input.edges.filter((e) => depth.has(e.taskId) && depth.has(e.dependsOnTaskId)).map((e) => ({ from: e.dependsOnTaskId, to: e.taskId, kind: e.kind }));
  return {
    schema: 'zener-task/1', generatedAt: input.now.toISOString(),
    task: { id, title: str(input.task.title) ?? id, status: str(input.task.status) ?? 'UNKNOWN', priority: str(input.task.priority), productId: str(input.task.productId), provider: str(input.task.requiredProvider), model: str(input.task.requiredModel), thinking: str(input.task.requiredThinking), reversibility: str(input.task.reversibility), estimatedCost: str(input.task.estimatedCost), updatedAt: iso(input.task.updatedAt), markdown: taskMarkdown(input.task) },
    history, runs: [...(input.runs ?? [])].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).map((r) => ({ id: r.runId, state: r.state, modelId: r.modelId, role: r.role, outcome: r.outcome, startedAt: r.startedAt, endedAt: r.endedAt })), graph: { nodes, edges },
  };
}
