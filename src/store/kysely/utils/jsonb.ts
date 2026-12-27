// The reference codebase has no equivalent file; this is new, minimal, and deliberately does nothing beyond
// giving a typed `sql` fragment for writing a JS value into a `jsonb` column.
import { sql, type RawBuilder } from 'kysely';

/** Wraps `value` as a typed `jsonb` fragment for use inside a Kysely `insertInto`/`set` call. */
export function toJsonb<T>(value: T): RawBuilder<T> {
  return sql`${JSON.stringify(value)}::jsonb`;
}
