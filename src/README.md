# harness — orchestration, scheduling, and observability

This bucket is separate because lifecycle decisions and recorded evidence must not embed storage bytes, child execution, or transport mechanics. That is the repo's architectural rule, not a contents summary.

## Scope
**IS:** composition of orchestration, evidence, and runtime primitives. **NOT:** the adjacent `application/`, `execution/`, or `transport/` seams (their READMEs are in-flight); `persistence/` was deleted; intake classification and planning primitives were deleted.

## Public API / Contracts
Scheduler/control lifecycle, evidence schemas and registry, and runtime launch seams. JSONL remains authority until owner-gated cutover; Postgres is shadow only (`a78f392`).

## Dependencies — both directions
Reverse-import command used: `rg -n --glob "*.ts" --glob "!**/*.test.ts" "from ['\"]([^'\"]+)['\"]" src packages/cli`. Claims below name real current callers.
Real consumers include `packages/cli/commands/lifecycle/run.ts`; transport→CLI/orchestration edges are documented, not hidden.

## Internal structure
`orchestration/` decides; `runtime/` launches/censuses. Adjacent seams remain separate.

## Usage example
`import { plan } from './harness/orchestration/schedule/planning/planner.ts'; plan(nodes)` — `harness/orchestration/schedule/planning/planner.ts:105`, called by the scheduler loop.

## Status / Glossary
Wide-suite status must be re-measured. **G1/G2/G3/G4/G5/G6/G7/G8/G9/G11/G12/G14/G15/G15b/G16** are approved re-layout groups; **M9** canonical launch path; **REG-Q** registry query; **B2** application→runtime boundary; **UNKNOWN** named absence. Four in-flight READMEs are deliberately untouched.
