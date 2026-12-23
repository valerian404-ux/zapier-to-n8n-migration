import { createHash } from "node:crypto";

export interface RawOrderWebhook {
  orderId?: string | number | null;
  email?: string | null;
  customerName?: string | null;
  company?: string | null;
  phone?: string | null;
  amount?: string | number | null;
  currency?: string | null;
  dealName?: string | null;
  source?: string | null;
  createdAt?: string | null;
  [key: string]: unknown;
}

export interface NormalizedOrder {
  orderId: string | null;
  email: string;
  customerName: string;
  company: string;
  phone: string | null;
  amountUsd: number;
  currency: string;
  dealName: string;
  source: string;
  createdAt: string;
}

export interface LegacyZapierState {
  seenOrders: string[];
  failUpstreamCount?: number;
}

export interface LegacyZapierResult {
  ok: boolean;
  status: "synced" | "duplicate_created" | "crashed" | "dropped_rate_limit";
  httpStatus: number;
  tasksConsumed: number;
  dealId: string | null;
  duplicateCreated: boolean;
  normalized: NormalizedOrder | null;
  error?: string;
  failedAtStep?: number;
}

export interface MigratedN8nState {
  idempotencyKeys: Set<string>;
  upstreamFailuresRemaining?: number;
  baseBackoffMs?: number;
}

export interface MigratedN8nResult {
  ok: boolean;
  status: "synced" | "deduplicated" | "quarantined" | "failed";
  httpStatus: number;
  executionsConsumed: number;
  idempotencyKey: string | null;
  deduplicated: boolean;
  attempts: number;
  dealId: string | null;
  normalized: NormalizedOrder | null;
  errors?: string[];
}

export interface FieldParityDiff {
  field: keyof NormalizedOrder;
  legacyValue: unknown;
  n8nValue: unknown;
}

export interface ParityComparison {
  scenario?: string;
  legacy: LegacyZapierResult;
  n8n: MigratedN8nResult;
  fieldParity: boolean;
  fieldDiffs: FieldParityDiff[];
  tasksBefore: number;
  executionsAfter: number;
  taskSavings: number;
  reliabilityDelta: string;
}

