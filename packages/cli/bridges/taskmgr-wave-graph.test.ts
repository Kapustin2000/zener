import { expect, test } from '@jest/globals';
import type { TaskNode } from '../../../src/orchestration/schedule/types.ts';
import { taskGraphNodesToWaveRequests } from './taskmgr-wave-graph.ts';

const node = (extra: Partial<TaskNode> = {}): TaskNode => ({
  task_id: 'EX-1', feature_id: 'EX-1', dependencies: [], owned_paths: [],
  required_provider: 'zai-coding-cn', required_model: 'm', required_thinking: 'low',
  reversibility: 'reversible', status: 'ready', ...extra,
});

test('a wave hands each leaf its own task card', () => {
  const requests = taskGraphNodesToWaveRequests([
    node({ task_card_path: 'cards/one.md' }),
    node({ task_id: 'EX-2', task_card_path: '/abs/two.md' }),
  ], '/repo');
  expect(requests.map((r) => r.taskCardPath)).toEqual(['/repo/cards/one.md', '/abs/two.md']);
});

test('a ready task without a card is refused by name', () => {
  expect(() => taskGraphNodesToWaveRequests([node()], '/repo')).toThrow('TASK_GRAPH_MISSING_TASK_CARD:EX-1');
});
