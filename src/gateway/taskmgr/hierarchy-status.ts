// The ONE canonical status vocabulary + transition edge table per hierarchy kind (CLI-CONTRACT
// Amendment 6). Migration 20260929170000_hierarchy_status_vocabulary widens the DB CHECK
// constraints to exactly HIERARCHY_STATUSES; hierarchy-status.test.ts pins the two together, so
// an edge can never again emit a state the Store rejects (the projector would quarantine it).
import type { HierarchyKind } from './types.ts';
export type { HierarchyKind } from './types.ts';

const CLOSE = ['DONE', 'VOID', 'ABANDONED'] as const;

export const HIERARCHY_STATUSES: Record<HierarchyKind, readonly string[]> = {
  project: ['ACTIVE', 'DONE', 'VOID', 'ABANDONED', 'ARCHIVED'],
  prd: ['DRAFT', 'PARKED', 'READY', 'ACTIVE', 'DONE', 'VOID', 'ABANDONED', 'ARCHIVED'],
  epic: ['DRAFT', 'READY', 'IN_PROGRESS', 'DONE', 'VOID', 'ABANDONED', 'ARCHIVED'],
  story: ['DRAFT', 'READY', 'IN_PROGRESS', 'DONE', 'VOID', 'ABANDONED', 'ARCHIVED'],
};

const WORK_ITEM_EDGES: Record<string, readonly string[]> = {
  DRAFT: ['READY', 'IN_PROGRESS', ...CLOSE],
  READY: ['IN_PROGRESS', ...CLOSE],
  IN_PROGRESS: [...CLOSE],
};

/** Terminal states have no outgoing edge; ARCHIVED is reachable only by a future explicit verb. */
export const HIERARCHY_EDGES: Record<HierarchyKind, Record<string, readonly string[]>> = {
  project: { ACTIVE: [...CLOSE] },
  prd: {
    DRAFT: ['PARKED', 'READY', 'ACTIVE', ...CLOSE],
    PARKED: ['DRAFT', 'READY', 'ACTIVE', ...CLOSE],
    READY: ['ACTIVE', ...CLOSE],
    ACTIVE: [...CLOSE],
  },
  epic: WORK_ITEM_EDGES,
  story: WORK_ITEM_EDGES,
};
