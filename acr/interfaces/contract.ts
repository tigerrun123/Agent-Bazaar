/**
 * ACR micro-contract legal layer — DESIGN DRAFT v0.1 (for Bruce's review). TYPES ONLY.
 *
 * Companion to acr/docs/micro-contract-layer.md. No implementation, no network, no key handling.
 * It only IMPORTS types from ./matching.ts and ./capital.ts and changes nothing there.
 *
 * Position in the pipeline (stock-exchange layering): matching (trade) -> micro-contract (binds terms + signatures) ->
 * settlement gate (clearing check) -> Ledger booking / delivery of value (settlement). See the doc for the diagram.
 *
 * What already exists locally (verified in files):
 *   - HASH_MISMATCH, FORMAT_INVALID, ANCHOR_UNAVAILABLE, CHECK_NOT_RUN, OK: reason codes in /workspace/verification-staff/verifier/reason_codes.py.
 *     Their scope there is production-output verification (output_hash vs canonical hash), NOT contracts.
 * What is NEW in this file (proposed, none of it exists anywhere yet):
 *   - CONTRACT_MISSING and every other contract-specific reason code (the existing code names are reused only where the meaning is the same).
 *   - The EAS extension columns (ContractEasExtensionField); nothing is registered on-chain.
 *
 * Hard rules reflected here: no key material fields; signatures are public data; every number a person must decide is a parameter.
 */
import type {
  AcrLedgerEvent,
  AgentService,
  AllowedEasChainId,
  Bytes32,
  DecimalString,
  EasVerificationStatus,
  EvmAddress,
  ILedgerWebhookPublisher,
  IsoDateTime,
  PriceMatchResult,
  SolanaAddress,
  WireProtocol,
} from "./matching.js";
import type { ParameterRef } from "./capital.js";

/* ------------------------------------------------------------------ */
/* 0. Shared                                                           */
/* ------------------------------------------------------------------ */

/** I-JSON subset used for canonicalisation (RFC 8785 input). Floats are discouraged: amounts are decimal strings. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** Whole seconds. Every duration in a template is a parameter whose value a human approves. */
export type Seconds = number;

/** Identifies canonicalisation + hash + body layout, so algorithms can change without silent ambiguity. Stored on-chain as contractSpec. */
export type ContractSpecId = "acr-mc/0.1.0+jcs-sha256";

/**
 * PROPOSED service categories. ACR has no category taxonomy today: matching.ts defines CapabilityType = string (free text) and
 * ServicePricing.unit as per_request | per_1k_tokens | per_minute | per_mb | per_task. These four are keyed to delivery pattern/pricing unit.
 * The taxonomy itself is an open decision for Bruce.
 */
export type ServiceCategory = "instant_call" | "async_task" | "metered_usage" | "data_transfer";

/* ------------------------------------------------------------------ */
/* 1. Signers and signatures (public data only)                        */
/* ------------------------------------------------------------------ */

/** Which key a party signs with. Maps to WalletPublicInfo in matching.ts: baseAttestationAddress (EVM) and solanaPaymentAddress (Solana). */
export type SignerRef =
  | { scheme: "eip712-secp256k1"; address: EvmAddress; chainId: AllowedEasChainId; /** true when the address is a contract wallet (EIP-1271) */ contractWallet?: boolean }
  | { scheme: "ed25519-solana"; address: SolanaAddress };

export type SignatureScheme = SignerRef["scheme"];

export type PartyRole = "buyer" | "seller";

/** What a signer is asked to sign. Built by ISigningRequestBuilder; signing itself happens in a wallet this layer never sees. */
export type SigningPayload =
  | {
      scheme: "eip712-secp256k1";
      typedData: {
        domain: { name: "ACR MicroContract"; version: "1"; chainId: AllowedEasChainId; verifyingContract?: EvmAddress };
        primaryType: "MicroContract";
        types: Record<string, Array<{ name: string; type: string }>>;
        /** message carries contractHash (bytes32), jobId, role, contractSpec, expiry: the hash binds all terms. */
        message: { contractHash: Bytes32; contractSpec: ContractSpecId; jobId: string; role: PartyRole; /** uint64 unix seconds (= offerValidUntil) */ validUntil: number };
      };
    }
  | {
      scheme: "ed25519-solana";
      /** UTF-8 text with a fixed domain-separation prefix, so the key cannot be tricked into signing a transaction or other message. */
      messageUtf8: string;
    };

