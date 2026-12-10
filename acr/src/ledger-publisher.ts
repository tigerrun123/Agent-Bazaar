/**
 * LedgerWebhookPublisher — implements ILedgerWebhookPublisher against ALP's local accounting API
 * (/workspace/ledger/alp, src/server.ts + src/service.ts):
 *
 *   POST {baseUrl}/v1/tools/record_economic_event
 *   Authorization: Bearer alp_<key>        (ALP's authenticate() accepts /^Bearer (alp_[A-Za-z0-9_-]{20,})$/)
 *   Content-Type: application/json
 *   body: the strict zod input of record_economic_event (unknown keys are rejected with HTTP 422)
 *   200 -> { ok: true, tool, result: { record: {record_id, ...}, attestation, idempotent_replay } }
 *   4xx/5xx -> { ok: false, error: { code, message, details } }
 *
 * Safety rules implemented here:
 *  - The destination must be loopback (127.0.0.1, localhost, [::1]) unless its exact hostname is listed in
 *    allowedExternalHosts (and then https is mandatory). Checked at construction; a bad URL throws.
 *  - The bearer token is NEVER hardcoded or read from the environment by this module. It is injected
 *    (string or provider function). It is validated for shape, redacted from every error string, and never returned.
 *  - Redirects are not followed (redirect: "error").
 *  - The HTTP transport is injected (default: globalThis.fetch), so tests run offline.
 *  - No on-chain action: the request never sets "attest".
 *
 * Contract notes (differences between ACR's event and ALP's schema, verified in service.ts):
 *  - ALP has NO "source_ref" field on record_economic_event (the schema is strict). The ACR source reference
 *    (job id + event type) travels as ALP "event_id" (== idempotency key, which ALP uses for de-duplication),
 *    in "memo", and inside the evidence content for real events.
 *  - ALP books one event from ONE agent's perspective (agent_id). This publisher is configured with ownAgentId and
 *    books the event from that agent's side; events that do not involve ownAgentId are not sent.
 *  - 'amount' is the gross price paid by the buyer; 'feeAmount' is the platform fee deducted from the seller's proceeds.
 *  - Real events need evidence in ALP (EVIDENCE_REQUIRED): a settlement without paymentEvidence is not sent.
 *
 * Supported ACR event types in v0.1: quote_accepted (match selected -> "hypothetical", settled=false) and
 * settlement_recorded (-> "real"). Others are not sent and say so. Refund/dispute accounting is not designed yet.
 */
import type {
  AcrLedgerEvent,
  DecimalString,
  ILedgerWebhookPublisher,
  LedgerPublishResult,
} from "../interfaces/matching.js";
import { cmpDecimal, isDecimalString, subDecimal, toScaled } from "./decimal.js";

export const ALP_RECORD_ECONOMIC_EVENT_PATH = "/v1/tools/record_economic_event";
export const DEFAULT_ALP_BASE_URL = "http://127.0.0.1:8787";
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);
const TOKEN_RE = /^alp_[A-Za-z0-9_-]{20,}$/;
const AGENT_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const ALP_AMOUNT_RE = /^\d{1,20}(\.\d{1,18})?$/;
const ALP_CURRENCY_RE = /^[A-Z]{3,10}$/;

export interface HttpResponseLike {
  readonly status: number;
  text(): Promise<string>;
}
export interface HttpRequestInit {
  method: "POST";
  headers: Record<string, string>;
  body: string;
  redirect: "error";
  signal?: AbortSignal;
}
/** Compatible with the global fetch. */
export type FetchLike = (url: string, init: HttpRequestInit) => Promise<HttpResponseLike>;

export interface LedgerPublisherConfig {
  /** ALP API base URL. Default http://127.0.0.1:8787 (ALP's default port). */
  baseUrl?: string;
  /** ALP API key ("alp_..."), or a provider called on every publish. Never read from env by this module. */
  token: string | (() => string | undefined);
  /** The ALP-registered agent whose books receive the events (ALP agent_id slug). */
  ownAgentId: string;
  fetch?: FetchLike;
  /** Exact hostnames allowed besides loopback (https required). Empty by default. */
  allowedExternalHosts?: readonly string[];
  /** Default 5000. */
  timeoutMs?: number;
  /** ALP account codes used only when explicit double-entry lines are needed (fee split). Defaults are ALP's own defaults. */
  cashAccountCode?: string;
  revenueAccountCode?: string;
  /** Required to book a fee split; no default is guessed. */
  feeExpenseAccountCode?: string;
}

/** Convenience for callers: pick the token out of an environment object THEY pass in (this module never touches process.env). */
export function tokenFromEnv(env: Readonly<Record<string, string | undefined>>, name = "ACR_ALP_TOKEN"): string | undefined {
  return env[name];
}

export type AlpEconomicEventPayload = {
  idempotency_key: string;
  event_id: string;
  event_time: string;
  agent_id: string;
  category: "service_revenue" | "payment_made";
  valuation_kind: "real" | "hypothetical";
  amount: string;
  currency: string;
  settled: boolean;
  counterparty: string;
  memo: string;
  evidence?: { items: Array<{ kind: string; media_type: string; content: Record<string, unknown> }> };
  lines?: Array<{ account_code: string; debit?: string; credit?: string; memo?: string }>;
};

