# Admission policy: one module, two boundaries

`policy.ts` in this directory is the one place both admission boundaries
consult:

- **launch-moment**: `src/gateway/admission/admission.ts` (`admitOnce`).
- **tick-time**: `src/orchestration/schedule/loop.ts` /
  `planning/decision-tick.ts` / `planning/planner.ts`, wired up in
  `src/gateway/composition/local-harness.ts`.

See `docs/architecture.md` (repo root) for the full
check-by-check audit. Summary:

## Shared (import from `policy.ts`)

- `checkProviderCapacity` — recent provider-level child failure within a
  bounded window (`PROVIDER_BACKPRESSURE_WINDOW_MS`).
- `checkProbeUnavailable` — latest probe record marks the provider
  unavailable.
- `checkPathConflict` — candidate `owned_paths` overlap an occupied launch
  slot's recorded path (event/census view).
- `checkCap` — the cap inequality (`occupied >= effective`).
- `evaluateCandidateAdmission` — combines the above into one verdict for a
  single candidate (path conflict, then provider capacity, then probe, then
  cap — same precedence documented in `gates.ts`).

These were already ONE implementation before this module existed (both
sites called `gates.ts`/`probe-record-events.ts` directly); `policy.ts`
gives them one name and one import site, per the "one policy module, two
boundaries" requirement, without changing behavior.

## Intentionally NOT unified (site-unique or genuinely different evidence)

- **In-tick path conflict** (`planning/planner.ts`'s own `PATH_CONFLICT`
  gate, via `pathsOverlap` over the in-memory `TaskNode[]` graph): the
  planner additionally sees *same-tick* reservations — a candidate admitted
  earlier in the same planning pass immediately blocks a later
  path-overlapping candidate, even though no Store event has been written
  for it yet. `checkPathConflict` (event-sourced) structurally cannot see
  that evidence; unifying the two would either weaken the in-tick check
  (drop same-tick reservation) or require the event-sourced check to
  fabricate not-yet-persisted evidence. Left alone.
- **Scheduler batch cap gate** (`planner.ts`'s `gatePassed.slice(0, cap)`):
  applies `checkCap`'s inequality to a whole sorted batch of candidates in
  one call, returning a `CONSERVATIVE_DEFAULT` decision per deferred id.
  `evaluateCandidateAdmission`/`checkCap` operate on one candidate at a
  time. The arithmetic (row 4 of the inventory) is the same; the call shape
  is not, and changing planner.ts's batch semantics is out of scope for a
  zero-behavior-change refactor.
- **Provider lane cap** (`evaluateProviderLaneAdmission`, `LANE_CAP_REACHED`)
  — a distinct, launch-side-only policy cap (E9-T3, GLM lane), never
  `PROVIDER_CAPACITY`. Exported from `policy.ts` for discoverability, not
  because it is shared with the scheduler tick.
- **Route validation** (`checkRoute`, passthrough to
  `dispatch/routing/policy.ts`'s `resolveRoute`) — provider/model/thinking
  legality. Neither `gates.ts` nor `planner.ts` consult it; it lives in a
  different concern (dispatch routing) and is exported here only so this
  module documents every admission-adjacent check, including the ones
  deliberately not merged into the shared verdict.
- **Orchestrator singleton admission**
  (`runtime/lifecycle/orchestrator-singleton.ts`) — a one-time,
  one-process invariant with no scheduler-tick analog. Not referenced from
  `policy.ts` at all.

## A known, out-of-scope duplicate

`src/orchestration/control/admission/admission-repository.ts` independently
defines a byte-identical copy of the provider-capacity regex and cause set
(`PROVIDER_FAILURE_PATTERN`, `PROVIDER_LEVEL_FAILURE_CAUSES`). It is
persistence, not a second *policy* implementation, and was left untouched
per explicit owner instruction — see Finding F1 in
`docs/architecture.md`.

## Import direction

`orchestration/` must never import `gateway/`. `policy.ts` only imports from
`orchestration/` (this directory, `../planning/`, `../../dispatch/`) and
`#src/store/guard/types.ts`. `gateway/admission/admission.ts` imports
`policy.ts` — the allowed direction.