export interface CompareParityOptions {
  scenario?: string;
  legacyState?: LegacyZapierState;
  n8nState?: MigratedN8nState;
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const NORMALIZED_ORDER_FIELDS: readonly (keyof NormalizedOrder)[] = [
  "orderId",
  "email",
  "customerName",
  "company",
  "phone",
  "amountUsd",
  "currency",
  "dealName",
  "source",
  "createdAt",
];

function collapseWhitespace(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function normalizePhone(rawPhone: unknown): string | null {
  if (rawPhone === null || rawPhone === undefined) {
    return null;
  }
  const str = String(rawPhone).trim();
  if (str.length === 0) {
    return null;
  }
  const hasLeadingPlus = str.startsWith("+");
  const digits = str.replace(/\D/g, "");
  if (digits.length === 0) {
    return null;
  }
  return hasLeadingPlus ? `+${digits}` : digits;
}

function parseCurrencyAmountSafely(rawAmount: unknown): number | null {
  if (typeof rawAmount === "number") {
    return Number.isFinite(rawAmount) && rawAmount >= 0
      ? Math.round(rawAmount * 100) / 100
      : null;
  }
  if (typeof rawAmount === "string") {
    const cleaned = rawAmount
      .trim()
      .replace(/[^\d.,-]/g, "")
      .replace(/,/g, "");
    if (cleaned.length === 0) {
      return null;
    }
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) && parsed >= 0
      ? Math.round(parsed * 100) / 100
      : null;
  }
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// Deterministic idempotency key (idem_<16-hex>) from email + orderId (or dealName).
export function computeIdempotencyKey(order: NormalizedOrder): string {
  const email = order.email.trim().toLowerCase();
  const discriminator =
    order.orderId && order.orderId.trim().length > 0
      ? order.orderId.trim().toLowerCase()
      : order.dealName.trim().toLowerCase();

  const digest = createHash("sha256")
    .update(`${email}|${discriminator}`, "utf8")
    .digest("hex");

  return `idem_${digest.slice(0, 16)}`;
}

// Simulates the legacy 12-step Zapier flow (crashes on null company or "$3,450.00",
// duplicates deals on replay, and drops records on 429 rate limits).
export function runLegacyZapierSimulation(
  raw: RawOrderWebhook,
  state: LegacyZapierState,
): LegacyZapierResult {
  // Step 1: Catch Webhook (1 task)
  // Step 2: Formatter - Lowercase Email (2 tasks)
  if (typeof raw.email !== "string" || raw.email.trim().length === 0) {
    return {
      ok: false,
      status: "crashed",
      httpStatus: 500,
      tasksConsumed: 2,
      dealId: null,
      duplicateCreated: false,
      normalized: null,
      failedAtStep: 2,
      error: "Zapier Step 2 (Formatter): Missing or non-string email field",
    };
  }
  const email = raw.email.trim().toLowerCase();
  if (!EMAIL_REGEX.test(email)) {
    return {
      ok: false,
      status: "crashed",
      httpStatus: 500,
      tasksConsumed: 2,
      dealId: null,
      duplicateCreated: false,
      normalized: null,
      failedAtStep: 2,
      error: `Zapier Step 2 (Formatter): Invalid email format "${email}"`,
    };
  }

  // Step 3: Formatter - Normalize Company (3 tasks) - crashes on null/missing company
  if (raw.company === null || raw.company === undefined || typeof raw.company !== "string") {
    return {
      ok: false,
      status: "crashed",
      httpStatus: 500,
      tasksConsumed: 3,
      dealId: null,
      duplicateCreated: false,
      normalized: null,
      failedAtStep: 3,
      error: "Zapier Step 3 (Formatter): TypeError - Cannot read properties of null (reading 'trim') on company",
    };
  }
  const company = collapseWhitespace(raw.company);
  if (company.length === 0) {
    return {
      ok: false,
      status: "crashed",
      httpStatus: 500,
      tasksConsumed: 3,
      dealId: null,
      duplicateCreated: false,
      normalized: null,
      failedAtStep: 3,
      error: "Zapier Step 3 (Formatter): Required field 'company' resolved to empty string",
    };
  }

  // Step 4: Formatter - Parse Numeric Amount (4 tasks) - crashes on currency strings like "$3,450.00"
  if (raw.amount === null || raw.amount === undefined) {
    return {
      ok: false,
      status: "crashed",
      httpStatus: 500,
      tasksConsumed: 4,
      dealId: null,
      duplicateCreated: false,
      normalized: null,
      failedAtStep: 4,
      error: "Zapier Step 4 (Currency Parse): Amount is null or undefined",
    };
  }
  const naiveAmount = Number(raw.amount);
  if (!Number.isFinite(naiveAmount) || naiveAmount < 0) {
    return {
      ok: false,
      status: "crashed",
      httpStatus: 500,
      tasksConsumed: 4,
      dealId: null,
      duplicateCreated: false,
      normalized: null,
      failedAtStep: 4,
      error: `Zapier Step 4 (Currency Parse): NaN from malformed currency string "${String(raw.amount)}"`,
    };
  }

  // Steps 5-8: Formatter (Name, Phone), Lookup, Deal Payload Assembly (8 tasks)
  const orderId =
    raw.orderId !== null && raw.orderId !== undefined && String(raw.orderId).trim().length > 0
      ? String(raw.orderId).trim()
      : null;
  const customerName =
    typeof raw.customerName === "string" && raw.customerName.trim().length > 0
      ? collapseWhitespace(raw.customerName)
      : "Unknown Customer";
  const phone = normalizePhone(raw.phone);
  const currency =
    typeof raw.currency === "string" && raw.currency.trim().length > 0
      ? raw.currency.trim().toUpperCase()
      : "USD";
  const dealName =
    typeof raw.dealName === "string" && raw.dealName.trim().length > 0
      ? collapseWhitespace(raw.dealName)
      : `${company} - ${orderId ?? customerName}`;
  const source =
    typeof raw.source === "string" && raw.source.trim().length > 0
      ? raw.source.trim().toLowerCase()
      : "webhook";
  const createdAt =
    typeof raw.createdAt === "string" && raw.createdAt.trim().length > 0
      ? raw.createdAt.trim()
      : new Date().toISOString();

  const normalized: NormalizedOrder = {
    orderId,
    email,
    customerName,
    company,
    phone,
    amountUsd: Math.round(naiveAmount * 100) / 100,
    currency,
    dealName,
    source,
    createdAt,
  };

  // Step 9: CRM Create Deal - drops record on 429 rate limit (no retry backoff)
  if ((state.failUpstreamCount ?? 0) > 0) {
    state.failUpstreamCount = (state.failUpstreamCount ?? 0) - 1;
    return {
      ok: false,
      status: "dropped_rate_limit",
      httpStatus: 429,
      tasksConsumed: 9,
      dealId: null,
      duplicateCreated: false,
      normalized: null,
      failedAtStep: 9,
      error: "Zapier Step 9 (CRM Create Deal): 429 Too Many Requests - record dropped",
    };
  }

  // Steps 10-12: Update Sheet, Notify Slack, Tag Contact (12 tasks total).
  // No idempotency check, so replays create duplicate CRM deals.
  const orderFingerprint = `${email}|${orderId ?? dealName}`;
  const duplicateCreated = state.seenOrders.includes(orderFingerprint);
  state.seenOrders.push(orderFingerprint);
  const dealId = `zap_deal_${state.seenOrders.length}`;

  return {
    ok: true,
    status: duplicateCreated ? "duplicate_created" : "synced",
    httpStatus: 200,
    tasksConsumed: 12,
    dealId,
    duplicateCreated,
    normalized,
  };
}

// Consolidated 1-execution n8n workflow: safe sanitization, 422 quarantine,
// idem_* deduplication, and 3-attempt backoff on upstream 429s.
export async function runMigratedN8nLogic(
  raw: RawOrderWebhook,
  state: MigratedN8nState,
): Promise<MigratedN8nResult> {
  const errors: string[] = [];

  const rawEmail = typeof raw.email === "string" ? raw.email.trim().toLowerCase() : "";
  if (rawEmail.length === 0 || !EMAIL_REGEX.test(rawEmail)) {
    errors.push("Missing or invalid required field: email");
  }

  const parsedAmount = parseCurrencyAmountSafely(raw.amount);
  if (parsedAmount === null) {
    errors.push("Missing or invalid required field: amount");
  }

  if (errors.length > 0) {
    return {
      ok: false,
      status: "quarantined",
      httpStatus: 422,
      executionsConsumed: 1,
      idempotencyKey: null,
      deduplicated: false,
      attempts: 0,
      dealId: null,
      normalized: null,
      errors,
    };
  }

  const orderId =
    raw.orderId !== null && raw.orderId !== undefined && String(raw.orderId).trim().length > 0
      ? String(raw.orderId).trim()
      : null;
  const customerName =
    typeof raw.customerName === "string" && raw.customerName.trim().length > 0
      ? collapseWhitespace(raw.customerName)
      : "Unknown Customer";
  const company =
    typeof raw.company === "string" && raw.company.trim().length > 0
      ? collapseWhitespace(raw.company)
      : "Unknown Company";
  const phone = normalizePhone(raw.phone);
  const currency =
    typeof raw.currency === "string" && raw.currency.trim().length > 0
      ? raw.currency.trim().toUpperCase()
      : "USD";
  const dealName =
    typeof raw.dealName === "string" && raw.dealName.trim().length > 0
      ? collapseWhitespace(raw.dealName)
      : `${company} - ${orderId ?? customerName}`;
  const source =
    typeof raw.source === "string" && raw.source.trim().length > 0
      ? raw.source.trim().toLowerCase()
      : "webhook";
  const createdAt =
    typeof raw.createdAt === "string" && raw.createdAt.trim().length > 0
      ? raw.createdAt.trim()
      : new Date().toISOString();

  const normalized: NormalizedOrder = {
    orderId,
    email: rawEmail,
    customerName,
    company,
    phone,
    amountUsd: parsedAmount!,
    currency,
    dealName,
    source,
    createdAt,
  };

  const idempotencyKey = computeIdempotencyKey(normalized);
  const dealId = `crm_${idempotencyKey}`;

  if (state.idempotencyKeys.has(idempotencyKey)) {
    return {
      ok: true,
      status: "deduplicated",
      httpStatus: 200,
      executionsConsumed: 1,
      idempotencyKey,
      deduplicated: true,
      attempts: 0,
      dealId,
      normalized,
    };
  }

  const maxAttempts = 3;
  const baseBackoffMs = state.baseBackoffMs ?? 10;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if ((state.upstreamFailuresRemaining ?? 0) > 0) {
      state.upstreamFailuresRemaining = (state.upstreamFailuresRemaining ?? 0) - 1;
      if (attempt < maxAttempts) {
        const delayMs = baseBackoffMs * 2 ** (attempt - 1);
        await sleep(delayMs);
        continue;
      }
      return {
        ok: false,
        status: "failed",
        httpStatus: 429,
        executionsConsumed: 1,
        idempotencyKey,
        deduplicated: false,
        attempts: attempt,
        dealId: null,
        normalized,
        errors: [`Upstream CRM returned 429 Too Many Requests after ${maxAttempts} attempts`],
      };
    }

    state.idempotencyKeys.add(idempotencyKey);
    return {
      ok: true,
      status: "synced",
      httpStatus: 200,
      executionsConsumed: 1,
      idempotencyKey,
      deduplicated: false,
      attempts: attempt,
      dealId,
      normalized,
    };
  }

  // Unreachable safeguard for TypeScript control-flow exhaustiveness
  return {
    ok: false,
    status: "failed",
    httpStatus: 500,
    executionsConsumed: 1,
    idempotencyKey,
    deduplicated: false,
    attempts: maxAttempts,
    dealId: null,
    normalized,
    errors: ["Unexpected retry loop termination"],
  };
}

function summarizeReliabilityDelta(
  legacy: LegacyZapierResult,
  n8n: MigratedN8nResult,
  fieldParity: boolean,
): string {
  if (legacy.status === "synced" && n8n.status === "synced" && fieldParity) {
    return `100% field parity (${legacy.tasksConsumed} tasks -> ${n8n.executionsConsumed} execution)`;
  }
  if (legacy.status === "crashed" && n8n.status === "synced") {
    return "n8n sanitized messy payload and synced 200 (Zapier crashed)";
  }
  if (legacy.status === "duplicate_created" && n8n.status === "deduplicated") {
    return "n8n blocked duplicate CRM deal via idempotency key (Zapier created duplicate)";
  }
  if (n8n.status === "quarantined") {
    return "n8n quarantined invalid payload cleanly with HTTP 422 (Zapier crashed 500)";
  }
  if (legacy.status === "dropped_rate_limit" && n8n.status === "synced") {
    return `n8n recovered from 429 rate limit on attempt ${n8n.attempts} (Zapier dropped order)`;
  }
  return `legacy=${legacy.status} (${legacy.httpStatus}) vs n8n=${n8n.status} (${n8n.httpStatus})`;
}

// Runs the same payload through both legacy Zapier and migrated n8n and returns field diffs + billing delta.
export async function compareParity(
  raw: RawOrderWebhook,
  opts?: CompareParityOptions,
): Promise<ParityComparison> {
  const legacyState: LegacyZapierState = opts?.legacyState ?? { seenOrders: [] };
  const n8nState: MigratedN8nState = opts?.n8nState ?? { idempotencyKeys: new Set<string>() };

  // Ensure both engines evaluate the exact same timestamp if raw.createdAt is omitted
  const payload: RawOrderWebhook =
    typeof raw.createdAt === "string" && raw.createdAt.trim().length > 0
      ? raw
      : { ...raw, createdAt: new Date().toISOString() };

  const legacy = runLegacyZapierSimulation(payload, legacyState);
  const n8n = await runMigratedN8nLogic(payload, n8nState);

  const fieldDiffs: FieldParityDiff[] = [];
  if (legacy.normalized && n8n.normalized) {
    for (const field of NORMALIZED_ORDER_FIELDS) {
      const legacyValue = legacy.normalized[field];
      const n8nValue = n8n.normalized[field];
      if (legacyValue !== n8nValue) {
        fieldDiffs.push({ field, legacyValue, n8nValue });
      }
    }
  }

  const fieldParity =
    legacy.normalized !== null &&
    n8n.normalized !== null &&
    fieldDiffs.length === 0;

  return {
    scenario: opts?.scenario,
    legacy,
    n8n,
    fieldParity,
    fieldDiffs,
    tasksBefore: legacy.tasksConsumed,
    executionsAfter: n8n.executionsConsumed,
    taskSavings: Math.max(0, legacy.tasksConsumed - n8n.executionsConsumed),
    reliabilityDelta: summarizeReliabilityDelta(legacy, n8n, fieldParity),
  };
}
