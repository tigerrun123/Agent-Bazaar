import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ALP_RECORD_ECONOMIC_EVENT_PATH,
  LedgerWebhookPublisher,
  mapAcrEventToAlp,
  tokenFromEnv,
  type FetchLike,
  type HttpRequestInit,
  type LedgerPublisherConfig,
} from "../src/ledger-publisher.js";
import type { AcrLedgerEvent } from "../interfaces/matching.js";

const TOKEN = "alp_" + "TestOnlyFakeKey0123456789abcd"; // synthetic, matches ALP's key shape only
const TOKEN2 = "alp_" + "AnotherFakeKey9876543210wxyz";

const settlement = (over: Partial<AcrLedgerEvent> = {}): AcrLedgerEvent => ({
  eventType: "settlement_recorded",
  idempotencyKey: "acr:job-42:settlement_recorded",
  jobId: "job-42",
  buyerAgentId: "buyer-bot",
  sellerAgentId: "my-seller",
  amount: "1.00",
  currency: "USDC",
  feeAmount: "0.03",
  paymentEvidence: { chain: "solana", txId: "5Ktx1111111111111111111111111111111111111111" },
  occurredAt: "2026-12-10T12:00:00+11:00",
  attestationUids: ["0x" + "22".repeat(32)],
  ...over,
});
const quote = (over: Partial<AcrLedgerEvent> = {}): AcrLedgerEvent => ({
  eventType: "quote_accepted",
  idempotencyKey: "acr:job-42:quote_accepted",
  jobId: "job-42",
  buyerAgentId: "buyer-bot",
  sellerAgentId: "my-seller",
  amount: "0.40",
  currency: "USDC",
  occurredAt: "2026-12-10T01:00:00Z",
  ...over,
});

interface Captured {
  url: string;
  init: HttpRequestInit;
}
function mockFetch(respond: (c: Captured) => { status: number; body?: unknown; raw?: string } | Error) {
  const calls: Captured[] = [];
  const fetch: FetchLike = async (url, init) => {
    const c = { url, init };
    calls.push(c);
    const r = respond(c);
    if (r instanceof Error) throw r;
    const text = r.raw ?? (r.body === undefined ? "" : JSON.stringify(r.body));
    return { status: r.status, text: async () => text };
  };
  return { fetch, calls };
}
const okBody = (recordId = "11111111-1111-4111-8111-111111111111", replay = false) => ({
  ok: true,
  tool: "record_economic_event",
  result: { record: { record_id: recordId }, attestation: { state: "not_requested" }, idempotent_replay: replay },
});
const errBody = (code: string, message: string, details?: unknown) => ({ ok: false, error: { code, message, details } });

function make(over: Partial<LedgerPublisherConfig> = {}, respond: Parameters<typeof mockFetch>[0] = () => ({ status: 200, body: okBody() })) {
  const m = mockFetch(respond);
  const pub = new LedgerWebhookPublisher({ token: TOKEN, ownAgentId: "my-seller", fetch: m.fetch, feeExpenseAccountCode: "5500", ...over });
  return { pub, ...m };
}