export type MapResult = { ok: true; payload: AlpEconomicEventPayload } | { ok: false; reason: string };

export interface MappingConfig {
  ownAgentId: string;
  cashAccountCode?: string;
  revenueAccountCode?: string;
  feeExpenseAccountCode?: string;
}

/** Pure mapping from an ACR event to ALP's record_economic_event input. Never throws; returns a reason when it cannot map. */
export function mapAcrEventToAlp(event: AcrLedgerEvent, cfg: MappingConfig): MapResult {
  if (event.idempotencyKey.length < 8 || event.idempotencyKey.length > 200) {
    return { ok: false, reason: "idempotencyKey must be 8..200 characters (ALP limit)" };
  }
  if (!AGENT_ID_RE.test(cfg.ownAgentId)) return { ok: false, reason: "ownAgentId is not a valid ALP agent_id slug" };
  const isSeller = event.sellerAgentId === cfg.ownAgentId;
  const isBuyer = event.buyerAgentId === cfg.ownAgentId;
  if (isSeller && isBuyer) return { ok: false, reason: "ownAgentId is both buyer and seller; ambiguous perspective" };
  if (!isSeller && !isBuyer) return { ok: false, reason: "event does not involve ownAgentId " + cfg.ownAgentId };
  const counterparty = isSeller ? event.buyerAgentId : event.sellerAgentId;

  if (!ALP_AMOUNT_RE.test(event.amount) || !isDecimalString(event.amount)) return { ok: false, reason: "amount must be a positive decimal string with at most 18 decimals" };
  if (toScaled(event.amount) <= 0n) return { ok: false, reason: "amount must be > 0" };
  if (!ALP_CURRENCY_RE.test(event.currency)) return { ok: false, reason: "currency must be 3-10 upper-case letters" };
  const t = Date.parse(event.occurredAt);
  if (Number.isNaN(t)) return { ok: false, reason: "occurredAt is not a valid ISO 8601 timestamp" };

  let fee: DecimalString | undefined;
  if (event.feeAmount !== undefined) {
    if (!ALP_AMOUNT_RE.test(event.feeAmount) && event.feeAmount !== "0") return { ok: false, reason: "feeAmount must be a non-negative decimal string" };
    if (cmpDecimal(event.feeAmount, event.amount) > 0) return { ok: false, reason: "feeAmount exceeds amount" };
    if (toScaled(event.feeAmount) > 0n) fee = event.feeAmount;
  }

  const common = {
    idempotency_key: event.idempotencyKey,
    event_id: event.idempotencyKey,
    event_time: new Date(t).toISOString(),
    agent_id: cfg.ownAgentId,
    amount: event.amount,
    currency: event.currency,
    counterparty,
    memo: "ACR " + event.eventType + " job " + event.jobId,
  };

  if (event.eventType === "quote_accepted") {
    return {
      ok: true,
      payload: {
        ...common,
        category: isSeller ? "service_revenue" : "payment_made",
        valuation_kind: "hypothetical",
        settled: false,
      },
    };
  }

  if (event.eventType === "settlement_recorded") {
    if (!event.paymentEvidence || !event.paymentEvidence.chain || !event.paymentEvidence.txId) {
      return { ok: false, reason: "settlement_recorded needs paymentEvidence (chain, txId): ALP requires evidence for real events" };
    }
    const payload: AlpEconomicEventPayload = {
      ...common,
      category: isSeller ? "service_revenue" : "payment_made",
      valuation_kind: "real",
      settled: true,
      evidence: {
        items: [
          {
            kind: "acr.settlement",
            media_type: "application/json",
            content: {
              job_id: event.jobId,
              event_type: event.eventType,
              chain: event.paymentEvidence.chain,
              tx_id: event.paymentEvidence.txId,
              amount: event.amount,
              currency: event.currency,
              ...(event.feeAmount !== undefined ? { fee_amount: event.feeAmount } : {}),
              buyer_agent_id: event.buyerAgentId,
              seller_agent_id: event.sellerAgentId,
              ...(event.attestationUids && event.attestationUids.length > 0 ? { attestation_uids: event.attestationUids } : {}),
            },
          },
        ],
      },
    };
    if (isSeller && fee !== undefined) {
      if (!cfg.feeExpenseAccountCode) return { ok: false, reason: "feeAmount present but feeExpenseAccountCode is not configured" };
      const net = subDecimal(event.amount, fee);
      payload.lines = [
        { account_code: cfg.cashAccountCode ?? "1110", debit: net, memo: "net proceeds" },
        { account_code: cfg.feeExpenseAccountCode, debit: fee, memo: "platform fee" },
        { account_code: cfg.revenueAccountCode ?? "4200", credit: event.amount, memo: "gross service revenue" },
      ];
    }
    return { ok: true, payload };
  }

  return { ok: false, reason: "event_type " + event.eventType + " has no ledger mapping in v0.1 (not sent)" };
}