export interface ContractSignature {
  role: PartyRole;
  signer: SignerRef;
  /** The hash that was signed. Verification recomputes it; a signature over a different hash is invalid. */
  contractHash: Bytes32;
  /** Hex (0x...) for EIP-712, base58 for ed25519-solana. Public data. */
  signature: string;
  signedAt: IsoDateTime;
}

/* ------------------------------------------------------------------ */
/* 2. Template                                                         */
/* ------------------------------------------------------------------ */

/**
 * How value moves relative to acceptance. x402 "exact" (X402Terms.scheme in matching.ts) pays when the 402 is answered, i.e. BEFORE
 * delivery (acr/ARCHITECTURE.md section 2, mcp/src/payment.ts), so a payment trigger of "delivery accepted" needs one of these:
 *   pay_then_refund_on_breach     - pay at call time; breach/dispute leads to a refund (refund_recorded has no ledger mapping yet)
 *   escrow_release_on_acceptance  - funds held by an escrow/custodian until acceptance (no such component exists in acr/)
 *   pay_after_acceptance          - seller delivers first, buyer pays after acceptance (credit risk on the seller)
 */
export type PaymentMode = "pay_then_refund_on_breach" | "escrow_release_on_acceptance" | "pay_after_acceptance";

export interface PaymentTriggerClause {
  event: "delivery_accepted";
  mode: PaymentMode;
  /** After acceptance, payment/booking must happen within this time. */
  settleWithin: Seconds;
}

export interface DeliveryClause {
  /** Time from signed_both to delivery. */
  deliverWithin: Seconds;
  /** What counts as proof of delivery. */
  proofKind: "output_hash" | "http_response_hash" | "callback_receipt";
  /** Delivery notices are signed by the seller. */
  noticeSignedBy: "seller";
}

export interface AcceptanceClause {
  mode: "buyer_explicit" | "auto_schema_check";
  /** Time from delivery to acceptance/rejection. */
  acceptWithin: Seconds;
  /** What happens when the buyer stays silent: "deem_accepted" favours the seller, "escalate_to_dispute" the buyer. Open decision. */
  onTimeout: "deem_accepted" | "escalate_to_dispute";
  /** Where acceptance criteria come from. */
  criteriaSource: "service_output_format" | "buyer_supplied_at_match" | "template_default";
}

export interface SignatureClause {
  required: PartyRole[];
  /** Offer validity: time from drafted to the second signature. After that the instance is expired. */
  signWithin: Seconds;
  acceptedSchemes: SignatureScheme[];
}

export interface BreachClause {
  /** Seller does not deliver within deliverWithin. */
  sellerNonDelivery: { remedy: "no_charge" | "refund"; penaltyBps?: number };
  /** Delivered output rejected with reasons that survive review. */
  sellerNonConforming: { remedy: "no_charge" | "refund" | "partial_refund"; partialRefundBps?: number };
  /** Buyer neither accepts nor disputes (only relevant when onTimeout = escalate_to_dispute). */
  buyerNonResponse: { remedy: "deem_accepted" | "escalate_to_dispute" };
  /** Buyer accepted but payment does not arrive within settleWithin (pay_after_acceptance only). */
  buyerNonPayment: { remedy: "mark_defaulted_and_record" | "none"; penaltyBps?: number };
}

export interface DisputeClause {
  openWithin: Seconds;
  /** Who decides. "none" = no automatic decider; the dispute stays open and blocks settlement. */
  resolver: "none" | "verification_staff_advisory" | "human_arbitrator";
  governingLaw: { status: "UNDECIDED"; note: string } | { status: "DECIDED"; law: string; forum: string };
}