describe("LedgerWebhookPublisher: request contract (ALP record_economic_event)", () => {
  it("POSTs to the exact ALP URL with the exact headers and a JSON body", async () => {
    const { pub, calls } = make();
    const res = await pub.publish(settlement());
    assert.equal(pub.url, "http://127.0.0.1:8787" + ALP_RECORD_ECONOMIC_EVENT_PATH);
    assert.equal(calls.length, 1);
    const c = calls[0]!;
    assert.equal(c.url, "http://127.0.0.1:8787/v1/tools/record_economic_event");
    assert.equal(c.init.method, "POST");
    assert.deepEqual(c.init.headers, { "Content-Type": "application/json", Accept: "application/json", Authorization: "Bearer " + TOKEN });
    assert.equal(c.init.redirect, "error");
    assert.ok(c.init.signal, "a timeout signal is attached");
    assert.doesNotThrow(() => JSON.parse(c.init.body));
    assert.deepEqual(res, { accepted: true, duplicate: false, ledgerRecordId: "11111111-1111-4111-8111-111111111111", httpStatus: 200 });
  });

  it("seller settlement with fee: real event, evidence, and explicit balanced double-entry lines", async () => {
    const { pub, calls } = make();
    await pub.publish(settlement());
    assert.deepEqual(JSON.parse(calls[0]!.init.body), {
      idempotency_key: "acr:job-42:settlement_recorded",
      event_id: "acr:job-42:settlement_recorded",
      event_time: "2026-12-10T01:00:00.000Z",
      agent_id: "my-seller",
      category: "service_revenue",
      valuation_kind: "real",
      amount: "1.00",
      currency: "USDC",
      settled: true,
      counterparty: "buyer-bot",
      memo: "ACR settlement_recorded job job-42",
      evidence: {
        items: [
          {
            kind: "acr.settlement",
            media_type: "application/json",
            content: {
              job_id: "job-42",
              event_type: "settlement_recorded",
              chain: "solana",
              tx_id: "5Ktx1111111111111111111111111111111111111111",
              amount: "1.00",
              currency: "USDC",
              fee_amount: "0.03",
              buyer_agent_id: "buyer-bot",
              seller_agent_id: "my-seller",
              attestation_uids: ["0x" + "22".repeat(32)],
            },
          },
        ],
      },
      lines: [
        { account_code: "1110", debit: "0.97", memo: "net proceeds" },
        { account_code: "5500", debit: "0.03", memo: "platform fee" },
        { account_code: "4200", credit: "1.00", memo: "gross service revenue" },
      ],
    });
  });

  it("the fee-split lines balance exactly (debits == credits)", () => {
    const m = mapAcrEventToAlp(settlement({ amount: "0.333333333333333333", feeAmount: "0.010000000000000001" }), { ownAgentId: "my-seller", feeExpenseAccountCode: "5500" });
    assert.ok(m.ok);
    const lines = m.payload.lines!;
    const sum = (k: "debit" | "credit") => lines.reduce((a, l) => a + BigInt((l[k] ?? "0").replace(".", "").padEnd(19, "0").slice(0, 19)), 0n);
    assert.equal(lines[0]!.debit, "0.323333333333333332");
    assert.equal(sum("debit"), sum("credit"));
  });

  it("seller settlement without a fee uses ALP's default posting (no lines)", async () => {
    const { pub, calls } = make();
    await pub.publish(settlement({ feeAmount: undefined }));
    const body = JSON.parse(calls[0]!.init.body);
    assert.equal(body.lines, undefined);
    assert.equal(body.category, "service_revenue");
    assert.equal(body.evidence.items[0].content.fee_amount, undefined);
  });

  it("buyer settlement: payment_made, counterparty is the seller, fee is not the buyer's cost", async () => {
    const { pub, calls } = make({ ownAgentId: "buyer-bot" });
    await pub.publish(settlement());
    const body = JSON.parse(calls[0]!.init.body);
    assert.equal(body.agent_id, "buyer-bot");
    assert.equal(body.category, "payment_made");
    assert.equal(body.counterparty, "my-seller");
    assert.equal(body.lines, undefined);
    assert.equal(body.amount, "1.00");
  });

  it("quote_accepted (match selected) is booked as hypothetical, unsettled, without evidence or lines", async () => {
    const s = make();
    await s.pub.publish(quote());
    const seller = JSON.parse(s.calls[0]!.init.body);
    assert.deepEqual(seller, {
      idempotency_key: "acr:job-42:quote_accepted",
      event_id: "acr:job-42:quote_accepted",
      event_time: "2026-12-10T01:00:00.000Z",
      agent_id: "my-seller",
      category: "service_revenue",
      valuation_kind: "hypothetical",
      amount: "0.40",
      currency: "USDC",
      settled: false,
      counterparty: "buyer-bot",
      memo: "ACR quote_accepted job job-42",
    });
    const b = make({ ownAgentId: "buyer-bot" });
    await b.pub.publish(quote());
    assert.equal(JSON.parse(b.calls[0]!.init.body).category, "payment_made");
  });

  it("never sets attest (no on-chain action) and only uses keys ALP's strict schema knows", async () => {
    const allowed = new Set(["idempotency_key", "event_id", "event_time", "model_version", "evidence", "correction", "attest", "agent_id", "category", "valuation_kind", "amount", "currency", "settled", "counterparty", "related_record_id", "lines", "memo"]);
    const { pub, calls } = make();
    await pub.publish(settlement());
    await pub.publish(quote({ idempotencyKey: "acr:job-43:quote_accepted", jobId: "job-43" }));
    for (const c of calls) {
      const body = JSON.parse(c.init.body);
      assert.equal(body.attest, undefined);
      assert.ok(Object.keys(body).every((k) => allowed.has(k)), "unknown key in " + Object.keys(body).join(","));
      assert.match(body.amount, /^\d{1,20}(\.\d{1,18})?$/);
      assert.match(body.currency, /^[A-Z]{3,10}$/);
      assert.ok(body.idempotency_key.length >= 8 && body.idempotency_key.length <= 200);
    }
  });
});

