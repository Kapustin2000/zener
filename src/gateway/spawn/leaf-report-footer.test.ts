// Harness-owned leaf reporting footer: every spawned leaf's system part must name the harness
// CLI by ABSOLUTE path (a leaf's --cwd may be a product repo that has no packages/cli), and the
// footer must carry the leaf's own run_id/task_id. Pure string functions — no DB, no filesystem.
import { describe, expect, test } from '@jest/globals';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  finalizeLeafSystemPart, harnessCliAbsolutePath, renderLeafReportFooter, shellQuote,
} from './leaf-report-footer.ts';

const CLI = '/opt/work/zener harness/packages/cli/harness.ts';
const RELATIVE_CMD = 'node packages/cli/harness.ts agents leaf-report send --run-id X --task-id Y';

describe('finalizeLeafSystemPart', () => {

  test('appends a "## Reporting" footer carrying the absolute command with run/task ids', () => {
    const out = finalizeLeafSystemPart({ system: 'body', runId: 'R1', taskId: 'T1', cliPath: CLI });
    expect(out.startsWith('body')).toBe(true);
    expect(out).toContain('## Reporting');
    expect(out).toContain(`node '${CLI}' agents leaf-report --run-id R1 --task-id T1 --text`);
  });
});

describe('renderLeafReportFooter', () => {
  test('is the exact absolute, quoted leaf-report command for this run and task', () => {
    const footer = renderLeafReportFooter({ runId: 'R1', taskId: 'T1', cliPath: CLI });
    expect(footer).toContain(`node '${CLI}' agents leaf-report --run-id R1 --task-id T1 --text "<final reply>"`);
  });
});
