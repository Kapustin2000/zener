// Harness-owned leaf reporting footer (fix/leaf-report-cwd). A leaf's system part is the harness
// preamble plus the PRODUCT repo's agent definition body, which names the leaf-report command as
// a relative `node packages/cli/harness.ts ...`. That is wrong whenever the leaf's --cwd is a
// product repo that has no packages/cli. The harness therefore (a) rewrites every relative
// harness-CLI invocation in the composed system part to the absolute path of THIS checkout's
// packages/cli/harness.ts, and (b) appends a "## Reporting" footer with the exact absolute
// leaf-report command bound to the leaf's own run_id and task_id.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Absolute path of the harness checkout's CLI entry, computed from this module's own location. */
export function harnessCliAbsolutePath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '../../../packages/cli/harness.ts');
}

/** POSIX single-quote a value so it survives a shell (spaces, quotes). */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

// `node packages/cli/harness.ts` or `node ./packages/cli/harness.ts`, with any run of spaces.
const RELATIVE_HARNESS_INVOCATION = /node\s+(?:\.\/)?packages\/cli\/harness\.ts/g;

/** Footer block appended to every leaf system part. */
export function renderLeafReportFooter(input: { runId: string; taskId: string; cliPath: string }): string {
  return [
    '## Reporting',
    'Your final report MUST be filed with this exact command (absolute path; do not run it relative to your cwd):',
    '',
    '```bash',
    `node ${shellQuote(input.cliPath)} agents leaf-report --run-id ${input.runId} --task-id ${input.taskId} --text "<final reply>"`,
    '```',
    '',
  ].join('\n');
}

/**
 * Compose the final leaf system part: rewrite relative harness-CLI invocations to the absolute
 * path, then append the run/task-bound reporting footer.
 */
export function finalizeLeafSystemPart(input: { system: string; runId: string; taskId: string; cliPath: string }): string {
  const absolute = `node ${shellQuote(input.cliPath)}`;
  const rewritten = input.system.replace(RELATIVE_HARNESS_INVOCATION, absolute);
  const body = rewritten.endsWith('\n') ? rewritten : `${rewritten}\n`;
  return `${body}\n${renderLeafReportFooter({ runId: input.runId, taskId: input.taskId, cliPath: input.cliPath })}`;
}
