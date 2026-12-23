import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
  calculateMigrationRoi,
  computeIdempotencyKey,
  compareParity,
  runLegacyZapierSimulation,
  runMigratedN8nLogic,
} from "../src/index.ts";
import type {
  LegacyZapierState,
  MigratedN8nState,
  RawOrderWebhook,
} from "../src/index.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, "..");

interface N8nNode {
  id: string;
  name: string;
  type: string;
  retryOnFail?: boolean;
  maxTries?: number;
}

interface N8nConnectionTarget {
  node: string;
  type: string;
  index: number;
}

interface N8nWorkflowJson {
  name: string;
  nodes: N8nNode[];
  connections: Record<string, { main?: N8nConnectionTarget[][] }>;
}

describe("ROI Calculator - 3 Agency Tiers (Self-Hosted & n8n Cloud)", () => {
  const tiers = [
    { label: "Growth Agency (5k runs/mo)", monthlyRuns: 5_000, expectedTasks: 60_000 },
    { label: "Mid-Market Agency (15k runs/mo)", monthlyRuns: 15_000, expectedTasks: 180_000 },
    { label: "Enterprise Agency (50k runs/mo)", monthlyRuns: 50_000, expectedTasks: 600_000 },
  ] as const;

  const modes = ["self_hosted", "n8n_cloud"] as const;

  for (const tier of tiers) {
    for (const mode of modes) {
      test(`${tier.label} (${mode}) achieves >= 70% savings with accurate payback math`, () => {
        const migrationFeeUsd = 1_000;
        const roi = calculateMigrationRoi({
          monthlyRuns: tier.monthlyRuns,
          stepsPerZap: 12,
          migrationFeeUsd,
          n8nHostingMode: mode,
        });

        assert.equal(roi.monthlyTasks, tier.expectedTasks);
        assert.equal(roi.monthlyExecutions, tier.monthlyRuns);
        assert.equal(roi.taskReductionRatio, "12:1");
        assert.ok(roi.zapierMonthlyUsd > roi.n8nMonthlyUsd, "Zapier should cost more than n8n");
        assert.ok(
          roi.savingsPercent >= 70,
          `Expected >= 70% savings for ${tier.label} (${mode}), got ${roi.savingsPercent}%`,
        );

        const expectedMonthlySavings = Math.round((roi.zapierMonthlyUsd - roi.n8nMonthlyUsd) * 100) / 100;
        const expectedAnnualSavings = Math.round(expectedMonthlySavings * 12 * 100) / 100;
        const expectedPaybackWeeks = Math.round((migrationFeeUsd / expectedAnnualSavings) * 52 * 100) / 100;
        const expectedFirstYearNet = Math.round((expectedAnnualSavings - migrationFeeUsd) * 100) / 100;

        assert.equal(roi.monthlySavingsUsd, expectedMonthlySavings);
        assert.equal(roi.annualSavingsUsd, expectedAnnualSavings);
        assert.equal(roi.paybackWeeks, expectedPaybackWeeks);
        assert.equal(roi.firstYearNetRoiUsd, expectedFirstYearNet);
        assert.ok(roi.paybackWeeks > 0 && roi.paybackWeeks < 12, "Payback should be under 12 weeks");
      });
    }
  }
});

