// `harness void-leaf-admission`: void ONE unbacked LEAF/child admission
// (census `admitted_pane_missing`) by exact --run-id and --pane-id, under a
// recorded --decision-id. The sibling of `void-admission`, which accepts
// orchestrator runs only. Refuses a live pane, an unreadable or empty runtime
// census, an ended run (use reclaim-record), an orchestrator run (use
// void-admission), and any run/pane evidence inside --quiet-hours (default 24).
// Guards and writes live in src/gateway/maintenance/claim-release.ts.
import { voidLeafAdmission as voidLeaf } from '../../../../src/gateway/maintenance/claim-release.ts';
import { claimReleaseCommand } from './claim-release-command.ts';

export const voidLeafAdmission = claimReleaseCommand('void-leaf-admission', voidLeaf);