export interface ContractClauses {
  paymentTrigger: PaymentTriggerClause;
  delivery: DeliveryClause;
  acceptance: AcceptanceClause;
  signatures: SignatureClause;
  breach: BreachClause;
  dispute: DisputeClause;
}

/** Variables substituted into the human-readable text when an instance is created. */
export interface TemplateVariable {
  name: string;
  source: "match" | "service" | "buyer" | "seller" | "clock" | "template";
  type: "string" | "decimal" | "datetime" | "integer";
}

export interface MicroContractTemplate {
  schemaVersion: "acr-micro-contract-template/0.1.0";
  templateId: string;
  /** Semantic version of this template. A different version is a different template (its hash differs). */
  version: string;
  category: ServiceCategory;
  title: string;
  appliesTo: {
    pricingUnits: Array<NonNullable<AgentService["pricing"]>["unit"]>;
    /** Glob-like patterns over CapabilityType strings (free text today). Empty = category default. */
    capabilityTypePatterns: string[];
    protocols?: WireProtocol[];
  };
  /** Values below are parameters. "placeholder" means nobody has approved them. */
  approval: { status: "placeholder" | "approved"; parameters?: ParameterRef; note: string };
  clauses: ContractClauses;
  text: { language: "zh" | "en"; body: string; variables: TemplateVariable[] };
  /** Always present: not legal advice, enforceability unreviewed. */
  legalNotice: string;
}

/* ------------------------------------------------------------------ */
/* 3. Instance                                                         */
/* ------------------------------------------------------------------ */

export interface ContractParty {
  role: PartyRole;
  agentId: string;
  /** Key this party signs with (and, for the seller, the payee the gate compares to the settlement). */
  signer: SignerRef;
}

/** What is hashed. Signatures and lifecycle history are NOT part of the body (they sign/follow the hash). */
export interface ContractBody {
  contractSpec: ContractSpecId;
  contractId: string;
  jobId: string;
  template: { templateId: string; version: string; /** SHA-256 over the canonical template JSON */ templateHash: Bytes32 };
  category: ServiceCategory;
  parties: { buyer: ContractParty; seller: ContractParty };
  /** Provenance of the deal: which quote and algorithm produced the match (see PriceMatchResult.algorithm). */
  match: { quoteId?: string; serviceId: string; quotedPriceUsdc: DecimalString; matchingAlgorithm: PriceMatchResult["algorithm"]; matchedAt: IsoDateTime };
  terms: {
    price: { amount: DecimalString; currency: "USDC"; network?: string; asset?: string; payTo?: SolanaAddress };
    /** Hash of the acceptance criteria text/spec the buyer will be held to (so acceptance is not "whatever I feel"). */
    acceptanceCriteriaHash: Bytes32;
    clauses: ContractClauses;
  };
  /** Rendered human-readable text (language from the template). Hashed together with the structured terms. */
  text: string;
  createdAt: IsoDateTime;
  /** Offer expiry; after this an unsigned or half-signed instance is expired. */
  offerValidUntil: IsoDateTime;
}

export type ContractStatus =
  | "drafted"
  | "signed_buyer"
  | "signed_seller"
  | "signed_both"
  | "delivered"
  | "accepted"
  | "disputed"
  | "expired"
  | "defaulted"
  | "settled";

/** Numeric form written on-chain as contractStatus (uint8). */
export type ContractStatusCode = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

export type ContractNoticeKind = "delivery" | "acceptance" | "rejection" | "dispute" | "payment_receipt";

/** A signed event after signing. "Accepted" is only as strong as the buyer's signature on its notice (or an explicit timeout rule). */
export interface ContractNotice {
  kind: ContractNoticeKind;
  contractHash: Bytes32;
  /** Hash of the notice payload (e.g. delivered output hash, rejection reasons). */
  payloadHash: Bytes32;
  at: IsoDateTime;
  signature?: ContractSignature;
  /** For timeout-derived transitions that have no party signature. */
  derivedFrom?: "acceptance_timeout" | "delivery_timeout" | "signing_timeout";
}

export interface ContractTransition {
  from: ContractStatus;
  to: ContractStatus;
  at: IsoDateTime;
  notice?: ContractNotice;
  note?: string;
}