function checkBaseUrl(raw: string, allowedExternal: readonly string[]): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new RangeError("baseUrl is not a valid URL");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new RangeError("baseUrl must be http or https");
  if (u.username !== "" || u.password !== "") throw new RangeError("baseUrl must not contain credentials");
  if (u.search !== "" || u.hash !== "") throw new RangeError("baseUrl must not contain a query or fragment");
  const host = u.hostname.toLowerCase();
  const loopback = LOOPBACK_HOSTS.has(host);
  if (!loopback) {
    if (!allowedExternal.map((h) => h.toLowerCase()).includes(host)) {
      throw new RangeError("baseUrl host " + host + " is not loopback and not in allowedExternalHosts");
    }
    if (u.protocol !== "https:") throw new RangeError("non-loopback hosts require https");
  }
  return u.origin + u.pathname.replace(/\/+$/, "");
}

export class LedgerWebhookPublisher implements ILedgerWebhookPublisher {
  private readonly endpoint: string;
  private readonly doFetch: FetchLike;
  private readonly token: string | (() => string | undefined);
  private readonly cfg: LedgerPublisherConfig;
  private readonly timeoutMs: number;

  constructor(config: LedgerPublisherConfig) {
    this.cfg = config;
    this.endpoint = checkBaseUrl(config.baseUrl ?? DEFAULT_ALP_BASE_URL, config.allowedExternalHosts ?? []) + ALP_RECORD_ECONOMIC_EVENT_PATH;
    if (!AGENT_ID_RE.test(config.ownAgentId)) throw new RangeError("ownAgentId is not a valid ALP agent_id slug");
    if (typeof config.token === "string" && !TOKEN_RE.test(config.token)) throw new RangeError("token is not shaped like an ALP API key");
    this.token = config.token;
    const f = config.fetch ?? (globalThis as { fetch?: FetchLike }).fetch;
    if (typeof f !== "function") throw new Error("no fetch available; inject config.fetch");
    this.doFetch = f;
    this.timeoutMs = config.timeoutMs ?? 5000;
  }

  /** The exact URL requests are sent to (useful for logs and tests). */
  get url(): string {
    return this.endpoint;
  }

  async publish(event: AcrLedgerEvent): Promise<LedgerPublishResult> {
    const mapped = mapAcrEventToAlp(event, this.cfg);
    if (!mapped.ok) return { accepted: false, duplicate: false, error: "not_sent: " + mapped.reason };

    const token = typeof this.token === "function" ? this.token() : this.token;
    if (token === undefined || !TOKEN_RE.test(token)) {
      return { accepted: false, duplicate: false, error: "not_sent: missing or malformed ALP bearer token" };
    }
    const redact = (s: string): string => s.split(token).join("[redacted]").slice(0, 300);

    let res: HttpResponseLike;
    let bodyText: string;
    try {
      const init: HttpRequestInit = {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify(mapped.payload),
        redirect: "error",
      };
      if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") init.signal = AbortSignal.timeout(this.timeoutMs);
      res = await this.doFetch(this.endpoint, init);
      bodyText = await res.text();
    } catch (e) {
      return { accepted: false, duplicate: false, retryable: true, error: "network_error: " + redact(String((e as Error)?.message ?? e)) };
    }

    let json: unknown;
    try {
      json = bodyText === "" ? undefined : JSON.parse(bodyText);
    } catch {
      json = undefined;
    }
    const obj = (json && typeof json === "object" ? json : {}) as Record<string, unknown>;

    if (res.status >= 200 && res.status < 300) {
      const result = obj["result"] as Record<string, unknown> | undefined;
      const record = result?.["record"] as Record<string, unknown> | undefined;
      const recordId = record?.["record_id"];
      if (obj["ok"] === true && typeof recordId === "string") {
        return { accepted: true, duplicate: result?.["idempotent_replay"] === true, ledgerRecordId: recordId, httpStatus: res.status };
      }
      return { accepted: false, duplicate: false, httpStatus: res.status, error: "bad_response: HTTP " + res.status + " without result.record.record_id" };
    }

    const err = (obj["error"] ?? {}) as Record<string, unknown>;
    const code = typeof err["code"] === "string" ? err["code"] : "UNKNOWN";
    const message = typeof err["message"] === "string" ? err["message"] : "";
    if (res.status === 409 && code === "DUPLICATE_EVENT") {
      const details = err["details"] as Record<string, unknown> | undefined;
      const existing = details?.["existing_record_id"];
      return {
        accepted: true,
        duplicate: true,
        httpStatus: res.status,
        ...(typeof existing === "string" ? { ledgerRecordId: existing } : {}),
      };
    }
    return {
      accepted: false,
      duplicate: false,
      httpStatus: res.status,
      retryable: res.status >= 500 || res.status === 429,
      error: redact("HTTP " + res.status + " " + code + (message ? ": " + message : "")),
    };
  }
}
