/**
 * Settlement gate for the micro-contract layer. Pure decision function + a thin wrapper around an ILedgerWebhookPublisher.
 * Zero I/O: facts are collected elsewhere (IGateFactsResolver); this file decides. No clock reads (now is an input), no keys.
 *
 * Fail-closed (same philosophy as /workspace/verification-staff/verifier/engine.py): the gate allows only when EVERY check ran
 * and returned OK. A check that could not run because an earlier check made its input untrustworthy is recorded as CHECK_NOT_RUN.
 */
import type {
  AcrLedgerEvent,
  Bytes32,
  ILedgerWebhookPublisher,
  LedgerPublishResult,
} from "../interfaces/matching.js";
import type {
  ContractInstance,
  ContractReasonCode,
  ContractTransition,
  GateCheckName,
  GateCheckRecord,
  IGateFactsResolver,
  IGatedLedgerPublisher,
  ISettlementGate,
  SettlementGateDecision,
  SettlementGateFacts,
  SettlementGateOptions,
} from "../interfaces/contract.js";
import { cmpDecimal, isDecimalString } from "./decimal.js";

const ZERO32 = "0x" + "0".repeat(64);
const lower = (s: string): string => s.toLowerCase();
const ms = (iso: string): number => Date.parse(iso);

function findTransition(history: readonly ContractTransition[], to: ContractTransition["to"]): ContractTransition | undefined {
  for (let i = history.length - 1; i >= 0; i--) {
    const t = history[i];
    if (t !== undefined && t.to === to) return t;
  }
  return undefined;
}

function record(name: GateCheckName, result: ContractReasonCode, detail?: string): GateCheckRecord {
  return { name, ran: true, result, ...(detail !== undefined ? { detail } : {}) };
}
function notRun(name: GateCheckName, detail: string): GateCheckRecord {
  return { name, ran: false, result: "CHECK_NOT_RUN", detail };
}