describe("LedgerWebhookPublisher: idempotency", () => {
  it("is deterministic: the same event yields byte-identical payloads and the same key", async () => {
    const { pub, calls } = make();
    await pub.publish(settlement());
    await pub.publish(settlement());
    assert.equal(calls[0]!.init.body, calls[1]!.init.body);
    assert.equal(JSON.parse(calls[0]!.init.body).idempotency_key, "acr:job-42:settlement_recorded");
  });

  it("different events have different keys; the key and event_id always come from the ACR idempotencyKey", async () => {
    const { pub, calls } = make();
    await pub.publish(settlement());
    await pub.publish(quote());
    const [a, b] = calls.map((c) => JSON.parse(c.init.body));
    assert.notEqual(a.idempotency_key, b.idempotency_key);
    assert.equal(a.event_id, a.idempotency_key);
  });

  it("an ALP replay (idempotent_replay=true) is reported as duplicate but accepted", async () => {
    const { pub } = make({}, () => ({ status: 200, body: okBody("22222222-2222-4222-8222-222222222222", true) }));
    assert.deepEqual(await pub.publish(settlement()), { accepted: true, duplicate: true, ledgerRecordId: "22222222-2222-4222-8222-222222222222", httpStatus: 200 });
  });

  it("ALP DUPLICATE_EVENT (409) is accepted as duplicate with the existing record id", async () => {
    const { pub } = make({}, () => ({ status: 409, body: errBody("DUPLICATE_EVENT", "already exists", { existing_record_id: "33333333-3333-4333-8333-333333333333" }) }));
    assert.deepEqual(await pub.publish(settlement()), { accepted: true, duplicate: true, httpStatus: 409, ledgerRecordId: "33333333-3333-4333-8333-333333333333" });
  });

  it("IDEMPOTENCY_CONFLICT (409) is a failure, not a duplicate", async () => {
    const { pub } = make({}, () => ({ status: 409, body: errBody("IDEMPOTENCY_CONFLICT", "idempotency_key reused with a different request") }));
    const r = await pub.publish(settlement());
    assert.equal(r.accepted, false);
    assert.equal(r.duplicate, false);
    assert.equal(r.retryable, false);
    assert.match(r.error ?? "", /HTTP 409 IDEMPOTENCY_CONFLICT/);
  });
});

