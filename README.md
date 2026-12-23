# Zapier to n8n Migration

Reference repo for moving a 12-step Zapier order-sync workflow onto self-hosted n8n (queue mode) without dropping webhooks or breaking downstream CRM records.

Walkthrough video: https://youtu.be/rKS-n-lX3k8  
Live sandbox: https://valerian-automation-portfolio.vercel.app

## Why move off Zapier

Zapier bills per action step, not per workflow run. A 12-step order workflow (webhook, 4 formatters, filter, HubSpot contact/deal/line items, Airtable, Slack, fallback email) burns 12 tasks every time an order comes in. At 5,000 orders/month, that single Zap uses 60,000 tasks/month (~$733/mo on Zapier), and still breaks on `null` company fields, formatted currency strings like `"$3,450.00"`, duplicate retries, or HubSpot `429` rate limits.

Rebuilding the same workflow in n8n collapses the 4 Formatter steps into one JS Code node, counts as 1 execution per order (or $0/execution on a $25/mo VPS), and adds proper deduplication, validation, and retry backoff.

## Before vs. after

```mermaid
flowchart LR
    subgraph BEFORE["Legacy Zapier (12 tasks / order)"]
        direction LR
        Z1["1. Webhook Trigger"] --> Z2["2-5. 4x Formatter Steps"]
        Z2 --> Z6["6. Filter Gate"]
        Z6 --> Z7["7-9. HubSpot Contact, Deal & Line Items"]
        Z7 --> Z10["10. Airtable Log"]
        Z10 --> Z11["11-12. Slack & Email"]
    end

    subgraph AFTER["Migrated n8n (1 execution / order)"]
        direction LR
        N1["Webhook Trigger (POST /revops-order-sync)"] --> N2["Normalize, Validate & Idempotency Key (Code)"]
        N2 --> N3{"Valid?"}
        N3 -->|No| N4["Quarantine Alert -> Respond 422"]
        N3 -->|Yes| N5["HubSpot Upsert (3x retry + X-Idempotency-Key)"]
        N5 --> N6["Airtable Sync (3x retry)"]
        N6 --> N7["Slack Alert -> Respond 200"]
        ERR["02_global_error_handler.json (Error Trigger -> Slack)"] -.-> N5
    end
```

## Cost comparison

Numbers below come from `src/roi-calculator.ts` assuming a 12-step Zap and a $1,000 one-time migration cost:

| Monthly volume | Zapier cost | n8n setup | n8n cost | Annual savings | Payback |
|---|---:|---|---:|---:|---:|
| 5,000 runs (60k tasks) | $733.50/mo | Self-hosted VPS | $25/mo | $8,502/yr (96.6%) | 6.1 wks |
| 5,000 runs (60k tasks) | $733.50/mo | n8n Cloud | $50/mo | $8,202/yr (93.2%) | 6.3 wks |
| 15,000 runs (180k tasks) | $1,199.00/mo | Self-hosted VPS | $25/mo | $14,088/yr (97.9%) | 3.7 wks |
| 15,000 runs (180k tasks) | $1,199.00/mo | n8n Cloud | $120/mo | $12,948/yr (90.0%) | 4.0 wks |
| 50,000 runs (600k tasks) | $2,999.00/mo | Self-hosted VPS | $25/mo | $35,688/yr (99.2%) | 1.5 wks |
| 50,000 runs (600k tasks) | $2,999.00/mo | n8n Cloud | $120/mo | $34,548/yr (96.0%) | 1.5 wks |

## Shadow-run test scenarios

Before cutting over live traffic, both the legacy Zapier behavior and the migrated n8n logic are run side-by-side in `src/parity-engine.ts` and verified in `tests/migration.test.ts`:

| Scenario | Legacy 12-step Zapier | Migrated 1-run n8n |
|---|---|---|
| 1. Clean order webhook | `200 synced` (12 tasks) | `200 synced` (1 execution, 100% field parity) |
| 2. `null` company + `"$3,450.00"` | `500 crashed` at Formatter step | `200 synced` (`Unknown Company`, `3450`) |
| 3. Duplicate webhook replay | `200 duplicate_created` (2nd CRM deal) | `200 deduplicated` (same `idem_<16-hex>` key) |
| 4. Missing or invalid email | `500 crashed` after burning tasks | `422 quarantined` with error list |
| 5. Upstream `429` burst (2 fails, 3rd OK) | `429 dropped_rate_limit` | `200 synced` on attempt 3 with backoff |

## Running locally

Needs Node.js 22+ (uses native TypeScript execution and `node:test`, no npm install required):

```bash
# Run all 15 tests (ROI math, 5 parity scenarios, workflow JSON & compose checks)
node --test tests/migration.test.ts

# Print the parity table and 3-tier cost breakdown
node scripts/run-parity-demo.ts
```

## Repo layout

- `legacy-zapier/zapier_12_step_blueprint.json` - reference 12-step Zap blueprint being replaced
- `n8n/01_migrated_revenue_ops_pipeline.json` - consolidated n8n workflow (importable JSON)
- `n8n/02_global_error_handler.json` - `Error Trigger` workflow that posts failures to Slack
- `src/roi-calculator.ts` - pure TS cost and payback calculator
- `src/parity-engine.ts` - shadow-run comparator for Zapier vs. n8n edge cases
- `scripts/run-parity-demo.ts` - CLI runner for the parity + savings report
- `tests/migration.test.ts` - automated test suite
- `infra/` - Docker Compose stack (`postgres:16-alpine`, `redis:7-alpine`, `n8n-main`, `n8n-worker`, `caddy:2-alpine`), `.env.example`, `Caddyfile`, and nightly Postgres backup script (`backup-postgres.sh`)
- `docs/ZERO_DOWNTIME_CUTOVER_RUNBOOK.md` - 5-phase migration and rollback runbook

## Self-hosted stack notes (`infra/`)

The Compose setup in `infra/docker-compose.yml` is built for a ~$25/mo VPS (4 vCPU / 8 GB RAM, e.g. Hetzner CPX31).

1. Copy `infra/.env.example` to `infra/.env`.
2. Generate `N8N_ENCRYPTION_KEY` (`openssl rand -hex 32`) and save a backup somewhere safe. Losing this key breaks stored credentials in Postgres.
3. Point your DNS `A` record to the VPS and run `docker compose up -d` inside `infra/`. Caddy handles HTTPS automatically.
4. Schedule `infra/backup-postgres.sh` on cron for nightly gzipped dumps with 14-day retention.
