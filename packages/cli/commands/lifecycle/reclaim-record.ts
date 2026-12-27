// `harness reclaim-record`: record the missing `pane_reclaimed` (reason
// `claim_released_pane_already_gone`) for ONE ended run's claim on a pane the
// runtime proves is gone (census `reclaim_unrecorded`), by exact --run-id and
// --pane-id, under a recorded --decision-id. Independent of task state (`close`
// remains the verified-task path) and it never closes or touches a pane.
// Refuses a live pane, an unreadable or empty runtime census, an un-ended run,
// and any run/pane evidence inside --quiet-hours (default 24).
// Guards and writes live in src/gateway/maintenance/claim-release.ts.
import { recordAbsentPaneReclaim } from '../../../../src/gateway/maintenance/claim-release.ts';
import { claimReleaseCommand } from './claim-release-command.ts';

export const reclaimRecord = claimReleaseCommand('reclaim-record', recordAbsentPaneReclaim);