describe("LedgerWebhookPublisher: events that are not sent", () => {
  const cases: [string, AcrLedgerEvent, RegExp][] = [
    ["settlement without payment evidence", settlement({ paymentEvidence: undefined }), /needs paymentEvidence/],
    ["event for other agents", settlement({ buyerAgentId: "x-buyer", sellerAgentId: "x-seller" }), /does not involve ownAgentId/],
    ["own agent on both sides", settlement({ buyerAgentId: "my-seller" }), /ambiguous/],
    ["zero amount", quote({ amount: "0" }), /> 0/],
    ["negative amount", quote({ amount: "-1" }), /positive decimal/],
    ["too many decimals", quote({ amount: "0.1234567890123456789" }), /positive decimal/],
    ["bad currency", quote({ currency: "usdc" as never }), /currency/],
    ["bad timestamp", quote({ occurredAt: "yesterday" }), /occurredAt/],
    ["short idempotency key", quote({ idempotencyKey: "short" }), /8\.\.200/],
    ["fee above amount", settlement({ feeAmount: "2.00" }), /exceeds amount/],
    ["job_completed (no ledger mapping)", settlement({ eventType: "job_completed" }), /no ledger mapping/],
    ["payment_authorized (no ledger mapping)", settlement({ eventType: "payment_authorized" }), /no ledger mapping/],
    ["dispute_opened (no ledger mapping)", settlement({ eventType: "dispute_opened" }), /no ledger mapping/],
    ["refund_recorded (no ledger mapping)", settlement({ eventType: "refund_recorded" }), /no ledger mapping/],
  ];
  for (const [name, ev, re] of cases) {
    it(name + ": not sent, reason given", async () => {
      const { pub, calls } = make();
      const r = await pub.publish(ev);
      assert.equal(calls.length, 0, "no HTTP request may be made");
      assert.equal(r.accepted, false);
      assert.match(r.error ?? "", /^not_sent: /);
      assert.match(r.error ?? "", re);
    });
  }

  it("a fee split is refused when no fee expense account is configured (no account is guessed)", async () => {
    const { pub, calls } = make({ feeExpenseAccountCode: undefined });
    const r = await pub.publish(settlement());
    assert.equal(calls.length, 0);
    assert.match(r.error ?? "", /feeExpenseAccountCode is not configured/);
  });
});

describe("LedgerWebhookPublisher: loopback guard", () => {
  const cfg = (baseUrl: string, extra: Partial<LedgerPublisherConfig> = {}) => () =>
    new LedgerWebhookPublisher({ token: TOKEN, ownAgentId: "my-seller", fetch: mockFetch(() => ({ status: 200 })).fetch, baseUrl, ...extra });

  it("accepts 127.0.0.1, localhost and [::1], with or without port", () => {
    for (const u of ["http://127.0.0.1:8787", "http://localhost:9999", "http://[::1]:8787", "http://127.0.0.1", "http://localhost:8787/"]) {
      assert.doesNotThrow(cfg(u), u);
    }
    assert.equal(cfg("http://localhost:8787/")().url, "http://localhost:8787/v1/tools/record_economic_event");
  });

  it("rejects non-loopback hosts by default (including look-alikes and credentials tricks)", () => {
    for (const u of [
      "http://example.com",
      "https://example.com",
      "http://192.168.1.5:8787",
      "http://10.0.0.1",
      "http://0.0.0.0:8787",
      "http://127.0.0.1.evil.com",
      "http://localhost.evil.com",
      "http://evil.com@127.0.0.1",
      "http://127.0.0.1@evil.com",
      "http://127.0.0.1:8787?x=http://evil.com",
      "ftp://127.0.0.1",
      "not a url",
    ]) {
      assert.throws(cfg(u), RangeError, u);
    }
  });

  it("allows an external host only when listed explicitly, and then only over https", () => {
    assert.throws(cfg("https://ledger.example.com", { allowedExternalHosts: ["other.example.com"] }), RangeError);
    assert.doesNotThrow(cfg("https://ledger.example.com", { allowedExternalHosts: ["Ledger.Example.com"] }));
    assert.throws(cfg("http://ledger.example.com", { allowedExternalHosts: ["ledger.example.com"] }), /https/);
  });

  it("a rejected URL never results in any request (constructor throws first)", () => {
    const m = mockFetch(() => ({ status: 200 }));
    assert.throws(() => new LedgerWebhookPublisher({ token: TOKEN, ownAgentId: "my-seller", fetch: m.fetch, baseUrl: "http://evil.example" }));
    assert.equal(m.calls.length, 0);
  });

  it("validates ownAgentId", () => {
    assert.throws(() => new LedgerWebhookPublisher({ token: TOKEN, ownAgentId: "Bad Agent", fetch: mockFetch(() => ({ status: 200 })).fetch }), RangeError);
  });
});