/** Evaluates all gate checks over already-collected facts. Never throws for bad facts; returns a denial instead. */
export function evaluateSettlementGate(facts: SettlementGateFacts, options: SettlementGateOptions): SettlementGateDecision {
  const checks: GateCheckRecord[] = [];
  const att = facts.attestation;
  const c = facts.contract;
  const inst: ContractInstance | null = c.instance ?? null;
  const skewMs = options.clockSkewSeconds * 1000;
  const nowMs = ms(facts.now);

  // 1. attestation: exists, not revoked, verified read-only
  if (!options.requireAttestation && att === null) {
    checks.push(record("attestation", "OK", "attestation not required for this event"));
  } else if (att === null || !att.found) {
    checks.push(record("attestation", "ATTESTATION_NOT_FOUND"));
  } else if (att.revoked === true || att.verificationStatus === "revoked") {
    checks.push(record("attestation", "ATTESTATION_REVOKED"));
  } else if (att.verificationStatus !== "verified") {
    checks.push(record("attestation", "ATTESTATION_UNVERIFIED", "status=" + String(att.verificationStatus)));
  } else {
    checks.push(record("attestation", "OK"));
  }

  // 2. contract_reference: the attestation must carry a non-zero contract hash and the store must hold that contract
  const declared = att?.extension?.contractHash;
  const declaredOk = typeof declared === "string" && declared !== ZERO32;
  let expected: Bytes32 | undefined;
  if (declaredOk) {
    expected = declared;
    checks.push(record("contract_reference", "OK"));
  } else if (options.requireAttestation) {
    checks.push(record("contract_reference", "CONTRACT_MISSING", "attestation carries no contract hash (field absent or zero)"));
  } else if (inst === null) {
    checks.push(record("contract_reference", "CONTRACT_MISSING", "no attestation hash and no stored contract"));
  } else {
    expected = inst.contractHash;
    checks.push(record("contract_reference", "OK", "using stored contract hash (no attestation required)"));
  }

  // 3. spec
  const declaredSpec = att?.extension?.contractSpec ?? inst?.body.contractSpec;
  if (expected === undefined) {
    checks.push(notRun("spec", "no contract hash to interpret"));
  } else if (declaredSpec === undefined || !options.supportedSpecs.includes(declaredSpec)) {
    checks.push(record("spec", "CONTRACT_SPEC_UNSUPPORTED", "spec=" + String(declaredSpec)));
  } else if (inst !== null && att?.extension?.contractSpec !== undefined && att.extension.contractSpec !== inst.body.contractSpec) {
    checks.push(record("spec", "CONTRACT_SPEC_UNSUPPORTED", "attestation spec differs from the stored contract's spec"));
  } else {
    checks.push(record("spec", "OK"));
  }

  // 4. text available
  let haveText = false;
  if (expected === undefined) {
    checks.push(notRun("text_available", "no contract hash"));
  } else if (!c.textAvailable) {
    checks.push(record("text_available", "CONTRACT_TEXT_UNAVAILABLE", "store could not return the bytes (retryable)"));
  } else if (inst === null) {
    checks.push(record("text_available", "CONTRACT_MISSING", "store has no contract for this hash"));
  } else {
    haveText = true;
    checks.push(record("text_available", "OK"));
  }

  // 5. hash: recomputed(bytes) == declared == instance.contractHash
  let hashOk = false;
  if (!haveText || expected === undefined || inst === null) {
    checks.push(notRun("hash", "contract text not available"));
  } else if (c.recomputedHash === undefined) {
    checks.push(notRun("hash", "recomputed hash not supplied"));
  } else if (lower(c.recomputedHash) !== lower(expected) || lower(inst.contractHash) !== lower(expected)) {
    checks.push(record("hash", "HASH_MISMATCH", "declared " + expected + " vs recomputed " + c.recomputedHash));
  } else {
    hashOk = true;
    checks.push(record("hash", "OK"));
  }

  // 6. format
  let formatOk = false;
  if (!hashOk) {
    checks.push(notRun("format", "hash not verified"));
  } else if (c.formatValid !== true) {
    checks.push(record("format", "CONTRACT_FORMAT_INVALID"));
  } else {
    formatOk = true;
    checks.push(record("format", "OK"));
  }

  const content = hashOk && formatOk && inst !== null;
  const s = facts.settlement;

  // 7. parties
  if (!content || inst === null) {
    checks.push(notRun("parties", "contract content not trusted"));
  } else if (
    inst.body.jobId !== s.jobId ||
    inst.body.parties.buyer.agentId !== s.buyerAgentId ||
    inst.body.parties.seller.agentId !== s.sellerAgentId
  ) {
    checks.push(record("parties", "PARTIES_MISMATCH"));
  } else {
    checks.push(record("parties", "OK"));
  }

  // 8. terms: currency, amount, payee
  if (!content || inst === null) {
    checks.push(notRun("terms", "contract content not trusted"));
  } else {
    const price = inst.body.terms.price;
    let termsDetail: string | undefined;
    if (price.currency !== s.currency) termsDetail = "currency differs";
    else if (!isDecimalString(s.amount) || !isDecimalString(price.amount)) termsDetail = "amount is not a decimal string";
    else if (s.kind === "payment" && cmpDecimal(s.amount, price.amount) !== 0) termsDetail = "payment amount differs from the agreed price";
    else if (s.kind === "refund" && cmpDecimal(s.amount, price.amount) > 0) termsDetail = "refund exceeds the agreed price";
    else if (price.payTo !== undefined && s.kind === "payment" && s.payTo === undefined) termsDetail = "contract names a payee but the settlement does not state one";
    else if (price.payTo !== undefined && s.payTo !== undefined && price.payTo !== s.payTo) termsDetail = "payee differs from the contract";
    checks.push(termsDetail === undefined ? record("terms", "OK") : record("terms", "TERMS_MISMATCH", termsDetail));
  }

  // 9. signatures: both parties, valid over THIS hash, signer is the registered wallet
  if (!content || inst === null || expected === undefined) {
    checks.push(notRun("signatures", "contract content not trusted"));
  } else {
    const roles = ["buyer", "seller"] as const;
    let code: ContractReasonCode = "OK";
    let detail: string | undefined;
    for (const role of roles) {
      const f = c.signatures[role];
      const sig = inst.signatures[role];
      if (!f.present || sig === undefined) {
        code = "SIGNATURE_INCOMPLETE";
        detail = role + " signature missing";
        break;
      }
    }
    if (code === "OK") {
      for (const role of roles) {
        const f = c.signatures[role];
        const sig = inst.signatures[role];
        if (sig === undefined) continue;
        if (f.valid !== true || lower(sig.contractHash) !== lower(expected)) {
          code = "SIGNATURE_INVALID";
          detail = role + (f.valid !== true ? " signature not verified as valid" : " signed a different hash");
          break;
        }
        if (f.signerIsRegisteredWallet !== true) {
          code = "SIGNER_NOT_PARTY";
          detail = role + " signer is not the agent's registered wallet";
          break;
        }
      }
    }
    checks.push(record("signatures", code, detail));
  }

  // 10. state
  let stateOk = false;
  if (!content || inst === null) {
    checks.push(notRun("state", "contract content not trusted"));
  } else {
    const st = inst.status;
    if (s.kind === "payment") {
      if (st === "accepted") {
        const acc = findTransition(inst.history, "accepted");
        const signedAcceptance = acc?.notice?.kind === "acceptance" && acc.notice.signature !== undefined;
        const deemed = acc?.notice?.derivedFrom === "acceptance_timeout" && inst.body.terms.clauses.acceptance.onTimeout === "deem_accepted";
        if (signedAcceptance || deemed) {
          stateOk = true;
          checks.push(record("state", "OK"));
        } else {
          checks.push(record("state", "DELIVERY_NOT_ACCEPTED", "no buyer-signed acceptance and no applicable deemed-acceptance rule"));
        }
      } else if (st === "disputed") checks.push(record("state", "DISPUTE_OPEN"));
      else if (st === "settled") checks.push(record("state", "CONTRACT_ALREADY_SETTLED"));
      else if (st === "expired") checks.push(record("state", "WINDOW_EXPIRED", "contract expired"));
      else if (st === "delivered") checks.push(record("state", "DELIVERY_NOT_ACCEPTED"));
      else checks.push(record("state", "STATE_NOT_SETTLEABLE", "status=" + st));
    } else {
      // refund: only from defaulted or expired. A disputed contract has no resolution mechanism yet (open decision), so it stays blocked.
      if (st === "defaulted" || st === "expired") {
        stateOk = true;
        checks.push(record("state", "OK"));
      } else if (st === "disputed") checks.push(record("state", "DISPUTE_OPEN"));
      else if (st === "settled") checks.push(record("state", "CONTRACT_ALREADY_SETTLED"));
      else checks.push(record("state", "STATE_NOT_SETTLEABLE", "refund needs defaulted or expired; status=" + st));
    }
  }

  // 11. window
  if (!content || inst === null || !stateOk) {
    checks.push(notRun("window", "state not settleable"));
  } else {
    const cl = inst.body.terms.clauses;
    const tBoth = findTransition(inst.history, "signed_both");
    const tDel = findTransition(inst.history, "delivered");
    const tAcc = findTransition(inst.history, "accepted");
    const settledMs = ms(s.settledAt);
    const offerMs = ms(inst.body.offerValidUntil);
    let code: ContractReasonCode = "OK";
    let detail: string | undefined;
    if (Number.isNaN(nowMs) || Number.isNaN(settledMs) || Number.isNaN(offerMs) || tBoth === undefined || Number.isNaN(ms(tBoth.at))) {
      code = "WINDOW_NOT_OPEN";
      detail = "missing or unparsable times (fail closed)";
    } else if (ms(tBoth.at) > offerMs + skewMs) {
      code = "WINDOW_EXPIRED";
      detail = "second signature came after offerValidUntil";
    } else if (settledMs + skewMs < ms(tBoth.at)) {
      code = "WINDOW_NOT_OPEN";
      detail = "settlement happened before the contract was fully signed";
    } else if (s.kind === "payment") {
      if (tDel === undefined || tAcc === undefined) {
        code = "WINDOW_NOT_OPEN";
        detail = "no delivery/acceptance times recorded";
      } else if (ms(tDel.at) > ms(tBoth.at) + cl.delivery.deliverWithin * 1000 + skewMs) {
        code = "WINDOW_EXPIRED";
        detail = "delivery after deliverWithin";
      } else if (nowMs > ms(tAcc.at) + cl.paymentTrigger.settleWithin * 1000 + skewMs) {
        code = "WINDOW_EXPIRED";
        detail = "booking after settleWithin from acceptance";
      } else if (cl.paymentTrigger.mode !== "pay_then_refund_on_breach" && settledMs + skewMs < ms(tAcc.at)) {
        code = "WINDOW_NOT_OPEN";
        detail = "this payment mode releases value only after acceptance";
      }
    }
    checks.push(record("window", code, detail));
  }

  // 12. uniqueness
  checks.push(c.alreadySettled === true ? record("uniqueness", "CONTRACT_ALREADY_SETTLED") : record("uniqueness", "OK"));

  const failing = checks.filter((k) => k.ran && k.result !== "OK").map((k) => k.result);
  const notRunCount = checks.filter((k) => !k.ran).length;
  const reasons: ContractReasonCode[] = failing.length > 0 ? failing : notRunCount > 0 ? ["CHECK_NOT_RUN"] : [];
  const allowed = reasons.length === 0;
  return {
    allowed,
    primary: allowed ? "OK" : (reasons[0] as ContractReasonCode),
    reasons,
    checks,
    ...(expected !== undefined ? { contractHash: expected } : {}),
  };
}

