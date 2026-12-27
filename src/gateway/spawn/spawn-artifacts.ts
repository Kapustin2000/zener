// composition-v2 Phase 2 spawn artifacts: the on-disk delivery channel for the two composed
// parts of a spawn — S (system: harness preamble + agent definition body) and U (user: the task
// card) — since neither is safe to pane-type as literal prose (DESIGN-LOG 2026-09-05: long
// multi-line text truncates in a TUI input; see composition-v2-preflight.md §4). Each part is
// written to its own file under `~/.zener/run/artifacts/<run_id>/`; S is handed to `pi` via
// `--append-system-prompt <file>`, U via `@<file>` in the first message (spawn-argv.ts). Both
// files are deleted when the run closes (closeSpawnArtifacts) — they are transient delivery
// state, not durable evidence; the durable evidence is the sha256 hash of each part recorded on
// ADMISSION (see spawn-argv.ts buildAdmissionArtifactEvidence).
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { env } from '#src/config/env.ts';

// 512 KB per part, per owner decision A. A part over this limit is refused by name (not
// silently truncated — truncation is exactly the failure mode this file layout exists to avoid).
export const SPAWN_ARTIFACT_MAX_BYTES = 512 * 1024;

export class SpawnArtifactTooLargeError extends Error {
  readonly code = 'SPAWN_ARTIFACT_TOO_LARGE' as const;
  readonly part: 'system' | 'task';
  readonly sizeBytes: number;
  constructor(part: 'system' | 'task', sizeBytes: number) {
    super(`SPAWN_ARTIFACT_TOO_LARGE: ${part} part is ${sizeBytes} bytes, exceeds ${SPAWN_ARTIFACT_MAX_BYTES} byte limit`);
    this.name = 'SpawnArtifactTooLargeError';
    this.part = part;
    this.sizeBytes = sizeBytes;
  }
}

export type SpawnArtifactPaths = {
  runDir: string;
  systemPath: string;
  taskPath: string;
};

export type SpawnArtifactHashes = {
  systemHash: string;
  taskHash: string;
};

export type WrittenSpawnArtifacts = SpawnArtifactPaths & SpawnArtifactHashes;

const sha256Hex = (content: string): string => createHash('sha256').update(content, 'utf8').digest('hex');

/**
 * Root of the artifact tree. Overridable (`ZENER_RUN_ARTIFACTS_ROOT`) so tests never touch the
 * real `~/.zener` tree.
 */
export function spawnArtifactsRoot(): string {
  return env.spawnArtifacts.root ?? path.join(os.homedir(), '.zener', 'run', 'artifacts');
}

export function spawnArtifactPaths(runId: string): SpawnArtifactPaths {
  const runDir = path.join(spawnArtifactsRoot(), runId);
  return { runDir, systemPath: path.join(runDir, 'system.md'), taskPath: path.join(runDir, 'task.md') };
}

const assertWithinLimit = (part: 'system' | 'task', content: string): void => {
  const sizeBytes = Buffer.byteLength(content, 'utf8');
  if (sizeBytes > SPAWN_ARTIFACT_MAX_BYTES) throw new SpawnArtifactTooLargeError(part, sizeBytes);
};

/**
 * Write S (system prompt: harness preamble + agent definition body) and U (task card) to their
 * per-run files and return both paths and both sha256 hashes — the hashes are what ADMISSION
 * records (spawn-argv.ts), the paths are what the spawn argv points `pi` at. Refuses (throws
 * `SpawnArtifactTooLargeError`, naming which part) before writing anything if either part
 * exceeds the 512 KB limit.
 */
export async function writeSpawnArtifacts(
  runId: string, systemContent: string, taskContent: string,
): Promise<WrittenSpawnArtifacts> {
  assertWithinLimit('system', systemContent);
  assertWithinLimit('task', taskContent);
  const paths = spawnArtifactPaths(runId);
  await mkdir(paths.runDir, { recursive: true });
  await writeFile(paths.systemPath, systemContent, 'utf8');
  await writeFile(paths.taskPath, taskContent, 'utf8');
  return { ...paths, systemHash: sha256Hex(systemContent), taskHash: sha256Hex(taskContent) };
}

/** Delete a run's artifact directory. Idempotent — closing an already-closed/never-written run is a no-op. */
export async function closeSpawnArtifacts(runId: string): Promise<void> {
  const { runDir } = spawnArtifactPaths(runId);
  await rm(runDir, { recursive: true, force: true });
}

/** Read back a written part (test/debug helper — production code should not need to re-read what it wrote). */
export async function readSpawnArtifactPart(filePath: string): Promise<string> {
  return readFile(filePath, 'utf8');
}
