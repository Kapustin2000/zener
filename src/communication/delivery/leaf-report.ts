// src/communication/delivery/leaf-report.ts
// durable leaf→orchestrator completion report channel.
//
// WRITE BEFORE DELIVER (core requirement):
//   recordLeafReport() appends a `leaf_report` event to the Store (session
//   leaf-reports, via openSessionWriter) BEFORE any delivery attempt. Once it
//   returns, the record is durably committed to Postgres and survives any
//   subsequent channel failure, broker restart, or session-not-found error.
//
// Delivery status in Store bytes — named, not inferred:
//   'recorded'        — written; no delivery attempted or outcome unknown
//   'delivered'       — broker confirmed delivery (received/injected === true)
//   'delivery_failed' — delivery was attempted and the broker refused or threw
// A report that was recorded but not delivered is DISTINGUISHABLE in Store bytes
// from one that was delivered: the delivery_status field is explicit on every ack.
//
// Consumed means the orchestrator has durably read the report.
// consumeLeafReport() appends a `leaf_report_ack` event with consumed:true.
// pollUnreadLeafReports() never returns a consumed report — an unacked report is
// never silently dropped, and the same report is never re-read forever once consumed.
//
// Orchestrator poll command (one deterministic read, no broker needed):
//   harness agents leaf-report poll --run-id <run_id>
//
// Leaf send command (one-liner usable from any brief):
//   harness agents leaf-report --run-id <run_id> --task-id <task_id> --text <text>

import { randomUUID } from 'node:crypto';
import { reportHash } from './leaf-report-spool.ts';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openSessionWriter, type SessionWriter } from '#src/store/session-writer.ts';
import { redactText } from '#src/store/guard/redaction.ts';
import { MAX_DECISION_STRING_BYTES, MAX_DECISION_SUMMARY_BYTES } from '#src/store/guard/schema.ts';
import type { EventReader } from '#src/store/event-store/types.ts';
import { selectStoreReader } from '#src/gateway/reads/store-reader.ts';
import { rethrowStoreUnavailable } from '#src/gateway/reads/postgres-reader.ts';

const SHARD_SESSION = 'leaf-reports';
const QUEUED_DELIVERY = {
  capability: 'queued' as const,
  exactly_once: false as const,
  source_event_id: null,
};

export type LeafReportDeliveryStatus = 'recorded' | 'delivered' | 'delivery_failed';

export interface LeafReport {
  report_id: string;
  run_id: string;
  task_id: string;
  text: string;
  created_at: string;
  /** Named in Store bytes: 'recorded' | 'delivered' | 'delivery_failed'. Never inferred. */
  delivery_status: LeafReportDeliveryStatus;
  /** True once the orchestrator has durably acked via consumeLeafReport(). */
  consumed: boolean;
  /** event_id of the originating leaf_report event in the Store. */
  event_id: string;
  /** Stable identity for a replayed spool entry, if any. */
  report_hash?: string;
  /** Workspace binding: the absolute cwd the leaf filed the report from. Undefined on reports filed before T-leaf-report-orchestrator-wake (named absence — such reports are refused by the Observer's wake path). */
  workspace?: string;
  /** Commit hashes the report explicitly labeled as commits (sha=, commit, merge, @) that resolved in NO known repo (the report's own workspace + known repos). Recorded, never refused: a fabricated hash is visible, a valid cross-repo hash is not rejected. Empty/absent = none flagged. */
  unverified_commit_hashes?: string[];
}

export interface LeafReportDeps {
  /** Store reader (N7 G8). Default: the one ZENER_STORE_AUTHORITY selects. */
  reader?: EventReader;
  now?: () => Date;
  agentId?: string;
  hostId?: string;
  /** Extra repos (absolute paths) a labeled commit may resolve in. Default: the harness repo. */
  knownRepos?: string[];
}

const HARNESS_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
// Only tokens explicitly labeled as commits: sha=<hex>, commit(s) <hex>, merge <hex>, @<hex>.
// Unlabeled hex (report ids, UUID fragments, other ids) is never inspected.
const LABELED_COMMIT = /(?:\b(?:sha|commits?|merged?)\s*[:=]?\s*|@)([0-9a-f]{7,40})\b/gi;

export function extractLabeledCommitHashes(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(LABELED_COMMIT)) {
    const h = m[1]!.toLowerCase();
    if (/[0-9]/.test(h)) out.add(h);
  }
  return [...out];
}