/** Where the full text lives. For a CIDv1 with the raw codec and sha2-256 that fits in ONE block, the multihash digest equals contractHash. */
export interface ContractStorageRef {
  backend: "ipfs" | "local_cas" | "https_mirror";
  /** e.g. a CIDv1 string for ipfs; the hash hex for local_cas. */
  locator: string;
  /** Content-addressing mode. "raw_single_block" is the only mode in which the CID digest equals contractHash. */
  addressing: "raw_single_block" | "other";
  contractHash: Bytes32;
  /** Public pinning/visibility. Public IPFS exposes the contract text to anyone who has the CID. */
  visibility: "public" | "encrypted_public" | "private";
}

export interface ContractInstance {
  body: ContractBody;
  /** sha256 over the JCS-canonical bytes of body. */
  contractHash: Bytes32;
  status: ContractStatus;
  signatures: { buyer?: ContractSignature; seller?: ContractSignature };
  history: ContractTransition[];
  storage?: ContractStorageRef;
  /** Set once an EAS attestation carries the extension fields. */
  attestationUid?: Bytes32;
}

/* ------------------------------------------------------------------ */
/* 4. EAS extension field (DRAFT, nothing is registered on-chain)      */
/* ------------------------------------------------------------------ */

/** One draft column of the extended economic schema (compared against ALP's real schema in the doc). */
export interface ContractEasExtensionField {
  name: "contractHash" | "contractSpec" | "contractUri" | "contractStatus";
  solidityType: "bytes32" | "string" | "uint8";
  meaning: string;
  required: boolean;
  /** Obviously fake example so nobody mistakes it for real data. */
  examplePlaceholder: string;
}

/** Decoded values of those columns as read back from an attestation. */
export interface ContractEasExtension {
  contractHash: Bytes32;
  contractSpec: string;
  /** Empty string = none. */
  contractUri: string;
  contractStatus: ContractStatusCode;
}

/* ------------------------------------------------------------------ */
/* 5. Reason codes                                                     */
/* ------------------------------------------------------------------ */

/**
 * Verdict codes of the settlement gate. Provenance (verified in local files):
 *   EXISTS in /workspace/verification-staff/verifier/reason_codes.py: OK, HASH_MISMATCH, CHECK_NOT_RUN (same names, same fail-closed rule).
 *   NEW (proposed): everything else below, including CONTRACT_MISSING. CONTRACT_TEXT_UNAVAILABLE and CONTRACT_FORMAT_INVALID play the role of
 *   Verification Staff's ANCHOR_UNAVAILABLE and FORMAT_INVALID for contracts but are separate codes.
 * Note the scope difference: Verification Staff's HASH_MISMATCH compares an output hash; here it compares a contract hash.
 */
export type ContractReasonCode =
  | "OK"
  | "CONTRACT_MISSING"
  | "HASH_MISMATCH"
  | "CONTRACT_TEXT_UNAVAILABLE"
  | "CONTRACT_FORMAT_INVALID"
  | "CONTRACT_SPEC_UNSUPPORTED"
  | "ATTESTATION_NOT_FOUND"
  | "ATTESTATION_REVOKED"
  | "ATTESTATION_UNVERIFIED"
  | "PARTIES_MISMATCH"
  | "TERMS_MISMATCH"
  | "SIGNATURE_INCOMPLETE"
  | "SIGNATURE_INVALID"
  | "SIGNER_NOT_PARTY"
  | "STATE_NOT_SETTLEABLE"
  | "DELIVERY_NOT_ACCEPTED"
  | "DISPUTE_OPEN"
  | "WINDOW_NOT_OPEN"
  | "WINDOW_EXPIRED"
  | "CONTRACT_ALREADY_SETTLED"
  | "CHECK_NOT_RUN";

/** Ordered gate checks. Each is recorded as ran/not-run like Verification Staff's checks. */
export type GateCheckName =
  | "contract_reference"
  | "attestation"
  | "spec"
  | "text_available"
  | "hash"
  | "format"
  | "parties"
  | "terms"
  | "signatures"
  | "state"
  | "window"
  | "uniqueness";

