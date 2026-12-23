# Zero-Downtime Cutover Runbook: Zapier to Self-Hosted n8n

Step-by-step runbook for moving a multi-step Zapier workflow onto self-hosted n8n (queue mode) without dropping webhooks or breaking CRM records.

## Ground rules

1. **Test before switching traffic**: Run shadow-mode parity checks across clean and messy payloads before changing any live webhook URL.
2. **Idempotency first**: Deterministic keys (`idem_<16-hex>`) stop webhook retries or brief overlap windows from creating duplicate CRM deals or double Slack alerts.
3. **Pause, never delete**: On cutover day, pause the old Zap instead of deleting it. Keep it as a fallback for 14 days in case an upstream vendor changes a payload field unexpectedly.
4. **Client owns the stack**: The VPS, domain, Postgres database, and `N8N_ENCRYPTION_KEY` live in the client's account.

---

## Phase 1: Zapier Audit & Task-Burn Inventory

**Goal:** Establish an exact baseline of Zapier task consumption, hidden failure modes, and webhook entry points before writing a single n8n node.

### 1.1 Export & Catalog Target Zaps
- Export the target Zap blueprint (reference example: `legacy-zapier/zapier_12_step_blueprint.json`).
- Document every step that consumes billable Zapier tasks:
  - Triggers (webhook, polling)
  - Hidden task-burners: **Formatter by Zapier** (text/number/date transforms), **Filter**, **Paths**, **Lookup** steps, and **Delay** steps.
  - Downstream writes (CRM Upsert, Billing/Invoice creation, Slack/Email notifications).
- Record current monthly Zapier spend and task volume, then calculate projected savings and payback period using `src/roi-calculator.ts` (`node scripts/run-parity-demo.ts`).

### 1.2 Audit Historical Failure Modes
Review the last 30 days of Zapier Task History and log:
- **Schema crashes:** `null` company names, missing phone fields, or formatted currency strings (`"$3,450.00"`) that break Zapier Formatter steps.
- **Duplicate records:** Upstream webhook retries (e.g., Stripe/Shopify/Typeform) that trigger duplicate CRM deals because Zapier lacks native idempotency keys.
- **Rate-limit drops:** HTTP `429 Too Many Requests` or `502/503` transient errors where Zapier stops the run instead of applying controlled exponential backoff.

### 1.3 Credential & Webhook Inventory
- List every upstream webhook producer (Stripe, Shopify, HubSpot, Webflow, etc.) and confirm who has admin access to update the destination URL.
- Generate dedicated API tokens/OAuth apps for n8n (do not reuse personal employee tokens).

**Phase 1 Exit Gate:** Signed-off inventory sheet + agreed target webhook cutover window.

---

## Phase 2: Parallel Build in Client n8n + Shadow-Mode Wiring

**Goal:** Stand up the client's production n8n stack and run the migrated workflow in parallel without impacting live Zapier operations.

### 2.1 Provision Self-Hosted n8n Stack ($20–$40/mo VPS)
1. Provision a 4 vCPU / 8 GB RAM Ubuntu LTS VPS (e.g., Hetzner CPX31 or DigitalOcean Droplet) with Docker Engine + Docker Compose v2.
2. Point DNS `A` record for `N8N_DOMAIN` (e.g., `n8n.clientdomain.com`) to the VPS IP and allow inbound TCP ports `80` and `443` only (restrict SSH to admin IPs).
3. Configure `infra/.env` from `infra/.env.example`:
   - Generate `N8N_ENCRYPTION_KEY` via `openssl rand -hex 32` and immediately store a copy in the client's password manager.
   - Set strong random passwords for `POSTGRES_PASSWORD` and `REDIS_PASSWORD`.
   - Configure `SLACK_ALERT_WEBHOOK_URL` for real-time failure alerting.
4. Launch the queue-mode stack:
   ```bash
   cd infra
   docker compose up -d
   docker compose ps
   ```
5. Verify all 5 services (`postgres`, `redis`, `n8n-main`, `n8n-worker`, `caddy`) report `healthy` / `running`, and confirm automatic HTTPS is active at `https://<N8N_DOMAIN>/healthz`.
6. Install the daily PostgreSQL backup cron job (`infra/backup-postgres.sh`) with 14-day retention and optional S3/R2 offsite sync, then run it once manually to verify `gzip -t` passes.

