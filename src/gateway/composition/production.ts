// src/gateway/composition/production.ts — retained facade (design B1,
// stage 5): the production construction itself moved to
// gateway/application/harness-factory.ts; these re-exports keep every
// existing importer (cli/, orchestration/control/capacity, tests) on the
// same import paths, byte-identically.

export {
  buildRuntimeGateway,
  createProductionLocalHarness,
  releaseOccupancyClaimProduction,
} from '../application/harness-factory.ts';