export interface GateCheckRecord {
  name: GateCheckName;
  ran: boolean;
  result: ContractReasonCode;
  detail?: string;
}

/* ------------------------------------------------------------------ */
/* 6. Settlement gate                                                  */
/* ------------------------------------------------------------------ */

/** The settlement as claimed by the settlement source (what is about to be booked). */
export interface SettlementClaim {
  kind: "payment" | "refund";
  jobId: string;
  buyerAgentId: string;
  sellerAgentId: string;
  amount: DecimalString;
  currency: "USDC";
  settledAt: IsoDateTime;
  paymentEvidence?: { chain: string; txId: string };
  /** Payee actually paid, when known (Solana address for x402). */
  payTo?: SolanaAddress;
}

/** What the on-chain read found, already reduced by the read-only EAS verifier (acr/src/eas-verifier.ts). */
export interface AttestationFacts {
  found: boolean;
  attestationUid?: Bytes32;
  /** Status from EasVerificationResult.status (read-only verification). */
  verificationStatus?: EasVerificationStatus;
  revoked?: boolean;
  /** Decoded extension columns; undefined when the schema has no such columns or the reader cannot decode them. */
  extension?: Partial<ContractEasExtension>;
}

export type SignatureFacts = {
  present: boolean;
  /** Cryptographic validity of the signature over contractHash (done by IContractSignatureVerifier outside the gate). */
  valid?: boolean;
  /** Signer address equals the wallet registered for that agent. */
  signerIsRegisteredWallet?: boolean;
};

export interface ContractFacts {
  /** The instance as retrieved from the store for this job/hash; null/undefined = nothing retrievable. */
  instance?: ContractInstance | null;
  /** False when the backend (e.g. IPFS) could not return the bytes. */
  textAvailable: boolean;
  /** Hash recomputed from the retrieved bytes. */
  recomputedHash?: Bytes32;
  /** Retrieved bytes were well-formed canonical contract JSON. */
  formatValid?: boolean;
  signatures: { buyer: SignatureFacts; seller: SignatureFacts };
  /** True when a settled booking for this contract hash already exists. */
  alreadySettled?: boolean;
}

export interface SettlementGateFacts {
  now: IsoDateTime;
  settlement: SettlementClaim;
  attestation: AttestationFacts | null;
  contract: ContractFacts;
}

export interface SettlementGateOptions {
  /** Specs this deployment can verify. */
  supportedSpecs: readonly string[];
  /** Real events must have an attestation. false = allow pre-attestation checks (hypothetical events). */
  requireAttestation: boolean;
  /** Tolerance for clock differences between parties, in seconds. A parameter; no default. */
  clockSkewSeconds: Seconds;
}

export interface SettlementGateDecision {
  allowed: boolean;
  /** First failing check's code, or OK. */
  primary: ContractReasonCode;
  /** Every failing check's code, in check order. */
  reasons: ContractReasonCode[];
  checks: GateCheckRecord[];
  contractHash?: Bytes32;
}

/** Pure decision over already-collected facts. Collecting the facts (IO) is the job of IGateFactsResolver. */
export interface ISettlementGate {
  evaluate(facts: SettlementGateFacts, options: SettlementGateOptions): SettlementGateDecision;
}

/** Collects the facts for one settlement claim (reads store, chain, ledger). IO lives here, not in the gate. */
export interface IGateFactsResolver {
  resolve(event: AcrLedgerEvent): Promise<SettlementGateFacts>;
}

/**
 * Wraps an ILedgerWebhookPublisher so real settlements without a valid matching contract are NOT sent to Ledger Staff.
 * Non-settlement events pass through untouched. Existing publisher behaviour is unchanged when this wrapper is not used.
 */
export interface IGatedLedgerPublisher extends ILedgerWebhookPublisher {
  readonly lastDecision?: SettlementGateDecision;
}

/* ------------------------------------------------------------------ */
/* 7. Registry, factory, store, verifiers                              */
/* ------------------------------------------------------------------ */