### 2.2 Import & Wire Workflows
1. Import `n8n/02_global_error_handler.json`, bind `SLACK_ALERT_WEBHOOK_URL`, and assign it as the **Error Workflow** in n8n settings.
2. Import `n8n/01_migrated_revenue_ops_pipeline.json` and bind the dedicated production credentials.
3. **Shadow-Mode Wiring:**
   - Option A (Preferred): Configure the upstream platform (or a lightweight webhook fan-out) to send copies of live events to a staging/shadow webhook path in n8n pointing at sandbox CRM/Slack destinations.
   - Option B (When upstream only allows 1 webhook URL): Replay 25–50 anonymized production payloads from the last 14 days through the n8n webhook endpoint and compare outputs side-by-side.

**Phase 2 Exit Gate:** Stack healthy, backups verified, Global Error Handler tested with a synthetic error alert, and Shadow-Mode executions completing with zero uncaught exceptions.

---

## Phase 3: Automated Parity Verification

**Goal:** Verify that n8n matches Zapier on every valid field and handles edge cases cleanly before switching live traffic.

### 3.1 Execute Automated Parity Suite
Run the test suite and CLI parity report:
```bash
node --test tests/migration.test.ts
node scripts/run-parity-demo.ts
```

### 3.2 Mandatory Edge-Case Verification Matrix (5 Scenarios)

| # | Scenario | Input Characteristics | Legacy Zapier Behavior | Migrated n8n Behavior | Pass Criteria |
|---|----------|-----------------------|------------------------|-----------------------|---------------|
| 1 | **Clean Order Webhook** | Standard valid JSON payload | 12 tasks burned, `200` synced | **1 execution**, `200` synced | 100% field-for-field parity (`email`, `company`, `amount`, `dealName`) |
| 2 | **Messy Formatting & `null` Company** | Whitespace padding, uppercase email, `company: null`, currency `"$3,450.00"` | Crashes in Formatter/CRM step (data lost) | Sanitizes strings, defaults company safely, parses numeric `3450`, syncs `200` | Clean normalized payload, zero crashes |
| 3 | **Duplicate Webhook Replay** | Identical payload sent 2x (upstream retry) | Creates **duplicate CRM deal** & double Slack alert | Computes deterministic `idem_<16-hex>` key; returns `deduplicated: true` | Exactly 1 CRM record created |
| 4 | **Missing or Invalid Email** | Blank or malformed `email` field | Partial run burns tasks then fails mid-Zap | Validates at ingress; routes to `422 quarantined` + Slack alert | Zero corrupt CRM records, clear quarantine log |
| 5 | **Upstream `429` Rate Limit** | 2 consecutive `429` responses, 3rd succeeds | Drops record after immediate failure | Exponential backoff retry (up to 3 attempts) recovers on attempt 3 | Record synced cleanly with zero manual replay |

**Phase 3 Exit Gate:** 100% of unit/parity tests pass (`node --test tests/migration.test.ts` exits `0`) and client stakeholder signs off on the parity report.

---

## Phase 4: Zero-Downtime Cutover & Legacy Zap Pause

**Goal:** Switch live production traffic from Zapier to n8n in under 5 minutes with zero dropped events.

### 4.1 Pre-Cutover Checklist (T-15 Minutes)
- [ ] Confirm `n8n/01_migrated_revenue_ops_pipeline.json` is toggled **Active** and pointing to **production** CRM/billing/Slack credentials (not sandbox).
- [ ] Confirm `n8n/02_global_error_handler.json` is **Active** and posting to the live `#ops-alerts` Slack channel.
- [ ] Confirm `docker compose ps` shows all 5 containers healthy with >40% free RAM and >50% free disk.
- [ ] Open two terminal/browser views side-by-side: Zapier Task History and n8n Executions Log.