describe("Shadow-Run Parity Verification - 5 Production Scenarios", () => {
  test("1. Clean order webhook achieves 100% field parity and 12 -> 1 task consolidation", async () => {
    const cleanPayload: RawOrderWebhook = {
      orderId: "ORD-2026-1001",
      email: "elena.vance@northstar.io",
      customerName: "Elena Vance",
      company: "Northstar Logistics",
      phone: "+1-415-555-0192",
      amount: 2400,
      currency: "USD",
      dealName: "Northstar Logistics - Annual RevOps Retainer",
      source: "stripe_checkout",
      createdAt: "2026-12-23T10:00:00.000Z",
    };

    const result = await compareParity(cleanPayload, { scenario: "Clean Order Webhook" });

    assert.equal(result.legacy.ok, true);
    assert.equal(result.legacy.status, "synced");
    assert.equal(result.legacy.httpStatus, 200);
    assert.equal(result.n8n.ok, true);
    assert.equal(result.n8n.status, "synced");
    assert.equal(result.n8n.httpStatus, 200);
    assert.equal(result.fieldParity, true);
    assert.deepEqual(result.fieldDiffs, []);
    assert.equal(result.tasksBefore, 12);
    assert.equal(result.executionsAfter, 1);
    assert.equal(result.taskSavings, 11);
    assert.match(result.n8n.idempotencyKey ?? "", /^idem_[0-9a-f]{16}$/);
  });

  test("2. Messy formatting, null company, and currency string '$3,450.00': Zapier crashes while n8n sanitizes & syncs 200", async () => {
    const messyPayload: RawOrderWebhook = {
      orderId: "ORD-2026-1002",
      email: "   MARCUS.CHEN@APEXMEDIA.CO  ",
      customerName: "  Marcus   Chen  ",
      company: null,
      phone: " (212) 555-0147 ",
      amount: "$3,450.00",
      currency: " usd ",
      dealName: "  Apex   Growth Sprint  ",
      source: "Typeform",
      createdAt: "2026-12-23T10:05:00.000Z",
    };

    const result = await compareParity(messyPayload, { scenario: "Messy Formatting & Null Company" });

    assert.equal(result.legacy.ok, false);
    assert.equal(result.legacy.status, "crashed");
    assert.equal(result.legacy.httpStatus, 500);

    assert.equal(result.n8n.ok, true);
    assert.equal(result.n8n.status, "synced");
    assert.equal(result.n8n.httpStatus, 200);
    assert.equal(result.n8n.normalized?.email, "marcus.chen@apexmedia.co");
    assert.equal(result.n8n.normalized?.customerName, "Marcus Chen");
    assert.equal(result.n8n.normalized?.company, "Unknown Company");
    assert.equal(result.n8n.normalized?.amountUsd, 3450);
    assert.equal(result.n8n.normalized?.currency, "USD");
    assert.equal(result.n8n.normalized?.dealName, "Apex Growth Sprint");

    // Also verify Zapier crashes specifically on formatted currency when company is non-null
    const currencyOnlyLegacy = runLegacyZapierSimulation(
      { ...messyPayload, company: "Apex Media" },
      { seenOrders: [] },
    );
    assert.equal(currencyOnlyLegacy.ok, false);
    assert.equal(currencyOnlyLegacy.status, "crashed");
    assert.equal(currencyOnlyLegacy.failedAtStep, 4);
  });

  test("3. Duplicate webhook replay: Zapier creates duplicate deal while n8n deduplicates with exact same idem_* key", async () => {
    const replayPayload: RawOrderWebhook = {
      orderId: "ORD-2026-1003",
      email: "ops@veridianlabs.com",
      customerName: "Priya Nair",
      company: "Veridian Labs",
      phone: "+1-650-555-0188",
      amount: 1850,
      currency: "USD",
      dealName: "Veridian Labs - Q1 Automation Audit",
      source: "stripe_checkout",
      createdAt: "2026-12-23T10:10:00.000Z",
    };

    const legacyState: LegacyZapierState = { seenOrders: [] };
    const n8nState: MigratedN8nState = { idempotencyKeys: new Set<string>() };

    const firstRun = await compareParity(replayPayload, {
      scenario: "Initial Delivery",
      legacyState,
      n8nState,
    });
    const replayRun = await compareParity(replayPayload, {
      scenario: "Duplicate Webhook Replay",
      legacyState,
      n8nState,
    });

    assert.equal(firstRun.legacy.status, "synced");
    assert.equal(firstRun.n8n.status, "synced");
    assert.equal(firstRun.n8n.deduplicated, false);

    assert.equal(replayRun.legacy.status, "duplicate_created");
    assert.equal(replayRun.legacy.duplicateCreated, true);
    assert.notEqual(replayRun.legacy.dealId, firstRun.legacy.dealId);

    assert.equal(replayRun.n8n.ok, true);
    assert.equal(replayRun.n8n.status, "deduplicated");
    assert.equal(replayRun.n8n.httpStatus, 200);
    assert.equal(replayRun.n8n.deduplicated, true);
    assert.equal(replayRun.n8n.idempotencyKey, firstRun.n8n.idempotencyKey);
    assert.equal(replayRun.n8n.dealId, firstRun.n8n.dealId);
    assert.equal(
      replayRun.n8n.idempotencyKey,
      computeIdempotencyKey(firstRun.n8n.normalized!),
    );
  });

  test("4. Missing or invalid email: n8n routes cleanly to HTTP 422 quarantined", async () => {
    const invalidEmailPayload: RawOrderWebhook = {
      orderId: "ORD-2026-1004",
      email: "not-an-email",
      customerName: "Ghost Lead",
      company: "Unknown Corp",
      amount: 990,
      currency: "USD",
      createdAt: "2026-12-23T10:15:00.000Z",
    };

    const result = await compareParity(invalidEmailPayload, {
      scenario: "Missing/Invalid Email",
    });

    assert.equal(result.legacy.ok, false);
    assert.equal(result.legacy.status, "crashed");
    assert.equal(result.legacy.httpStatus, 500);

    assert.equal(result.n8n.ok, false);
    assert.equal(result.n8n.status, "quarantined");
    assert.equal(result.n8n.httpStatus, 422);
    assert.ok(
      result.n8n.errors?.some((err) => err.toLowerCase().includes("email")),
      "Expected email validation error in quarantine response",
    );

    const missingEmailResult = await runMigratedN8nLogic(
      { ...invalidEmailPayload, email: "" },
      { idempotencyKeys: new Set<string>() },
    );
    assert.equal(missingEmailResult.status, "quarantined");
    assert.equal(missingEmailResult.httpStatus, 422);
  });

  test("5. Simulated 429 rate limit (2 transient failures, 3rd succeeds): Zapier drops order while n8n recovers on attempt 3", async () => {
    const burstPayload: RawOrderWebhook = {
      orderId: "ORD-2026-1005",
      email: "finance@cobaltcreative.io",
      customerName: "Devon Brooks",
      company: "Cobalt Creative",
      phone: "+1-310-555-0133",
      amount: 4200,
      currency: "USD",
      dealName: "Cobalt Creative - Full Stack Migration",
      source: "stripe_checkout",
      createdAt: "2026-12-23T10:20:00.000Z",
    };

    const result = await compareParity(burstPayload, {
      scenario: "Simulated 429 Rate Limit",
      legacyState: { seenOrders: [], failUpstreamCount: 2 },
      n8nState: {
        idempotencyKeys: new Set<string>(),
        upstreamFailuresRemaining: 2,
        baseBackoffMs: 5,
      },
    });

    assert.equal(result.legacy.ok, false);
    assert.equal(result.legacy.status, "dropped_rate_limit");
    assert.equal(result.legacy.httpStatus, 429);

    assert.equal(result.n8n.ok, true);
    assert.equal(result.n8n.status, "synced");
    assert.equal(result.n8n.httpStatus, 200);
    assert.equal(result.n8n.attempts, 3);
    assert.equal(result.n8n.executionsConsumed, 1);
  });
});

