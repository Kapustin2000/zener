// Disk fallback for a leaf report when (and only when) the Postgres Store is unreachable.
// A spool is NOT completion evidence. Only a committed leaf_report Store event is.
import { createHash } from 'node:crypto';
import { open, mkdir, lstat, readdir, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { spawnArtifactsRoot } from '#src/gateway/spawn/spawn-artifacts.ts';

export interface SpooledLeafReport {
  run_id: string;
  task_id: string;
  text: string;
  workspace: string;
  report_hash: string;
  created_at: string;
}

export class SpoolRefusal extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.code = code; this.name = 'SpoolRefusal'; }
}

export function reportHash(input: Pick<SpooledLeafReport, 'run_id' | 'task_id' | 'text' | 'workspace'>): string {
  return createHash('sha256').update(JSON.stringify([input.run_id, input.task_id, input.text, input.workspace])).digest('hex');
}

function runDirectory(runId: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(runId) || runId === '.' || runId === '..') throw new SpoolRefusal('SPOOL_INVALID_RUN_ID');
  // Spools are durable delivery state, unlike transient spawn artifacts. Keep them
  // beside (never beneath) the artifact root so lifecycle close cannot remove them.
  return path.join(path.dirname(spawnArtifactsRoot()), 'leaf-report-spool', runId);
}

export function spoolPath(runId: string, hash: string): string {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new SpoolRefusal('SPOOL_INVALID_HASH');
  return path.join(runDirectory(runId), `leaf-report-spool-${hash}.json`);
}

export async function spoolLeafReport(input: Omit<SpooledLeafReport, 'report_hash' | 'created_at'>, now: Date): Promise<string> {
  const report_hash = reportHash(input);
  const file = spoolPath(input.run_id, report_hash);
  const dir = runDirectory(input.run_id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await lstat(dir)).isDirectory()) throw new SpoolRefusal('SPOOL_INVALID_DIRECTORY');
  const record: SpooledLeafReport = { ...input, report_hash, created_at: now.toISOString() };
  let handle;
  try { handle = await open(file, 'wx', 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    // Never overwrite an existing report or claim a tampered entry was persisted.
    await readSpooledLeafReport(file, input.run_id);
    return file;
  }
  try { await handle.writeFile(JSON.stringify(record)); await handle.sync(); }
  catch (error) { await unlink(file).catch(() => {}); throw error; }
  finally { await handle.close(); }
  const dirHandle = await open(dir, 'r');
  try { await dirHandle.sync(); } finally { await dirHandle.close(); }
  return file;
}

export async function readSpooledLeafReport(file: string, runId: string): Promise<SpooledLeafReport> {
  const stat = await lstat(file);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > 8192) throw new SpoolRefusal('SPOOL_INVALID_FILE');
  let data: unknown;
  try { data = JSON.parse(await readFile(file, 'utf8')); }
  catch { throw new SpoolRefusal('SPOOL_INVALID_FILE'); }
  if (typeof data !== 'object' || data === null) throw new SpoolRefusal('SPOOL_INVALID_FILE');
  const p = data as Partial<SpooledLeafReport>;
  if (p.run_id !== runId) throw new SpoolRefusal('SPOOL_IDENTITY_MISMATCH');
  if (typeof p.task_id !== 'string' || typeof p.text !== 'string' || typeof p.workspace !== 'string'
      || typeof p.report_hash !== 'string' || typeof p.created_at !== 'string'
      || Number.isNaN(Date.parse(p.created_at)) || p.report_hash !== reportHash(p as SpooledLeafReport)
      || file !== spoolPath(runId, p.report_hash)) throw new SpoolRefusal('SPOOL_INTEGRITY_MISMATCH');
  return p as SpooledLeafReport;
}

export async function listSpooledLeafReports(runId: string): Promise<string[]> {
  const dir = runDirectory(runId);
  let names: string[];
  try { names = await readdir(dir); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []; throw e; }
  if (!(await lstat(dir)).isDirectory()) throw new SpoolRefusal('SPOOL_INVALID_DIRECTORY');
  return names.filter((name) => /^leaf-report-spool-[a-f0-9]{64}\.json$/.test(name)).sort().map((name) => path.join(dir, name));
}

export async function removeSpooledLeafReport(file: string): Promise<void> { await unlink(file); }