function commitExistsIn(repo: string, sha: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile('git', ['-C', repo, 'cat-file', '-e', `${sha}^{commit}`], { timeout: 5000 }, (err) => resolve(err === null));
  });
}

async function findUnverifiedCommitHashes(text: string, repos: string[]): Promise<string[]> {
  const unverified: string[] = [];
  for (const sha of extractLabeledCommitHashes(text)) {
    let found = false;
    for (const repo of repos) { if (await commitExistsIn(repo, sha)) { found = true; break; } }
    if (!found) unverified.push(sha);
  }
  return unverified;
}

export class LeafReportError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${redactText(message)}`);
    this.name = 'LeafReportError';
    this.code = code;
  }
}

function bounded(value: string | undefined, name: string, max: number): string {
  if (value === undefined || value.length === 0)
    throw new LeafReportError(`missing_${name}`, `${name} is required`);
  if (Buffer.byteLength(value, 'utf8') > max)
    throw new LeafReportError(`oversize_${name}`, `${name} exceeds max ${max}`);
  if (/\r|\n/.test(value))
    throw new LeafReportError(`invalid_${name}`, `${name} must be one line`);
  return value;
}

export function validateLeafReportInput(input: { runId: string; taskId: string; text: string; workspace?: string }): void {
  bounded(input.runId, 'run_id', MAX_DECISION_STRING_BYTES);
  bounded(input.taskId, 'task_id', MAX_DECISION_STRING_BYTES);
  bounded(input.text, 'text', MAX_DECISION_SUMMARY_BYTES);
  if (input.workspace !== undefined) bounded(input.workspace, 'workspace', MAX_DECISION_STRING_BYTES);
}

async function openShard(deps: LeafReportDeps): Promise<SessionWriter> {
  return await openSessionWriter(SHARD_SESSION);
}

interface RawEvent {
  event_id: string;
  event_type: string;
  payload: Record<string, unknown>;
}

/**
 * Read all leaf_report and leaf_report_ack events from every session's committed
 * prefix. Broker-independent. N7 G8: reads through the store-authority-selected
 * EventReader instead of scanning sessions/<id>.jsonl. DISCLOSED DELTA vs the
 * former raw line scan (the same class as maintenance.ts and loop.ts): a blank or
 * unparseable complete line now ENDS that session's read instead of being skipped,
 * and a final line without its newline is uncommitted and no longer served. Healthy
 * shards read identically.
 */
async function readLeafReportEvents(deps: LeafReportDeps): Promise<RawEvent[]> {
  const reader = deps.reader ?? await selectStoreReader();
  const out: RawEvent[] = [];
  for (const sessionId of await reader.listSessions()) {
    let events: readonly unknown[];
    try { events = (await reader.readCommitted(sessionId)).events; } catch (error) { rethrowStoreUnavailable(error); continue; /* unreadable session: skip, never stall */ }
    for (const event of events) {
      const e = event as RawEvent;
      // Admission validation needs lifecycle events too; all other callers only
      // consume the two report kinds below.
      if (e.event_type === 'leaf_report' || e.event_type === 'leaf_report_ack' || e.event_type === 'child_admitted') out.push(e);
    }
  }
  return out;
}

// Spawn-v2 run ids are R<YYYYMMDD>T<sequence>Z<suffix>. A missing T is
// especially dangerous because it still looks plausible in terminal output;
// require an exact admitted child record before accepting that timestamp-shaped
// family. Legacy fixture ids (for example r1) remain usable by lower-level tests.
function needsAdmissionProof(runId: string): boolean {
  return /^R\d{8}T?\d{9}Z/i.test(runId);
}

async function assertAdmittedRun(deps: LeafReportDeps, runId: string): Promise<void> {
  if (!needsAdmissionProof(runId)) return;
  const events = await readLeafReportEvents(deps);
  // Real launch admissions carry the leaf run identity under payload.record.run_id.
  const admitted = events.some((event) => {
    if (event.event_type !== 'child_admitted') return false;
    const record = event.payload['record'] as { run_id?: unknown } | undefined;
    return event.payload['run_id'] === runId || record?.run_id === runId;
  });
  if (!admitted) throw new LeafReportError('unknown_run', `no admitted leaf run ${runId}`);
}

/**
 * Fold leaf_report + leaf_report_ack events into current report states.
 * Follows the same fold-from-shard model as operator-mailbox.ts.
 */
async function foldLeafReports(deps: LeafReportDeps, runId?: string): Promise<Map<string, LeafReport>> {
  const map = new Map<string, LeafReport>();
  for (const e of await readLeafReportEvents(deps)) {
    const p = e.payload;
    if (e.event_type === 'leaf_report') {
      if (runId !== undefined && p['run_id'] !== runId) continue;
      map.set(String(p['report_id']), {
        report_id: String(p['report_id']),
        run_id: String(p['run_id']),
        task_id: String(p['task_id']),
        text: String(p['text']),
        created_at: String(p['created_at']),
        delivery_status: 'recorded',
        consumed: false,
        event_id: e.event_id,
        ...(typeof p['report_hash'] === 'string' ? { report_hash: p['report_hash'] } : {}),
        ...(typeof p['workspace'] === 'string' && p['workspace'].length > 0 ? { workspace: String(p['workspace']) } : {}),
        ...(Array.isArray(p['unverified_commit_hashes']) && p['unverified_commit_hashes'].length > 0 ? { unverified_commit_hashes: p['unverified_commit_hashes'].map(String) } : {}),
      });
    } else if (e.event_type === 'leaf_report_ack') {
      const report = map.get(String(p['report_id']));
      if (!report) continue;
      if (runId !== undefined && report.run_id !== runId) continue;
      if (typeof p['delivery_status'] === 'string') {
        report.delivery_status = p['delivery_status'] as LeafReportDeliveryStatus;
      }
      if (p['consumed'] === true) {
        report.consumed = true;
      }
    }
  }
  return map;
}

/**
 * Record a leaf completion report durably to the Store BEFORE any delivery attempt.
 *
 * Enforces write-before-deliver: once this function returns, the event is
 * durably committed to the Store (Postgres, via openSessionWriter) under the
 * leaf-reports session. The record exists independent of any live broker,
 * session registration, or intercom channel state.
 *
 * This is the only correct first step for a leaf filing a completion report.
 * The CLI command `harness agents leaf-report` calls this before any delivery attempt.
 */
export async function recordLeafReport(
  deps: LeafReportDeps,
  input: { runId: string; taskId: string; text: string; workspace?: string; reportHash?: string; createdAt?: string },
): Promise<LeafReport> {
  validateLeafReportInput(input);
  const runId = bounded(input.runId, 'run_id', MAX_DECISION_STRING_BYTES);
  await assertAdmittedRun(deps, runId);
  const taskId = bounded(input.taskId, 'task_id', MAX_DECISION_STRING_BYTES);
  const text = bounded(input.text, 'text', MAX_DECISION_SUMMARY_BYTES);
  // Workspace binding (T-leaf-report-orchestrator-wake): recorded in Store
  // bytes so the Observer's wake path can refuse reports from other
  // workspaces by name. Bounded, never inferred.
  const workspace = input.workspace === undefined ? undefined : bounded(input.workspace, 'workspace', MAX_DECISION_STRING_BYTES);
  // Labeled-commit check: resolve against the report's own workspace AND known repos.
  // Unresolvable hashes are RECORDED as unverified, never refused.
  const unverified = await findUnverifiedCommitHashes(
    text,
    [...(workspace !== undefined ? [workspace] : []), ...(deps.knownRepos ?? []), HARNESS_REPO_ROOT],
  );
  if (input.reportHash !== undefined && input.reportHash !== reportHash({ run_id: runId, task_id: taskId, text, workspace: workspace ?? '' }))
    throw new LeafReportError('SPOOL_INTEGRITY_MISMATCH', 'report hash does not match content');
  const created = input.createdAt ?? (deps.now ?? (() => new Date()))().toISOString();
  if (Number.isNaN(Date.parse(created))) throw new LeafReportError('invalid_created_at', 'invalid created_at');
  const report_id = input.reportHash ?? randomUUID();
  const shard = await openShard(deps);
  try {
    // Read under the shard's exclusive writer lease. A retry after an ambiguous
    // commit (or two replay processes) observes the existing committed hash.
    if (input.reportHash !== undefined) {
      const existing = (await foldLeafReports(deps, runId)).get(report_id);
      if (existing) {
        if (existing.report_hash !== input.reportHash || existing.task_id !== taskId || existing.text !== text || existing.workspace !== workspace)
          throw new LeafReportError('SPOOL_IDENTITY_MISMATCH', 'committed report does not match spool');
        return existing;
      }
    }
    const e = await shard.append({
      event_type: 'leaf_report',
      agent_id: deps.agentId ?? 'leaf',
      host_id: deps.hostId ?? 'localhost',
      run_id: runId,
      task_id: taskId,
      payload: {
        report_id,
        run_id: runId,
        task_id: taskId,
        text,
        created_at: created,
        delivery_status: 'recorded',
        ...(input.reportHash !== undefined ? { report_hash: input.reportHash } : {}),
        ...(workspace !== undefined ? { workspace } : {}),
        ...(unverified.length > 0 ? { unverified_commit_hashes: unverified } : {}),
      },
      delivery: QUEUED_DELIVERY,
    });
    return {
      report_id,
      run_id: runId,
      task_id: taskId,
      text,
      created_at: created,
      delivery_status: 'recorded',
      consumed: false,
      event_id: e.event_id,
      ...(input.reportHash !== undefined ? { report_hash: input.reportHash } : {}),
      ...(workspace !== undefined ? { workspace } : {}),
      ...(unverified.length > 0 ? { unverified_commit_hashes: unverified } : {}),
    };
  } finally {
    await shard.close();
  }
}

/**
 * Update the delivery status of a leaf report in Store bytes after a delivery attempt.
 *
 * A report with delivery_status='recorded' is distinguishable from one with
 * delivery_status='delivered' or 'delivery_failed' — the distinction is in named
 * Store bytes, not inferred from absence. Called after recordLeafReport() + delivery.
 * If the ack write itself fails, the base record at 'recorded' is still durable.
 */
export async function ackLeafReportDelivery(
  deps: LeafReportDeps,
  input: { reportId: string; runId: string; deliveryStatus: 'delivered' | 'delivery_failed' },
): Promise<void> {
  const reportId = bounded(input.reportId, 'report_id', MAX_DECISION_STRING_BYTES);
  const runId = bounded(input.runId, 'run_id', MAX_DECISION_STRING_BYTES);
  const shard = await openShard(deps);
  try {
    await shard.append({
      event_type: 'leaf_report_ack',
      agent_id: deps.agentId ?? 'leaf',
      host_id: deps.hostId ?? 'localhost',
      run_id: runId,
      payload: {
        report_id: reportId,
        run_id: runId,
        delivery_status: input.deliveryStatus,
        consumed: false,
      },
      delivery: QUEUED_DELIVERY,
    });
  } finally {
    await shard.close();
  }
}

/**
 * Mark a leaf report as consumed by the orchestrator.
 *
 * "Consumed" is the durable terminal read transition. Once consumed:
 * - pollUnreadLeafReports() never returns this report again.
 * - The report is still visible in listLeafReports() (consumed:true).
 * - Idempotent: calling again on an already-consumed report is a no-op (no error).
 *
 * An ack-like `leaf_report_ack` event with consumed:true is appended to the Store.
 */
export async function consumeLeafReport(
  deps: LeafReportDeps,
  input: { reportId: string; runId: string },
): Promise<void> {
  const reportId = bounded(input.reportId, 'report_id', MAX_DECISION_STRING_BYTES);
  const runId = bounded(input.runId, 'run_id', MAX_DECISION_STRING_BYTES);
  const current = (await foldLeafReports(deps, runId)).get(reportId);
  if (!current) throw new LeafReportError('unknown_report', `unknown report ${reportId}`);
  if (current.consumed) return; // idempotent — already consumed, no-op
  const shard = await openShard(deps);
  try {
    await shard.append({
      event_type: 'leaf_report_ack',
      agent_id: deps.agentId ?? 'orchestrator',
      host_id: deps.hostId ?? 'localhost',
      run_id: runId,
      payload: {
        report_id: reportId,
        run_id: runId,
        consumed: true,
      },
      delivery: QUEUED_DELIVERY,
    });
  } finally {
    await shard.close();
  }
}

/**
 * Poll for leaf reports not yet consumed by the orchestrator.
 *
 * Returns all reports for the run where consumed === false, sorted by created_at.
 * Broker-independent: reads only JSONL files. Deterministic: same result on every
 * call until a consume is recorded.
 *
 * This is the orchestrator's one-command poll. Use `harness agents leaf-report poll`.
 */
export async function pollUnreadLeafReports(deps: LeafReportDeps, runId: string): Promise<LeafReport[]> {
  return [...(await foldLeafReports(deps, runId)).values()]
    .filter((r) => !r.consumed)
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}

/**
 * List all leaf reports for a run, including consumed ones.
 */
export async function listLeafReports(deps: LeafReportDeps, runId: string): Promise<LeafReport[]> {
  return [...(await foldLeafReports(deps, runId)).values()]
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}
