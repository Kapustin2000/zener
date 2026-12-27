// src/communication/delivery/leaf-report.test.ts
// unit tests for the durable leaf report module.
//
// RED before GREEN (broker-down proof):
//   - Before the new mechanism: leaf has no durable record; intercom send loses the report.
//   - After: recordLeafReport() writes to Store BEFORE delivery; pollUnreadLeafReports()
//     returns the report regardless of delivery outcome.

import { test, expect, afterEach } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  recordLeafReport,
  ackLeafReportDelivery,
  consumeLeafReport,
  pollUnreadLeafReports,
  listLeafReports,
  LeafReportError,
} from './leaf-report.ts';
import { expectMsg, isError } from '#tests/support/jest-assert.ts';
import { installMemoryPostgresStore, type MemoryPostgresStore } from '#tests/support/memory-postgres-store.ts';

let mem: MemoryPostgresStore | undefined;

function setup(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-report-'));
  mem = installMemoryPostgresStore(root);
  return root;
}

afterEach(() => { mem?.close(); mem = undefined; });

/** Committed Store content as serialized events (the Postgres-backed equivalent of "Store bytes"). */
function storeBytes(): string {
  return mem!.events().map((e) => JSON.stringify(e)).join('\n');
}

test('recordLeafReport returns a report with delivery_status=recorded', async () => {
  const root = setup();
  const report = await recordLeafReport(
    { now: () => new Date('2026-09-21T18:00:00.000Z') },
    { runId: 'r1', taskId: 't1', text: 'task complete' },
  );
  expect(report.delivery_status).toBe('recorded');
  expect(report.consumed).toBe(false);
  expect(report.run_id).toBe('r1');
  expect(report.task_id).toBe('t1');
  expect(report.text).toBe('task complete');
  expect(report.created_at).toBe('2026-09-21T18:00:00.000Z');
  expect(report.report_id.length > 0).toBeTruthy();
  expect(report.event_id.length > 0).toBeTruthy();
});

test('BROKER DOWN — GREEN: recordLeafReport + failing delivery still produces readable record', async () => {
  const root = setup();
  // Write first — record is now durable regardless of what follows.
  const report = await recordLeafReport({}, { runId: 'r1', taskId: 't1', text: 'broker was down' });

  // Simulate broker failure: delivery throws "Session not found".
  let deliveryError: string | undefined;
  try {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const _fakeSend = (): never => { throw new Error('✗ Message to "01a0c4bc-…" was not delivered: Session not found'); };
    _fakeSend();
  } catch (e) {
    deliveryError = isError(e) ? e.message : String(e);
    // Record the failure — still in Store bytes, named
    await ackLeafReportDelivery(
      {},
      { reportId: report.report_id, runId: 'r1', deliveryStatus: 'delivery_failed' },
    );
  }

  expectMsg(deliveryError !== undefined, 'delivery did fail').toBeTruthy();
  // GREEN: report is still readable by the orchestrator's poll.
  const unread = await pollUnreadLeafReports({}, 'r1');
  expectMsg(unread.length, 'GREEN: Store record survives broker failure').toBe(1);
  expect(unread[0]!.report_id).toBe(report.report_id);
  expect(unread[0]!.delivery_status).toBe('delivery_failed');
  expect(unread[0]!.consumed).toBe(false);
});

test('consumeLeafReport removes report from poll result', async () => {
  const root = setup();
  const report = await recordLeafReport({}, { runId: 'r1', taskId: 't1', text: 'test' });
  await consumeLeafReport({}, { reportId: report.report_id, runId: 'r1' });
  const unread = await pollUnreadLeafReports({}, 'r1');
  expect(unread.length).toBe(0);
  // Still visible in list (consumed:true), not silently dropped
  const all = await listLeafReports({}, 'r1');
  expect(all.length).toBe(1);
  expect(all[0]!.consumed).toBe(true);
});

test('poll filters by run_id — different runs are isolated', async () => {
  const root = setup();
  await recordLeafReport({}, { runId: 'run-A', taskId: 't1', text: 'for A' });
  await recordLeafReport({}, { runId: 'run-B', taskId: 't2', text: 'for B' });
  const unreadA = await pollUnreadLeafReports({}, 'run-A');
  const unreadB = await pollUnreadLeafReports({}, 'run-B');
  expect(unreadA.length).toBe(1);
  expect(unreadA[0]!.run_id).toBe('run-A');
  expect(unreadB.length).toBe(1);
  expect(unreadB[0]!.run_id).toBe('run-B');
});

test('spawn-v2 timestamp-shaped run ids with no admission record are refused by name', async () => {
  setup();
  let error: unknown;
  try {
    await recordLeafReport({}, { runId: 'R20261107T101618978Zui2hvy', taskId: 't1', text: 'done' });
  } catch (e) { error = e; }
  expect(error instanceof LeafReportError && (error as LeafReportError).code === 'unknown_run').toBe(true);
  expect(mem!.events()).toHaveLength(0);
});

test('validation: empty run_id, task_id, text are refused by name', async () => {
  const root = setup();
  let t1: unknown; try { await recordLeafReport({}, { runId: '', taskId: 't1', text: 'x' }); } catch (e) { t1 = e; }
  expect(t1 instanceof LeafReportError && (t1 as LeafReportError).code === 'missing_run_id').toBe(true);
  let t2: unknown; try { await recordLeafReport({}, { runId: 'r1', taskId: '', text: 'x' }); } catch (e) { t2 = e; }
  expect(t2 instanceof LeafReportError && (t2 as LeafReportError).code === 'missing_task_id').toBe(true);
  let t3: unknown; try { await recordLeafReport({}, { runId: 'r1', taskId: 't1', text: '' }); } catch (e) { t3 = e; }
  expect(t3 instanceof LeafReportError && (t3 as LeafReportError).code === 'missing_text').toBe(true);
});

// ── labeled commit-hash check (finding 14): record unverified, never refuse ──
import { execFileSync } from 'node:child_process';

function otherRepoWithCommit(): { dir: string; sha: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'other-repo-'));
  const git = (...a: string[]) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
  return { dir, sha: git('rev-parse', 'HEAD') };
}
