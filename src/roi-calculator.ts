export type N8nHostingMode = "self_hosted" | "n8n_cloud";

export interface RoiInput {
  monthlyRuns: number;
  stepsPerZap?: number;
  migrationFeeUsd?: number;
  n8nHostingMode?: N8nHostingMode;
  currentZapierMonthlyUsd?: number;
}

export interface RoiBreakdown {
  monthlyTasks: number;
  monthlyExecutions: number;
  zapierMonthlyUsd: number;
  n8nMonthlyUsd: number;
  monthlySavingsUsd: number;
  annualSavingsUsd: number;
  savingsPercent: number;
  paybackWeeks: number;
  firstYearNetRoiUsd: number;
  taskReductionRatio: string;
}

interface PricingTier {
  maxVolume: number;
  monthlyUsd: number;
}

// Zapier Professional/Team monthly tiers (billed per action step).
const ZAPIER_MONTHLY_TIERS: readonly PricingTier[] = [
  { maxVolume: 750, monthlyUsd: 29.99 },
  { maxVolume: 2_000, monthlyUsd: 73.5 },
  { maxVolume: 5_000, monthlyUsd: 133.5 },
  { maxVolume: 10_000, monthlyUsd: 193.5 },
  { maxVolume: 20_000, monthlyUsd: 283.5 },
  { maxVolume: 50_000, monthlyUsd: 433.5 },
  { maxVolume: 100_000, monthlyUsd: 733.5 },
  { maxVolume: 200_000, monthlyUsd: 1_199.0 },
  { maxVolume: 500_000, monthlyUsd: 2_399.0 },
  { maxVolume: 750_000, monthlyUsd: 2_999.0 },
  { maxVolume: 1_000_000, monthlyUsd: 3_899.0 },
];

// n8n Cloud monthly tiers (billed per whole workflow run, regardless of step count).
const N8N_CLOUD_TIERS: readonly PricingTier[] = [
  { maxVolume: 2_500, monthlyUsd: 24 },
  { maxVolume: 10_000, monthlyUsd: 50 },
  { maxVolume: 50_000, monthlyUsd: 120 },
];

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Estimates monthly Zapier subscription cost from total monthly task consumption.
 */
export function estimateZapierMonthlyCost(monthlyTasks: number): number {
  if (!Number.isFinite(monthlyTasks) || monthlyTasks < 0) {
    throw new RangeError("monthlyTasks must be a non-negative finite number");
  }
  if (monthlyTasks === 0) {
    return 0;
  }

  for (const tier of ZAPIER_MONTHLY_TIERS) {
    if (monthlyTasks <= tier.maxVolume) {
      return tier.monthlyUsd;
    }
  }

  const overageTasks = monthlyTasks - 1_000_000;
  const overageBlocks = Math.ceil(overageTasks / 1_000);
  return round2(3_899.0 + overageBlocks * 3.5);
}

// Estimate monthly n8n cost: $25/mo VPS up to 100k runs ($45/mo above), or n8n Cloud tiers.
export function estimateN8nMonthlyCost(
  monthlyExecutions: number,
  hostingMode: N8nHostingMode = "self_hosted",
): number {
  if (!Number.isFinite(monthlyExecutions) || monthlyExecutions < 0) {
    throw new RangeError("monthlyExecutions must be a non-negative finite number");
  }

  if (hostingMode === "self_hosted") {
    return monthlyExecutions > 100_000 ? 45 : 25;
  }

  for (const tier of N8N_CLOUD_TIERS) {
    if (monthlyExecutions <= tier.maxVolume) {
      return tier.monthlyUsd;
    }
  }

  const overageExecutions = monthlyExecutions - 50_000;
  const overageBlocks = Math.ceil(overageExecutions / 1_000);
  return round2(120 + overageBlocks * 2.0);
}

// Calculate monthly/annual savings and payback weeks for moving a multi-step Zap to n8n.
export function calculateMigrationRoi(input: RoiInput): RoiBreakdown {
  const {
    monthlyRuns,
    stepsPerZap = 12,
    migrationFeeUsd = 1_000,
    n8nHostingMode = "self_hosted",
    currentZapierMonthlyUsd,
  } = input;

  if (!Number.isFinite(monthlyRuns) || monthlyRuns < 0) {
    throw new RangeError("monthlyRuns must be a non-negative finite number");
  }
  if (!Number.isFinite(stepsPerZap) || stepsPerZap < 1) {
    throw new RangeError("stepsPerZap must be a finite number >= 1");
  }
  if (!Number.isFinite(migrationFeeUsd) || migrationFeeUsd < 0) {
    throw new RangeError("migrationFeeUsd must be a non-negative finite number");
  }
  if (
    currentZapierMonthlyUsd !== undefined &&
    (!Number.isFinite(currentZapierMonthlyUsd) || currentZapierMonthlyUsd < 0)
  ) {
    throw new RangeError("currentZapierMonthlyUsd must be a non-negative finite number");
  }

  const monthlyExecutions = Math.round(monthlyRuns);
  const monthlyTasks = Math.round(monthlyRuns * stepsPerZap);

  const zapierMonthlyUsd = round2(
    currentZapierMonthlyUsd ?? estimateZapierMonthlyCost(monthlyTasks),
  );
  const n8nMonthlyUsd = round2(
    estimateN8nMonthlyCost(monthlyExecutions, n8nHostingMode),
  );

  const monthlySavingsUsd = round2(zapierMonthlyUsd - n8nMonthlyUsd);
  const annualSavingsUsd = round2(monthlySavingsUsd * 12);
  const savingsPercent =
    zapierMonthlyUsd > 0
      ? round2((monthlySavingsUsd / zapierMonthlyUsd) * 100)
      : 0;

  let paybackWeeks: number;
  if (migrationFeeUsd === 0) {
    paybackWeeks = 0;
  } else if (monthlySavingsUsd <= 0) {
    paybackWeeks = Number.POSITIVE_INFINITY;
  } else {
    paybackWeeks = round2((migrationFeeUsd / annualSavingsUsd) * 52);
  }

  const firstYearNetRoiUsd = round2(annualSavingsUsd - migrationFeeUsd);
  const taskReductionRatio = `${stepsPerZap}:1`;

  return {
    monthlyTasks,
    monthlyExecutions,
    zapierMonthlyUsd,
    n8nMonthlyUsd,
    monthlySavingsUsd,
    annualSavingsUsd,
    savingsPercent,
    paybackWeeks,
    firstYearNetRoiUsd,
    taskReductionRatio,
  };
}
