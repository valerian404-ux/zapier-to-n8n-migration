export type {
  N8nHostingMode,
  RoiInput,
  RoiBreakdown,
} from "./roi-calculator.ts";

export {
  estimateZapierMonthlyCost,
  estimateN8nMonthlyCost,
  calculateMigrationRoi,
} from "./roi-calculator.ts";

export type {
  RawOrderWebhook,
  NormalizedOrder,
  LegacyZapierState,
  LegacyZapierResult,
  MigratedN8nState,
  MigratedN8nResult,
  FieldParityDiff,
  ParityComparison,
  CompareParityOptions,
} from "./parity-engine.ts";

export {
  computeIdempotencyKey,
  runLegacyZapierSimulation,
  runMigratedN8nLogic,
  compareParity,
} from "./parity-engine.ts";
