import { access } from 'node:fs/promises';
import path from 'node:path';
import type { TaskRequest } from '../../../src/gateway/contract.ts';
import type { TaskNode } from '../../../src/orchestration/schedule/types.ts';
import type { Db } from '../../../src/store/index.ts';
import { listTaskGraph } from '../../../src/store/repositories/taskmgr/task-graph.ts';

/**
 * Adapt the taskmgr repository's frozen scheduler nodes to the current wave
 * request DTO. The DTO cannot represent status, contract edges, cost, or a
 * parallel group, so this adapter only launches ready tasks, treats completed
 * ordinary prerequisites as already satisfied, and refuses unsupported live
 * contract prerequisites. The task card recorded in taskmgr becomes the leaf's
 * first message; relative paths resolve against `cwd`, and a ready task without
 * a card is refused, because its leaf would have nothing to work from.
 * A node's declared `check_command` (task.check_command, TASK
 * graph-json-removal) DOES carry through as `verifyCommand` — this is the
 * field that lets a taskmgr-sourced wave task still reach a verified
 * completion, the way the deleted `--graph` JSON path's nodes could.
 */
export function taskGraphNodesToWaveRequests(nodes: readonly TaskNode[], cwd: string): TaskRequest[] {
  if (nodes.length === 0) throw new Error('TASK_GRAPH_EMPTY');
  const byId = new Map(nodes.map((node) => [node.task_id, node]));
  // Decision: a `failed` node (including a
  // legacy `abandoned` row, which task-graph.ts's nodeStatus now maps to `failed` for
  // scheduling) must NOT refuse the whole product's wave request (the W4 wave proof bug) —
  // it simply never becomes a TaskRequest itself (`ready` below only selects launchable
  // nodes), and any ready dependent still lists it in `dependsOn` since it is never `done`,
  // so that dependent stays blocked (DEP_WAIT) at plan time instead of launching. Only a
  // status this adapter has no launch/done/failed story for still refuses eagerly.
  // `blocked` nodes are likewise skipped (never launched), not a reason to refuse the product.
  const unsupported = nodes.find((node) => node.status !== 'ready' && node.status !== 'done' && node.status !== 'failed' && node.status !== 'blocked');
  if (unsupported !== undefined) {
    throw new Error(`TASK_GRAPH_STATUS_NOT_LAUNCHABLE:${unsupported.task_id}:${unsupported.status}`);
  }
  const ready = nodes.filter((node) => node.status === 'ready');
  if (ready.length === 0) throw new Error('TASK_GRAPH_NO_READY_TASKS');

  return ready.map((node) => {
    const ordinary = node.dependencies ?? [];
    const contracts = node.contract_dependencies ?? [];
    const unknown = [...ordinary, ...contracts].find((id) => !byId.has(id));
    if (unknown !== undefined) throw new Error(`TASK_GRAPH_DEPENDENCY_OUTSIDE_SELECTION:${node.task_id}:${unknown}`);
    const liveContract = contracts.find((id) => byId.get(id)?.status !== 'done');
    if (liveContract !== undefined) {
      throw new Error(`TASK_GRAPH_CONTRACT_DEPENDENCY_UNSUPPORTED:${node.task_id}:${liveContract}`);
    }
    if (node.task_card_path === undefined || node.task_card_path === '') throw new Error(`TASK_GRAPH_MISSING_TASK_CARD:${node.task_id}`);
    return {
      taskId: node.task_id,
      taskCardPath: path.resolve(cwd, node.task_card_path),
      provider: node.required_provider,
      model: node.required_model,
      thinking: node.required_thinking,
      dependsOn: ordinary.filter((id) => byId.get(id)?.status !== 'done'),
      ownedPaths: [...node.owned_paths],
      ...(node.check_command === undefined ? {} : { verifyCommand: [...node.check_command] }),
      featureId: node.task_id,
      // TaskNode intentionally coalesces experimental and hard_to_reverse
      // into irreversible. Preserve the conservative meaning in TaskRequest.
      reversibility: node.reversibility === 'irreversible' ? 'hard_to_reverse' : 'reversible',
    };
  });
}

/** Read the explicitly selected product graph through the taskmgr repository. */
export async function readTaskmgrWaveRequests(db: Pick<Db, 'kyselyDb'>, schema: string, productId: string, cwd: string): Promise<TaskRequest[]> {
  const nodes = await listTaskGraph(db.kyselyDb, schema, productId);
  const requests = taskGraphNodesToWaveRequests(nodes, cwd);
  for (const request of requests) {
    await access(request.taskCardPath).catch(() => {
      throw new Error(`TASK_GRAPH_TASK_CARD_UNREADABLE:${request.taskId}:${request.taskCardPath}`);
    });
  }
  return requests;
}
