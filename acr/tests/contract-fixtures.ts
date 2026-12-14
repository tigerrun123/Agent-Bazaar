/** Synthetic fixtures for the micro-contract tests. Every value is made up for tests; none is a recommendation or real data. */
import type {
  ContractBody,
  ContractClauses,
  ContractInstance,
  ContractSignature,
  ContractTransition,
  SettlementGateFacts,
  SettlementGateOptions,
} from "../interfaces/contract.js";
import { computeContractHash } from "../src/contract-hash.js";

export const SOL_ADDR = "11111111111111111111111111111111";
export const EVM_ADDR = "0x" + "ab".repeat(20);
export const H = (n: number): string => "0x" + n.toString(16).padStart(2, "0").repeat(32);

export const TEST_CLAUSES: ContractClauses = {
  paymentTrigger: { event: "delivery_accepted", mode: "pay_then_refund_on_breach", settleWithin: 3600 },
  delivery: { deliverWithin: 3600, proofKind: "output_hash", noticeSignedBy: "seller" },
  acceptance: { mode: "buyer_explicit", acceptWithin: 3600, onTimeout: "deem_accepted", criteriaSource: "service_output_format" },
  signatures: { required: ["buyer", "seller"], signWithin: 3600, acceptedSchemes: ["ed25519-solana", "eip712-secp256k1"] },
  breach: {
    sellerNonDelivery: { remedy: "refund" },
    sellerNonConforming: { remedy: "refund" },
    buyerNonResponse: { remedy: "deem_accepted" },
    buyerNonPayment: { remedy: "none" },
  },
  dispute: { openWithin: 3600, resolver: "none", governingLaw: { status: "UNDECIDED", note: "test" } },
};

export function sampleBody(over: Partial<ContractBody> = {}): ContractBody {
  return {
    contractSpec: "acr-mc/0.1.0+jcs-sha256",
    contractId: "test-contract-1",
    jobId: "test-job-1",
    template: { templateId: "test.async_task", version: "0.0.1", templateHash: H(0x77) },
    category: "async_task",
    parties: {
      buyer: { role: "buyer", agentId: "buyer-agent", signer: { scheme: "ed25519-solana", address: SOL_ADDR } },
      seller: { role: "seller", agentId: "seller-agent", signer: { scheme: "ed25519-solana", address: SOL_ADDR } },
    },
    match: { quoteId: "q-1", serviceId: "svc-1", quotedPriceUsdc: "1.5", matchingAlgorithm: "test-algo", matchedAt: "2026-12-10T12:00:00Z" },
    terms: {
      price: { amount: "1.5", currency: "USDC", payTo: SOL_ADDR },
      acceptanceCriteriaHash: H(0x55),
      clauses: structuredClone(TEST_CLAUSES),
    },
    text: "synthetic contract text for tests",
    createdAt: "2026-12-10T12:00:00Z",
    offerValidUntil: "2026-12-10T13:00:00Z",
    ...over,
  };
}

export function sig(role: "buyer" | "seller", hash: string): ContractSignature {
  return {
    role,
    signer: { scheme: "ed25519-solana", address: SOL_ADDR },
    contractHash: hash,
    signature: "TEST-SIGNATURE-PLACEHOLDER-" + role,
    signedAt: "2026-12-10T12:05:00Z",
  };
}

export function history(over: { acceptNotice?: ContractTransition["notice"] } = {}): ContractTransition[] {
  const h = H(0x01);
  return [
    { from: "drafted", to: "signed_buyer", at: "2026-12-10T12:05:00Z" },
    { from: "signed_buyer", to: "signed_both", at: "2026-12-10T12:10:00Z" },
    { from: "signed_both", to: "delivered", at: "2026-12-10T12:20:00Z", notice: { kind: "delivery", contractHash: h, payloadHash: H(0x02), at: "2026-12-10T12:20:00Z" } },
    {
      from: "delivered",
      to: "accepted",
      at: "2026-12-10T12:30:00Z",
      notice: over.acceptNotice ?? { kind: "acceptance", contractHash: h, payloadHash: H(0x03), at: "2026-12-10T12:30:00Z", signature: sig("buyer", h) },
    },
  ];
}

export function sampleInstance(over: Partial<ContractInstance> = {}, bodyOver: Partial<ContractBody> = {}): ContractInstance {
  const body = sampleBody(bodyOver);
  const contractHash = computeContractHash(body);
  return {
    body,
    contractHash,
    status: "accepted",
    signatures: { buyer: sig("buyer", contractHash), seller: sig("seller", contractHash) },
    history: history(),
    ...over,
  };
}

/** Builds a consistent instance (hash and signatures recomputed) after mutating the body. */
export function instanceWith(mutate: (b: ContractBody) => void, over: Partial<ContractInstance> = {}): ContractInstance {
  const body = sampleBody();
  mutate(body);
  const contractHash = computeContractHash(body);
  return {
    body,
    contractHash,
    status: "accepted",
    signatures: { buyer: sig("buyer", contractHash), seller: sig("seller", contractHash) },
    history: history(),
    ...over,
  };
}

export const OPTIONS: SettlementGateOptions = { supportedSpecs: ["acr-mc/0.1.0+jcs-sha256"], requireAttestation: true, clockSkewSeconds: 5 };

/** Facts for a fully valid payment settlement. Tests mutate copies of this. */
export function validFacts(inst: ContractInstance = sampleInstance()): SettlementGateFacts {
  return {
    now: "2026-12-10T12:35:00Z",
    settlement: {
      kind: "payment",
      jobId: "test-job-1",
      buyerAgentId: "buyer-agent",
      sellerAgentId: "seller-agent",
      amount: "1.5",
      currency: "USDC",
      settledAt: "2026-12-10T12:12:00Z",
      paymentEvidence: { chain: "solana", txId: "TEST-TX" },
      payTo: SOL_ADDR,
    },
    attestation: {
      found: true,
      attestationUid: H(0xaa),
      verificationStatus: "verified",
      revoked: false,
      extension: { contractHash: inst.contractHash, contractSpec: "acr-mc/0.1.0+jcs-sha256", contractUri: "", contractStatus: 5 },
    },
    contract: {
      instance: inst,
      textAvailable: true,
      recomputedHash: inst.contractHash,
      formatValid: true,
      signatures: {
        buyer: { present: true, valid: true, signerIsRegisteredWallet: true },
        seller: { present: true, valid: true, signerIsRegisteredWallet: true },
      },
      alreadySettled: false,
    },
  };
}