describe("Structural Artifact Validation - Blueprint, n8n JSONs & Docker Compose", () => {
  test("legacy-zapier/zapier_12_step_blueprint.json parses cleanly with 12 steps and failure modes", async () => {
    const raw = await readFile(
      resolve(ROOT_DIR, "legacy-zapier", "zapier_12_step_blueprint.json"),
      "utf8",
    );
    const blueprint = JSON.parse(raw) as {
      total_steps: number;
      total_tasks_per_run: number;
      steps: Array<{ step_number: number; tasks_per_run: number }>;
      brittle_failure_modes: Array<{ id: string }>;
      cost_analysis: { monthly_tasks: number; migrated_n8n_monthly_executions: number };
    };

    assert.equal(blueprint.total_steps, 12);
    assert.equal(blueprint.total_tasks_per_run, 12);
    assert.equal(blueprint.steps.length, 12);
    assert.ok(blueprint.brittle_failure_modes.length >= 4);
    assert.equal(blueprint.cost_analysis.monthly_tasks, 60_000);
    assert.equal(blueprint.cost_analysis.migrated_n8n_monthly_executions, 5_000);
  });

  test("n8n/01_migrated_revenue_ops_pipeline.json has valid nodes, connections, and retry protection", async () => {
    const raw = await readFile(
      resolve(ROOT_DIR, "n8n", "01_migrated_revenue_ops_pipeline.json"),
      "utf8",
    );
    const workflow = JSON.parse(raw) as N8nWorkflowJson;
    const nodeNames = new Set(workflow.nodes.map((n) => n.name));

    const expectedNodes = [
      "Webhook Trigger (RevOps Order Sync)",
      "Normalize, Validate & Idempotency Key",
      "Is Payload Valid?",
      "Format Quarantine Alert",
      "Respond 422 (Quarantined)",
      "HubSpot Contact & Deal Upsert (Retry-Protected)",
      "Airtable Ops Sync (Retry-Protected)",
      "Slack Revenue Alert",
      "Respond 200 OK (Synced)",
    ];

    for (const expected of expectedNodes) {
      assert.ok(nodeNames.has(expected), `Missing expected n8n node: ${expected}`);
    }

    for (const [source, conn] of Object.entries(workflow.connections)) {
      assert.ok(nodeNames.has(source), `Connection source not found in nodes: ${source}`);
      for (const branch of conn.main ?? []) {
        for (const target of branch) {
          assert.ok(nodeNames.has(target.node), `Connection target not found in nodes: ${target.node}`);
        }
      }
    }

    const retryNodes = workflow.nodes.filter((n) => n.type === "n8n-nodes-base.httpRequest");
    assert.ok(retryNodes.length >= 3, "Expected at least 3 HTTP Request nodes");
    for (const node of retryNodes) {
      assert.equal(node.retryOnFail, true, `${node.name} must have retryOnFail=true`);
      assert.ok((node.maxTries ?? 0) >= 3, `${node.name} must have maxTries >= 3`);
    }
  });

  test("n8n/02_global_error_handler.json has Error Trigger, Slack Block Kit formatter, and valid connections", async () => {
    const raw = await readFile(
      resolve(ROOT_DIR, "n8n", "02_global_error_handler.json"),
      "utf8",
    );
    const workflow = JSON.parse(raw) as N8nWorkflowJson;
    const nodeNames = new Set(workflow.nodes.map((n) => n.name));

    assert.ok(nodeNames.has("Error Trigger"), "Missing Error Trigger node");
    assert.ok(nodeNames.has("Format Slack Block Kit Alert"), "Missing Slack formatter node");
    assert.ok(nodeNames.has("Send Slack Ops Alert (Retry-Protected)"), "Missing Slack webhook node");

    for (const [source, conn] of Object.entries(workflow.connections)) {
      assert.ok(nodeNames.has(source), `Connection source not found in nodes: ${source}`);
      for (const branch of conn.main ?? []) {
        for (const target of branch) {
          assert.ok(nodeNames.has(target.node), `Connection target not found in nodes: ${target.node}`);
        }
      }
    }
  });

  test("infra/docker-compose.yml defines postgres, redis, n8n-main, n8n-worker, and caddy services", async () => {
    const composeContent = await readFile(
      resolve(ROOT_DIR, "infra", "docker-compose.yml"),
      "utf8",
    );

    const requiredServices = ["postgres:", "redis:", "n8n-main:", "n8n-worker:", "caddy:"];
    for (const service of requiredServices) {
      assert.ok(
        composeContent.includes(`\n  ${service}`),
        `docker-compose.yml is missing service definition: ${service}`,
      );
    }

    assert.ok(composeContent.includes("EXECUTIONS_MODE: queue"), "Queue mode must be enabled");
    assert.ok(composeContent.includes("N8N_ENCRYPTION_KEY:"), "Encryption key env var must be wired");
    assert.ok(composeContent.includes("postgres:16-alpine"), "Expected postgres:16-alpine image");
    assert.ok(composeContent.includes("redis:7-alpine"), "Expected redis:7-alpine image");
    assert.ok(composeContent.includes("caddy:2-alpine"), "Expected caddy:2-alpine image");
  });
});