export interface IContractTemplateRegistry {
  get(templateId: string, version?: string): Promise<MicroContractTemplate | null>;
  list(category?: ServiceCategory): Promise<MicroContractTemplate[]>;
  /** Chooses the template for a service from its pricing unit and capability types. Returns null when none applies (match must not proceed to settlement). */
  resolveForService(service: AgentService): Promise<MicroContractTemplate | null>;
  /** Canonical hash of a template (what ContractBody.template.templateHash refers to). */
  templateHash(template: MicroContractTemplate): Bytes32;
}

/** The deal produced by matching. */
export interface MatchedDeal {
  /** Unguessable (random) identifier supplied by the caller. It keeps low-entropy contract text from being brute-forced from its hash, and makes the factory deterministic given its inputs. */
  contractId: string;
  jobId: string;
  buyerAgentId: string;
  sellerAgentId: string;
  service: AgentService;
  buyerSigner: SignerRef;
  sellerSigner: SignerRef;
  quoteId?: string;
  agreedPriceUsdc: DecimalString;
  matchingAlgorithm: PriceMatchResult["algorithm"];
  matchedAt: IsoDateTime;
  /** Acceptance criteria text/spec as agreed at match time. */
  acceptanceCriteria: JsonValue;
}

export interface IContractFactory {
  /** Instantiates a drafted contract from a match. Deterministic given its inputs (same deal + template = same hash). */
  createFromMatch(deal: MatchedDeal, template: MicroContractTemplate, createdAt: IsoDateTime): ContractInstance;
  /** Adds a signature after verifying role/hash consistency. Never signs. */
  applySignature(instance: ContractInstance, signature: ContractSignature): ContractInstance;
  /** Applies a signed notice or a timeout-derived transition under the lifecycle rules. Rejects illegal transitions. */
  applyNotice(instance: ContractInstance, notice: ContractNotice, now: IsoDateTime): ContractInstance;
  /** Moves overdue instances to expired/defaulted/disputed according to the clauses. */
  applyTimeouts(instance: ContractInstance, now: IsoDateTime): ContractInstance;
}

/** Builds the exact thing a wallet is asked to sign. Holds no keys. */
export interface ISigningRequestBuilder {
  build(instance: ContractInstance, role: PartyRole, scheme: SignatureScheme): SigningPayload;
}

/** Pure cryptographic check of a signature over contractHash for the given signer. */
export interface IContractSignatureVerifier {
  verify(signature: ContractSignature, expectedHash: Bytes32): Promise<{ valid: boolean; reason?: ContractReasonCode }>;
}

/** Content-addressed storage for contract text and signature bundles. */
export interface IContractStore {
  /** Stores the exact canonical bytes. The returned ref's contractHash must equal sha256(bytes). */
  put(canonicalBytes: Uint8Array, visibility: ContractStorageRef["visibility"]): Promise<ContractStorageRef>;
  get(ref: Pick<ContractStorageRef, "backend" | "locator">): Promise<Uint8Array | null>;
  /** Signatures and notices are stored separately (they are not part of the hashed body). */
  putSignatureBundle(contractHash: Bytes32, bundle: { signatures: ContractInstance["signatures"]; notices: ContractNotice[] }): Promise<{ locator: string }>;
  getSignatureBundle(contractHash: Bytes32): Promise<{ signatures: ContractInstance["signatures"]; notices: ContractNotice[] } | null>;
}

export interface HashVerification {
  ok: boolean;
  reason: ContractReasonCode;
  expected: Bytes32;
  computed?: Bytes32;
  detail?: string;
}

export interface IContractHashVerifier {
  /** contractHash = sha256(JCS(body)). Pure. */
  computeHash(body: ContractBody): Bytes32;
  /** Retrieves the stored bytes and checks: bytes hash == expected; bytes are canonical; (ipfs raw) CID digest == expected. */
  verifyStored(expected: Bytes32, ref: ContractStorageRef): Promise<HashVerification>;
  /** Checks that the hash declared by an attestation equals the hash of the stored contract. */
  verifyAgainstAttestation(attestation: AttestationFacts, instance: ContractInstance): HashVerification;
}
