import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { AcrLedgerEvent, ILedgerWebhookPublisher, LedgerPublishResult } from "../interfaces/matching.js";
import type { ContractInstance, ContractReasonCode, IGateFactsResolver, SettlementGateFacts } from "../interfaces/contract.js";
import { createGatedLedgerPublisher, evaluateSettlementGate } from "../src/settlement-gate.js";
import { H, OPTIONS, history, instanceWith, sampleInstance, sig, validFacts } from "./contract-fixtures.js";

const ev = (facts: SettlementGateFacts) => evaluateSettlementGate(facts, OPTIONS);
const deny = (facts: SettlementGateFacts, code: ContractReasonCode): void => {
  const d = ev(facts);
  assert.equal(d.allowed, false, "expected denial " + code);
  assert.equal(d.primary, code, JSON.stringify(d.checks.filter((c) => c.result !== "OK")));
  assert.ok(d.reasons.includes(code));
};
const clone = <T>(v: T): T => structuredClone(v);

describe("settlement gate: allow path", () => {
  it("allows a fully valid, dual-signed, accepted, in-window payment and reports every check as run", () => {
    const d = ev(validFacts());
    assert.equal(d.allowed, true);
    assert.equal(d.primary, "OK");
    assert.deepEqual(d.reasons, []);
    assert.equal(d.checks.length, 12);
    assert.ok(d.checks.every((c) => c.ran && c.result === "OK"));
    assert.ok(d.contractHash);
  });
  it("accepts a deemed acceptance only when the template says deem_accepted", () => {
    const deemed = sampleInstance({ history: history({ acceptNotice: { kind: "acceptance", contractHash: H(1), payloadHash: H(2), at: "2026-12-10T12:30:00Z", derivedFrom: "acceptance_timeout" } }) });
    assert.equal(ev(validFacts(deemed)).allowed, true);
    const s2 = instanceWith((b) => { b.terms.clauses.acceptance.onTimeout = "escalate_to_dispute"; }, { history: deemed.history });
    deny(validFacts(s2), "DELIVERY_NOT_ACCEPTED");
  });
});

describe("settlement gate: contract missing", () => {
  it("attestation without a contract hash -> CONTRACT_MISSING, later checks are CHECK_NOT_RUN", () => {
    const f = validFacts();
    delete f.attestation!.extension;
    deny(f, "CONTRACT_MISSING");
    const d = ev(f);
    assert.equal(d.allowed, false);
    assert.equal(d.checks.find((c) => c.name === "hash")!.ran, false);
    assert.equal(d.checks.find((c) => c.name === "signatures")!.result, "CHECK_NOT_RUN");
  });
  it("zero hash counts as missing", () => {
    const f = validFacts();
    f.attestation!.extension!.contractHash = "0x" + "0".repeat(64);
    deny(f, "CONTRACT_MISSING");
  });
  it("hash declared but the store has no such contract -> CONTRACT_MISSING", () => {
    const f = validFacts();
    f.contract.instance = null;
    deny(f, "CONTRACT_MISSING");
  });
  it("store unreachable -> CONTRACT_TEXT_UNAVAILABLE (distinct from missing)", () => {
    const f = validFacts();
    f.contract.instance = null;
    f.contract.textAvailable = false;
    deny(f, "CONTRACT_TEXT_UNAVAILABLE");
  });
  it("no attestation at all -> ATTESTATION_NOT_FOUND", () => {
    const f = validFacts();
    f.attestation = null;
    deny(f, "ATTESTATION_NOT_FOUND");
    f.attestation = { found: false };
    deny(f, "ATTESTATION_NOT_FOUND");
  });
});

describe("settlement gate: hash", () => {
  it("recomputed hash differs from the declared hash -> HASH_MISMATCH and content checks do not run", () => {
    const f = validFacts();
    f.contract.recomputedHash = H(0x99);
    deny(f, "HASH_MISMATCH");
    const d = ev(f);
    for (const n of ["format", "parties", "terms", "signatures", "state", "window"] as const) assert.equal(d.checks.find((c) => c.name === n)!.ran, false, n);
  });
  it("attestation declares a different hash than the stored contract -> HASH_MISMATCH", () => {
    const f = validFacts();
    f.attestation!.extension!.contractHash = H(0x42);
    f.contract.recomputedHash = H(0x42);
    deny(f, "HASH_MISMATCH");
  });
  it("unknown spec -> CONTRACT_SPEC_UNSUPPORTED; malformed bytes -> CONTRACT_FORMAT_INVALID", () => {
    const f = validFacts();
    f.attestation!.extension!.contractSpec = "acr-mc/9.9.9";
    deny(f, "CONTRACT_SPEC_UNSUPPORTED");
    const g = validFacts();
    g.contract.formatValid = false;
    deny(g, "CONTRACT_FORMAT_INVALID");
  });
});