export const settlementGate: ISettlementGate = { evaluate: evaluateSettlementGate };

const RETRYABLE: ReadonlySet<ContractReasonCode> = new Set<ContractReasonCode>(["CONTRACT_TEXT_UNAVAILABLE", "ATTESTATION_NOT_FOUND"]);

/**
 * Wraps a publisher. settlement_recorded and refund_recorded events are published only if the gate allows; all other
 * event types pass through unchanged (quote_accepted is hypothetical and is booked before the contract is fully signed).
 */
export function createGatedLedgerPublisher(
  inner: ILedgerWebhookPublisher,
  resolver: IGateFactsResolver,
  options: SettlementGateOptions,
): IGatedLedgerPublisher {
  const self: { lastDecision?: SettlementGateDecision; publish(event: AcrLedgerEvent): Promise<LedgerPublishResult> } = {
    async publish(event: AcrLedgerEvent): Promise<LedgerPublishResult> {
      if (event.eventType !== "settlement_recorded" && event.eventType !== "refund_recorded") return inner.publish(event);
      let facts: SettlementGateFacts;
      try {
        facts = await resolver.resolve(event);
      } catch (e) {
        return {
          accepted: false,
          duplicate: false,
          error: "settlement gate: facts unavailable (" + (e instanceof Error ? e.message : "unknown") + ")",
          retryable: true,
        };
      }
      const decision = evaluateSettlementGate(facts, options);
      self.lastDecision = decision;
      if (!decision.allowed) {
        return {
          accepted: false,
          duplicate: false,
          error: "settlement gate: " + decision.primary + " [" + decision.reasons.join(",") + "]",
          retryable: decision.reasons.every((r) => RETRYABLE.has(r)),
        };
      }
      return inner.publish(event);
    },
  };
  return self;
}
