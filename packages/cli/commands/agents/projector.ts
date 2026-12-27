// `harness agents projector` — the taskmgr projector's long-running mode. TASK
// ("No projector
// process exists... should be a new sibling of [leaf-consumer.ts and the resumable
// importer]"). Every taskmgr CLI mutation (create/transition) already runs one synchronous
// catch-up step itself (src/gateway/taskmgr/projector.ts's catchUpProjector, called from
// create-entity.ts/transition-task.ts) so its own output never depends on this process running.
// This command exists for the SEPARATE, continuous case: catching up any `entity_state_changed`
// events appended by another writer (another CLI process, a future scheduler) without waiting
// for the next taskmgr mutation to trigger it. No launchd unit, no detach/pidfile management —
// unlike leaf-consumer.ts's daemon shape, this is deliberately a plain foreground loop the
// caller supervises (systemd/launchd/tmux/etc, whichever the operator already uses); how to wire
// that supervision is documented, not built, per the brief.
import type { Command, CommandContext } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import { Db } from '../../../../src/store/index.ts';
import { catchUpProjector } from '../../../../src/gateway/taskmgr/projector.ts';

export const VALUES = ['interval-ms', 'batch-size'] as const;
export const BOOLS = ['once', 'json'] as const;

export const projector: Command = async (ctx: CommandContext) => {
  const parsed = parseFlags(ctx.argv, { value: [...VALUES], boolean: [...BOOLS] });
  if ('error' in parsed) { ctx.stderr(`harness agents projector: ${parsed.error}`); return { exitCode: 2 }; }
  const f = parsed.parsed.flags;
  const intervalMs = Number(f.get('interval-ms') ?? 2000);
  const batchSize = Number(f.get('batch-size') ?? 500);
  const once = f.has('once');
  if (!Number.isFinite(intervalMs) || intervalMs < 50) { ctx.stderr('harness agents projector: --interval-ms must be a number >= 50'); return { exitCode: 2 }; }
  if (!Number.isFinite(batchSize) || batchSize < 1) { ctx.stderr('harness agents projector: --batch-size must be a positive number'); return { exitCode: 2 }; }

  const db = new Db();
  let stopping = false;
  const stop = () => { stopping = true; };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try {
    do {
      const result = await catchUpProjector(db.kyselyDb, { limit: batchSize });
      if (parsed.parsed.flags.has('json')) ctx.stdout(JSON.stringify({ applied: result.applied, skipped: result.skipped, last_event_id: result.lastEventId }));
      else ctx.stdout(`projector applied=${result.applied} skipped=${result.skipped} last_event_id=${result.lastEventId ?? 'UNKNOWN'}`);
      if (once || stopping) break;
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    } while (!stopping);
    return { exitCode: 0 };
  } finally {
    process.removeListener('SIGTERM', stop);
    process.removeListener('SIGINT', stop);
    await db.close();
  }
};
