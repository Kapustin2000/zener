// src/gateway/maintenance/completion-evidence.ts — resolve the
// `complete --evidence leaf-report:<report_id>` reference against the Store.
//
// Why a leaf-report is start evidence (design decision):
// `started` means "the child was observed speaking". The only observers that
// record it are in-process — the scheduler loop inside a blocking `spawn`
// (protocol-routing.ts, on the child's ADMISSION line) and the launch-only
// liveness window (local-harness.ts). When the process holding that observer
// dies (a caller's tool timeout killed a blocking `spawn` in the live Codex run
// ORCH-20260924T130626683Z), the task stays `admitted` forever even though the
// child kept working. A durable `leaf_report` in the Store, filed for exactly
// this task_id + run_id AFTER this attempt's admission, IS the child speaking:
// it can only be written by something holding the run identity the launch
// preamble handed to the child. It is therefore recorded as an INFERRED start
// (same precedent as lifecycle-consumer's `inferred_from: 'failure'`), never as
// an observed ADMISSION, and the completion stays an unverified CLAIM.
//
// The reference is checked, never trusted: an unknown id, a report for another
// task or run, or a report filed before this attempt's admission is refused by
// name and nothing is written.

import type { TaskRecord } from '#src/orchestration/core/types.ts';
import { listLeafReports } from '#src/communication/delivery/leaf-report.ts';
import type { CompletionEvidenceResolution } from './types.ts';

export const LEAF_REPORT_EVIDENCE_PREFIX = 'leaf-report:';

/**
 * S1106 explicit `--accept-leaf-report`: resolve the LATEST leaf-report filed for this
 * run and task after this attempt's admission, then run it through the same checks as a
 * named `leaf-report:<id>`. Nothing is inferred from a report that merely exists: the
 * caller opts in by flag, and the resulting start is recorded as inferred_from leaf_report.
 */
export async function resolveLatestLeafReport(record: TaskRecord): Promise<CompletionEvidenceResolution> {
  const reports = await listLeafReports({}, record.run_id);
  const latest = reports
    .filter((r) => r.task_id === record.task_id && r.created_at >= record.created_at)
    .at(-1);
  if (latest === undefined) {
    return {
      kind: 'refused', code: 'EVIDENCE_UNRESOLVED',
      detail: `no leaf-report for task_id=${record.task_id} run_id=${record.run_id} filed after admission`,
    };
  }
  return resolveCompletionEvidence(record, `${LEAF_REPORT_EVIDENCE_PREFIX}${latest.report_id}`);
}

export async function resolveCompletionEvidence(
  record: TaskRecord,
  evidence: string | undefined,
): Promise<CompletionEvidenceResolution> {
  if (evidence === undefined || !evidence.startsWith(LEAF_REPORT_EVIDENCE_PREFIX)) return { kind: 'none' };
  const reportId = evidence.slice(LEAF_REPORT_EVIDENCE_PREFIX.length);
  if (reportId.length === 0) {
    return { kind: 'refused', code: 'EVIDENCE_UNRESOLVED', detail: 'leaf-report evidence names no report_id' };
  }
  const reports = await listLeafReports({}, record.run_id);
  const report = reports.find((r) => r.report_id === reportId);
  if (report === undefined) {
    return {
      kind: 'refused', code: 'EVIDENCE_UNRESOLVED',
      detail: `no leaf-report ${reportId} recorded for run_id=${record.run_id}`,
    };
  }
  if (report.task_id !== record.task_id) {
    return {
      kind: 'refused', code: 'EVIDENCE_MISMATCH',
      detail: `leaf-report ${reportId} is for task_id=${report.task_id}, not ${record.task_id}`,
    };
  }
  // ISO-8601 UTC strings order lexically. A report filed before this attempt's
  // admission belongs to an earlier attempt and cannot speak for this one.
  if (report.created_at < record.created_at) {
    return {
      kind: 'refused', code: 'EVIDENCE_PREDATES_ADMISSION',
      detail: `leaf-report ${reportId} created_at=${report.created_at} predates attempt ${record.attempt} admission at ${record.created_at}`,
    };
  }
  return {
    kind: 'leaf_report',
    evidence: { kind: 'leaf_report', report_id: report.report_id, event_id: report.event_id, observed_at: report.created_at },
  };
}