### 4.2 Cutover Sequence (T-0)
1. **Update Upstream Webhook URL:** Replace the legacy `hooks.zapier.com/hooks/catch/...` URL with `https://<N8N_DOMAIN>/webhook/<production-path>`.
2. **Pause (DO NOT DELETE) Legacy Zap:** Immediately toggle the legacy Zapier Zap to **OFF / Paused**.
   - *Why pause instead of delete?* If an unexpected upstream schema change occurs during the first 7 days, you can re-enable the legacy Zap in 10 seconds without rebuilding field mappings.
3. **Live Smoke Test:** Trigger 1 controlled production test event (or wait for the next live customer webhook) and verify:
   - HTTP `200` returned to the upstream sender within `< 2s`.
   - Exact 1 execution recorded in n8n Executions Log.
   - Downstream CRM deal + Slack notification match expected production format.
   - Replay the exact same test webhook once to verify live `deduplicated: true` protection.

**Phase 4 Exit Gate:** First 3 live production webhooks processed cleanly in n8n with zero errors and legacy Zap confirmed paused.

---

## Phase 5: 7-Day Monitoring, Rollback Trigger Criteria & Handover Loom

**Goal:** Guarantee stability over a full business cycle, establish objective rollback guardrails, and transfer full operational ownership to the client.

### 5.1 7-Day Post-Cutover Monitoring Schedule

| Window | Owner | Verification Checks |
|--------|-------|---------------------|
| **Day 1 (Hours 1–24)** | Migration Engineer | Check n8n Executions every 4 hours; verify 0 unhandled errors; reconcile n8n synced count vs. upstream webhook log count (must match 100%). |
| **Day 2–3** | Migration Engineer | Verify nightly Postgres backup ran (`ls -lh /var/backups/n8n-postgres`), check Redis memory & Postgres disk usage (`df -h`), audit any `422 quarantined` payloads with Ops. |
| **Day 4–6** | Shared (Engineer + Client Ops) | Spot-check 10 random CRM records for field accuracy; confirm Slack alert channel remains quiet (or only expected validation quarantines). |
| **Day 7** | Shared Sign-Off | Final 7-day reconciliation report: total executions processed, Zapier tasks saved, uptime %, and formal sign-off. |
| **Day 14 (Post-Stabilization)** | Client Ops | Archive/export legacy Zapier blueprint, delete paused Zap, and **downgrade or cancel Zapier billing tier** to lock in monthly savings. |

### 5.2 Rollback Trigger Criteria & 3-Minute Rollback SOP
Execute an immediate rollback if **any** of the following triggers occur:
- **Error Rate Spike:** `> 2%` of live webhooks fail with unhandled `5xx` errors over any 15-minute window.
- **Data Integrity Defect:** Any field mapping corruption (wrong currency amount, broken email, missing required CRM property) reaches production.
- **Infrastructure Outage:** VPS/Caddy/Postgres unavailability lasting `> 5 minutes` that cannot be resolved via `docker compose restart`.

**3-Minute Rollback Procedure:**
1. Toggle the paused legacy Zapier Zap back to **ON**.
2. Revert the upstream webhook URL back to the saved `hooks.zapier.com/hooks/catch/...` endpoint.
3. Pause the n8n workflow to prevent split-brain processing.
4. Export any failed n8n execution payloads from the last 15 minutes and replay them into Zapier (or directly into the CRM) so **zero customer events are lost**.
5. Perform root-cause analysis in staging and re-run Phase 3 parity tests before scheduling a second cutover.

### 5.3 Client Handover Loom & Documentation Package
Deliver a concise **8–12 minute Handover Loom** covering:
1. **Architecture Walkthrough:** How Caddy, `n8n-main`, `n8n-worker`, Redis, and Postgres fit together in `infra/docker-compose.yml`.
2. **Workflow Walkthrough:** Tracing a live execution in `n8n/01_migrated_revenue_ops_pipeline.json` (sanitization, `idem_*` deduplication, `429` retry, and `422` quarantine).
3. **Alerting & Recovery:** How to read a Slack alert from `n8n/02_global_error_handler.json` and click "Retry Execution" in n8n UI.
4. **Maintenance & Backups:** Where `N8N_ENCRYPTION_KEY` is stored, how `infra/backup-postgres.sh` runs nightly, and how to safely update n8n (`docker compose pull && docker compose up -d` after taking a fresh backup).