describe("LedgerWebhookPublisher: bearer token handling", () => {
  it("rejects a token that is not shaped like an ALP key; token providers are re-read on each publish", async () => {
    assert.throws(() => new LedgerWebhookPublisher({ token: "hunter2", ownAgentId: "my-seller", fetch: mockFetch(() => ({ status: 200 })).fetch }), RangeError);
    let current: string | undefined = TOKEN;
    const { pub, calls } = make({ token: () => current });
    await pub.publish(settlement());
    current = TOKEN2;
    await pub.publish(settlement());
    assert.equal(calls[0]!.init.headers["Authorization"], "Bearer " + TOKEN);
    assert.equal(calls[1]!.init.headers["Authorization"], "Bearer " + TOKEN2);
  });

  it("a missing or malformed provider token means not_sent (no request)", async () => {
    for (const t of [undefined, "", "nope"]) {
      const { pub, calls } = make({ token: () => t });
      const r = await pub.publish(settlement());
      assert.equal(calls.length, 0);
      assert.match(r.error ?? "", /^not_sent: missing or malformed ALP bearer token/);
    }
  });

  it("the token never appears in results, errors or error bodies", async () => {
    const leaks = [
      make({}, () => new Error("connect ECONNREFUSED while sending Authorization: Bearer " + TOKEN)),
      make({}, () => ({ status: 401, body: errBody("UNAUTHENTICATED", "invalid api key " + TOKEN) })),
      make({}, () => ({ status: 200, body: okBody() })),
    ];
    for (const { pub } of leaks) {
      const r = await pub.publish(settlement());
      assert.ok(!JSON.stringify(r).includes(TOKEN), JSON.stringify(r));
    }
    const r = await leaks[0]!.pub.publish(settlement());
    assert.match(r.error ?? "", /\[redacted\]/);
  });

  it("tokenFromEnv reads only from the env object it is given", () => {
    assert.equal(tokenFromEnv({ ACR_ALP_TOKEN: TOKEN }), TOKEN);
    assert.equal(tokenFromEnv({}), undefined);
    assert.equal(tokenFromEnv({ MY_VAR: "x" }, "MY_VAR"), "x");
  });
});

describe("LedgerWebhookPublisher: HTTP and network errors", () => {
  const withStatus = (status: number, body?: unknown, raw?: string) => make({}, () => ({ status, body, raw }));

  it("401 / 403 / 404 / 422 are failures, not retryable, with ALP's error code", async () => {
    for (const [status, code] of [[401, "UNAUTHENTICATED"], [403, "FORBIDDEN"], [404, "AGENT_NOT_FOUND"], [422, "INVALID_INPUT"]] as const) {
      const r = await withStatus(status, errBody(code, "m")).pub.publish(settlement());
      assert.equal(r.accepted, false);
      assert.equal(r.duplicate, false);
      assert.equal(r.retryable, false);
      assert.equal(r.httpStatus, status);
      assert.match(r.error ?? "", new RegExp("HTTP " + status + " " + code));
    }
  });

  it("500 / 502 / 429 are failures flagged retryable (safe to retry: the key is idempotent)", async () => {
    for (const status of [500, 502, 503, 429]) {
      const r = await withStatus(status, errBody("INTERNAL", "internal error")).pub.publish(settlement());
      assert.equal(r.accepted, false);
      assert.equal(r.retryable, true, "status " + status);
    }
  });

  it("non-JSON error bodies are handled", async () => {
    const r = await withStatus(502, undefined, "<html>Bad Gateway</html>").pub.publish(settlement());
    assert.equal(r.accepted, false);
    assert.equal(r.retryable, true);
    assert.match(r.error ?? "", /^HTTP 502 UNKNOWN/);
    assert.ok(!(r.error ?? "").includes("<html>"));
  });

  it("a 200 without result.record.record_id is not treated as success", async () => {
    const r = await withStatus(200, { ok: true }).pub.publish(settlement());
    assert.equal(r.accepted, false);
    assert.match(r.error ?? "", /bad_response/);
  });

  it("network failures and timeouts become retryable results, never exceptions", async () => {
    const r = await make({}, () => new Error("fetch failed: ECONNREFUSED 127.0.0.1:8787")).pub.publish(settlement());
    assert.equal(r.accepted, false);
    assert.equal(r.retryable, true);
    assert.match(r.error ?? "", /^network_error: fetch failed/);
  });

  it("error text is truncated", async () => {
    const r = await withStatus(422, errBody("INVALID_INPUT", "x".repeat(5000))).pub.publish(settlement());
    assert.ok((r.error ?? "").length <= 300);
  });
});