describe("settlement gate: attestation state", () => {
  it("revoked -> ATTESTATION_REVOKED (by flag or by verifier status)", () => {
    const f = validFacts();
    f.attestation!.revoked = true;
    deny(f, "ATTESTATION_REVOKED");
    const g = validFacts();
    g.attestation!.verificationStatus = "revoked";
    deny(g, "ATTESTATION_REVOKED");
  });
  it("any non-verified read status fails closed -> ATTESTATION_UNVERIFIED", () => {
    for (const s of ["not_found", "expired", "attester_mismatch", "schema_mismatch", "reader_unavailable", "chain_not_allowed"] as const) {
      const f = validFacts();
      f.attestation!.verificationStatus = s;
      deny(f, "ATTESTATION_UNVERIFIED");
    }
    const f = validFacts();
    delete f.attestation!.verificationStatus;
    deny(f, "ATTESTATION_UNVERIFIED");
  });
  it("requireAttestation=false lets a hypothetical event pass on the stored contract alone", () => {
    const f = validFacts();
    f.attestation = null;
    const d = evaluateSettlementGate(f, { ...OPTIONS, requireAttestation: false });
    assert.equal(d.allowed, true);
  });
});

describe("settlement gate: parties and terms", () => {
  it("wrong job/buyer/seller -> PARTIES_MISMATCH", () => {
    for (const k of ["jobId", "buyerAgentId", "sellerAgentId"] as const) {
      const f = validFacts();
      f.settlement[k] = "other";
      deny(f, "PARTIES_MISMATCH");
    }
  });
  it("amount, currency or payee differs -> TERMS_MISMATCH", () => {
    const a = validFacts();
    a.settlement.amount = "1.4";
    deny(a, "TERMS_MISMATCH");
    const b = validFacts();
    b.settlement.payTo = "22222222222222222222222222222222";
    deny(b, "TERMS_MISMATCH");
    const c = validFacts();
    delete c.settlement.payTo;
    deny(c, "TERMS_MISMATCH");
  });
});

describe("settlement gate: signatures", () => {
  it("one-sided signature -> SIGNATURE_INCOMPLETE", () => {
    const f = validFacts();
    delete f.contract.instance!.signatures.seller;
    f.contract.signatures.seller = { present: false };
    deny(f, "SIGNATURE_INCOMPLETE");
    const g = validFacts();
    delete g.contract.instance!.signatures.buyer;
    g.contract.signatures.buyer = { present: false };
    deny(g, "SIGNATURE_INCOMPLETE");
  });
  it("invalid or unverified signature, or a signature over another hash -> SIGNATURE_INVALID", () => {
    const f = validFacts();
    f.contract.signatures.buyer.valid = false;
    deny(f, "SIGNATURE_INVALID");
    const g = validFacts();
    delete g.contract.signatures.seller.valid;
    deny(g, "SIGNATURE_INVALID");
    const h = validFacts();
    h.contract.instance!.signatures.seller = sig("seller", H(0x13));
    deny(h, "SIGNATURE_INVALID");
  });
  it("signer is not the agent's registered wallet -> SIGNER_NOT_PARTY", () => {
    const f = validFacts();
    f.contract.signatures.seller.signerIsRegisteredWallet = false;
    deny(f, "SIGNER_NOT_PARTY");
  });
});

describe("settlement gate: state and windows", () => {
  const withStatus = (status: ContractInstance["status"]): SettlementGateFacts => validFacts(sampleInstance({ status }));
  it("non-accepted states cannot be paid", () => {
    deny(withStatus("delivered"), "DELIVERY_NOT_ACCEPTED");
    deny(withStatus("disputed"), "DISPUTE_OPEN");
    deny(withStatus("expired"), "WINDOW_EXPIRED");
    deny(withStatus("settled"), "CONTRACT_ALREADY_SETTLED");
    for (const s of ["drafted", "signed_buyer", "signed_seller", "signed_both", "defaulted"] as const) deny(withStatus(s), "STATE_NOT_SETTLEABLE");
  });
  it("accepted without a buyer-signed notice is not acceptance", () => {
    const inst = sampleInstance({ history: history({ acceptNotice: { kind: "acceptance", contractHash: H(1), payloadHash: H(2), at: "2026-12-10T12:30:00Z" } }) });
    deny(validFacts(inst), "DELIVERY_NOT_ACCEPTED");
  });
  it("booking after settleWithin from acceptance -> WINDOW_EXPIRED", () => {
    const f = validFacts();
    f.now = "2026-12-10T13:31:00Z";
    deny(f, "WINDOW_EXPIRED");
  });
  it("late delivery -> WINDOW_EXPIRED; second signature after offer expiry -> WINDOW_EXPIRED", () => {
    const late = sampleInstance();
    late.history = clone(late.history);
    late.history[2]!.at = "2026-12-10T13:20:00Z";
    deny(validFacts(late), "WINDOW_EXPIRED");
    const lateSig = sampleInstance();
    lateSig.history = clone(lateSig.history);
    lateSig.history[1]!.at = "2026-12-10T13:30:00Z";
    deny(validFacts(lateSig), "WINDOW_EXPIRED");
  });
  it("settlement before the contract was fully signed -> WINDOW_NOT_OPEN", () => {
    const f = validFacts();
    f.settlement.settledAt = "2026-12-10T12:00:00Z";
    deny(f, "WINDOW_NOT_OPEN");
  });
  it("payment modes that release value after acceptance reject earlier payments", () => {
    const hashed = instanceWith((b) => { b.terms.clauses.paymentTrigger.mode = "escrow_release_on_acceptance"; });
    deny(validFacts(hashed), "WINDOW_NOT_OPEN"); // fixture payment is at 12:12, acceptance at 12:30
  });
  it("garbage timestamps fail closed instead of throwing", () => {
    const f = validFacts();
    f.now = "not-a-date";
    assert.doesNotThrow(() => ev(f));
    assert.equal(ev(f).allowed, false);
  });
});

