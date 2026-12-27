// `harness observe analytics-export` — W42 engine analytics A2.
// Read-only export of the A1 views (migration 20261016100000_engine_analytics_views) to CSV and
// Parquet under ~/.zener/analytics/<day>/ (or --out-dir). Day-bounded views are filtered to --day
// (UTC, default: yesterday); window views (last 90 days, see the migration) are exported whole.
// Parquet is written in-process with hyparquet-writer (pure JS, no native binary); no DuckDB needed.
// Writes only under the output directory. Never mutates the Store.
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parquetWriteBuffer } from 'hyparquet-writer';
import type { Command } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import { Db } from '../../../../src/store/index.ts';

export const ANALYTICS_EXPORT_FLAG_SPEC = { value: ['day', 'out-dir'], boolean: ['json'] } as const;

type ColType = 'STRING' | 'INT32' | 'DOUBLE';
interface Col { name: string; type: ColType }
interface ExportSpec { name: string; dayBounded: boolean; sql: string; cols: Col[] }

/** One spec per view. Column order here is the CSV/Parquet column order. */
export const EXPORTS: ExportSpec[] = [
  {
    name: 'usage_per_model_day', dayBounded: true,
    sql: `select day, provider, model, calls, input_tokens_exact, output_tokens_exact, calls_input_unknown
          from ea_usage_per_model_day_for($1::date)`,
    cols: [{ name: 'day', type: 'STRING' }, { name: 'provider', type: 'STRING' }, { name: 'model', type: 'STRING' },
      { name: 'calls', type: 'INT32' }, { name: 'input_tokens_exact', type: 'DOUBLE' }, { name: 'output_tokens_exact', type: 'DOUBLE' }, { name: 'calls_input_unknown', type: 'INT32' }],
  },
  {
    name: 'usage_per_task', dayBounded: false,
    sql: `select task_id, model, calls, input_tokens_exact, output_tokens_exact, first_day::text as first_day, last_day::text as last_day
          from ea_usage_per_task order by task_id, model`,
    cols: [{ name: 'task_id', type: 'STRING' }, { name: 'model', type: 'STRING' }, { name: 'calls', type: 'INT32' },
      { name: 'input_tokens_exact', type: 'DOUBLE' }, { name: 'output_tokens_exact', type: 'DOUBLE' }, { name: 'first_day', type: 'STRING' }, { name: 'last_day', type: 'STRING' }],
  },
  {
    name: 'task_duration', dayBounded: false,
    sql: `select task_id, finished_runs, p50_s, p90_s, max_s from ea_task_duration order by task_id`,
    cols: [{ name: 'task_id', type: 'STRING' }, { name: 'finished_runs', type: 'INT32' }, { name: 'p50_s', type: 'DOUBLE' }, { name: 'p90_s', type: 'DOUBLE' }, { name: 'max_s', type: 'DOUBLE' }],
  },
  {
    name: 'failure_rate_daily', dayBounded: true,
    sql: `select day::text as day, child_runs, failed, killed, failure_rate from ea_failure_rate_daily where day = $1::date`,
    cols: [{ name: 'day', type: 'STRING' }, { name: 'child_runs', type: 'INT32' }, { name: 'failed', type: 'INT32' }, { name: 'killed', type: 'INT32' }, { name: 'failure_rate', type: 'DOUBLE' }],
  },
  {
    name: 'rollback_rate_daily', dayBounded: true,
    sql: `select day::text as day, run_ends, completed, rolled_back, other, rollback_rate from ea_rollback_rate_daily where day = $1::date`,
    cols: [{ name: 'day', type: 'STRING' }, { name: 'run_ends', type: 'INT32' }, { name: 'completed', type: 'INT32' }, { name: 'rolled_back', type: 'INT32' }, { name: 'other', type: 'INT32' }, { name: 'rollback_rate', type: 'DOUBLE' }],
  },
  {
    name: 'stuck_leaves', dayBounded: false,
    sql: `select run_id, task_id, started_at::text as started_at, age_s from ea_stuck_leaves order by started_at`,
    cols: [{ name: 'run_id', type: 'STRING' }, { name: 'task_id', type: 'STRING' }, { name: 'started_at', type: 'STRING' }, { name: 'age_s', type: 'DOUBLE' }],
  },
];

/** RFC 4180 CSV: quote fields containing comma, quote, CR or LF; nulls become empty fields. */
export function toCsv(cols: Col[], rows: Record<string, unknown>[]): string {
  const esc = (v: unknown): string => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [cols.map((c) => esc(c.name)).join(',')];
  for (const r of rows) lines.push(cols.map((c) => esc(r[c.name])).join(','));
  return `${lines.join('\n')}\n`;
}

/** Coerce pg values (bigint/numeric arrive as strings) to the declared Parquet type. */
export function coerce(type: ColType, v: unknown): string | number | null {
  if (v === null || v === undefined) return null;
  if (type === 'STRING') return String(v);
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function toParquet(cols: Col[], rows: Record<string, unknown>[]): Uint8Array {
  const columnData = cols.map((c) => ({
    name: c.name,
    type: c.type,
    nullable: true,
    data: rows.map((r) => coerce(c.type, r[c.name])),
  }));
  return new Uint8Array(parquetWriteBuffer({ columnData }));
}

function utcYesterday(now: Date = new Date()): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1));
  return d.toISOString().slice(0, 10);
}

export const analyticsExport: Command = async (ctx) => {
  const parsed = parseFlags(ctx.argv, ANALYTICS_EXPORT_FLAG_SPEC);
  if (!parsed.ok) { ctx.stderr(`harness observe analytics-export: ${parsed.error}`); return { exitCode: 2 }; }
  const dayFlag = parsed.parsed.flags.get('day');
  const outFlag = parsed.parsed.flags.get('out-dir');
  const json = parsed.parsed.flags.has('json');
  const day = typeof dayFlag === 'string' ? dayFlag : utcYesterday();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`))) {
    ctx.stderr(`harness observe analytics-export: --day must be YYYY-MM-DD (got ${day})`);
    return { exitCode: 2 };
  }
  const base = typeof outFlag === 'string' ? outFlag : join(homedir(), '.zener', 'analytics');
  const dir = join(base, day);
  mkdirSync(dir, { recursive: true });

  const db = new Db();
  const written: { file: string; rows: number }[] = [];
  try {
    for (const spec of EXPORTS) {
      const params = spec.dayBounded ? [day] : [];
      const { rows } = await db.pool.query(spec.sql, params);
      const data = rows as Record<string, unknown>[];
      const csvPath = join(dir, `${spec.name}.csv`);
      const parquetPath = join(dir, `${spec.name}.parquet`);
      writeFileSync(csvPath, toCsv(spec.cols, data));
      writeFileSync(parquetPath, toParquet(spec.cols, data));
      written.push({ file: csvPath, rows: data.length }, { file: parquetPath, rows: data.length });
    }
  } finally {
    await db.close();
  }
  if (json) { ctx.stdout(JSON.stringify({ day, dir, files: written })); return { exitCode: 0 }; }
  ctx.stdout(`analytics-export day=${day} dir=${dir}`);
  for (const w of written) ctx.stdout(`  ${w.file} rows=${w.rows}`);
  return { exitCode: 0 };
};