describe("settlement gate: refund and duplicates", () => {
  it("refund is allowed from defaulted/expired, blocked from accepted/disputed", () => {
    const mk = (status: ContractInstance["status"]): SettlementGateFacts => {
      const f = validFacts(sampleInstance({ status }));
      f.settlement.kind = "refund";
      return f;
    };
    assert.equal(ev(mk("defaulted")).allowed, true);
    deny(mk("accepted"), "STATE_NOT_SETTLEABLE");
    deny(mk("disputed"), "DISPUTE_OPEN");
  });
  it("a second booking of the same contract -> CONTRACT_ALREADY_SETTLED", () => {
    const f = validFacts();
    f.contract.alreadySettled = true;
    deny(f, "CONTRACT_ALREADY_SETTLED");
  });
  it("does not mutate its inputs", () => {
    const f = validFacts();
    const snap = JSON.stringify(f);
    ev(f);
    assert.equal(JSON.stringify(f), snap);
  });
});

describe("gated ledger publisher", () => {
  const event = (eventType: AcrLedgerEvent["eventType"]): AcrLedgerEvent => ({
    eventType,
    idempotencyKey: "acr:test-job-1:" + eventType,
    jobId: "test-job-1",
    buyerAgentId: "buyer-agent",
    sellerAgentId: "seller-agent",
    amount: "1.5",
    currency: "USDC",
    paymentEvidence: { chain: "solana", txId: "TEST-TX" },
    occurredAt: "2026-12-10T12:12:00Z",
  });
  const spy = (): { inner: ILedgerWebhookPublisher; calls: AcrLedgerEvent[] } => {
    const calls: AcrLedgerEvent[] = [];
    return {
      calls,
      inner: {
        async publish(e: AcrLedgerEvent): Promise<LedgerPublishResult> {
          calls.push(e);
          return { accepted: true, duplicate: false, ledgerRecordId: "rec-1" };
        },
      },
    };
  };
  const resolver = (facts: SettlementGateFacts | Error): IGateFactsResolver => ({
    async resolve(): Promise<SettlementGateFacts> {
      if (facts instanceof Error) throw facts;
      return facts;
    },
  });

  it("publishes a settlement only when the gate allows it", async () => {
    const s = spy();
    const p = createGatedLedgerPublisher(s.inner, resolver(validFacts()), OPTIONS);
    const r = await p.publish(event("settlement_recorded"));
    assert.equal(r.accepted, true);
    assert.equal(s.calls.length, 1);
    assert.equal(p.lastDecision?.allowed, true);
  });
  it("does NOT call the inner publisher when the contract is missing", async () => {
    const s = spy();
    const f = validFacts();
    delete f.attestation!.extension;
    const p = createGatedLedgerPublisher(s.inner, resolver(f), OPTIONS);
    const r = await p.publish(event("settlement_recorded"));
    assert.equal(r.accepted, false);
    assert.match(r.error ?? "", /CONTRACT_MISSING/);
    assert.equal(r.retryable, false);
    assert.equal(s.calls.length, 0);
  });
  it("marks unavailable contract text as retryable and still does not publish", async () => {
    const s = spy();
    const f = validFacts();
    f.contract.instance = null;
    f.contract.textAvailable = false;
    const p = createGatedLedgerPublisher(s.inner, resolver(f), OPTIONS);
    const r = await p.publish(event("settlement_recorded"));
    assert.equal(r.accepted, false);
    assert.equal(r.retryable, true);
    assert.equal(s.calls.length, 0);
  });
  it("fails closed and retryable when facts cannot be resolved", async () => {
    const s = spy();
    const p = createGatedLedgerPublisher(s.inner, resolver(new Error("store down")), OPTIONS);
    const r = await p.publish(event("settlement_recorded"));
    assert.equal(r.accepted, false);
    assert.equal(r.retryable, true);
    assert.equal(s.calls.length, 0);
  });
  it("passes quote_accepted (hypothetical) through untouched without consulting the resolver", async () => {
    const s = spy();
    const p = createGatedLedgerPublisher(s.inner, resolver(new Error("must not be called")), OPTIONS);
    const r = await p.publish(event("quote_accepted"));
    assert.equal(r.accepted, true);
    assert.equal(s.calls.length, 1);
  });
});
