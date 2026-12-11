/**
 * ACR (Agent Commerce Runtime) — matching & boundary interfaces, v0.1.
 *
 * INTERFACES ONLY. No implementation, no network calls, no key handling.
 * Types mirror acr/schemas/agent-capability-profile.schema.json (schema_version "0.1.0").
 * Naming: the JSON wire format is snake_case; these TS types use camelCase. A mapper is Phase 2 work.
 *
 * Hard rules reflected here:
 *  - No private keys, mnemonics or passphrases appear in any type.
 *  - EAS usage is limited to Base Sepolia (84532) / local fork (31337); mainnet is not representable.
 *  - Self-reported and verified quality are separate fields and are never merged.
 */

/* ------------------------------------------------------------------ */
/* Shared types (mirror the capability profile JSON Schema)           */
/* ------------------------------------------------------------------ */

/** Decimal number as a string (money is never a float). */
export type DecimalString = string;
/** 0x-prefixed 32-byte hex. */
export type Bytes32 = string;
export type SolanaAddress = string;
export type EvmAddress = string;
/** ISO 8601 date-time. */
export type IsoDateTime = string;

/** Namespaced capability tag, e.g. "code.audit.solana". */
export type CapabilityType = string;

export type WireProtocol = "http-json" | "a2a" | "mcp" | "gateway-ws" | "acp";

export interface FormatSpec {
  mimeTypes: string[];
  jsonSchemaUri?: string;
  jsonSchema?: Record<string, unknown>;
  protocol?: WireProtocol;
  maxBytes?: number;
}

export interface DeclaredLatency {
  p50Ms: number;
  p95Ms: number;
  timeoutMs: number;
}

export interface MeasuredLatency {
  p50Ms: number;
  p95Ms: number;
  sampleSize: number;
  windowStart: IsoDateTime;
  windowEnd: IsoDateTime;
  source: "self_reported" | "platform_observed" | "independent_verifier";
}

export interface LatencyProfile {
  declared: DeclaredLatency;
  measured?: MeasuredLatency;
}

export interface PriceTier {
  /** Upper bound of the tier in pricing units; null = unbounded. */
  upToUnits: number | null;
  unitPrice: DecimalString;
}

export interface X402Terms {
  scheme: "exact";
  /** CAIP-2 network id. */
  network: string;
  /** Payment asset (token mint / contract). */
  asset: string;
  payTo?: SolanaAddress;
  maxAmountRequired?: DecimalString;
}

export interface ServicePricing {
  currency: "USDC";
  unit: "per_request" | "per_1k_tokens" | "per_minute" | "per_mb" | "per_task";
  basePrice: DecimalString;
  model: "fixed" | "tiered" | "dynamic_quote";
  tiers?: PriceTier[];
  minPrice?: DecimalString;
  maxPrice?: DecimalString;
  quote?: { supported: boolean; endpoint?: string; ttlSeconds?: number; negotiable?: boolean };
  x402?: X402Terms;
}

export interface AgentService {
  serviceId: string;
  title?: string;
  description?: string;
  capabilityTypes: CapabilityType[];
  inputFormat: FormatSpec;
  outputFormat: FormatSpec;
  latency: LatencyProfile;
  pricing: ServicePricing;
  status?: "active" | "paused" | "deprecated";
}

export interface QualityMetrics {
  jobCount: number;
  /** 0..1 */
  completionRate: number;
  /** 0..1 */
  disputeRate: number;
  /** 1..5 */
  avgRating?: number | null;
  evaluationScores?: Array<{
    dimension: string;
    score: number;
    scaleMin: number;
    scaleMax: number;
    evaluator: string;
    methodology: string;
    /** 0..1 */
    uncertainty?: number;
  }>;
}

export interface HistoricalQuality {
  /** Reported by the agent itself. Never counts as "verified". */
  selfReported: QualityMetrics;
  /** Only from EAS/ALP-verified or platform-observed records; null = none yet. */
  verified: QualityMetrics | null;
  /** attestation UIDs backing the verified metrics. */
  verifiedBasis?: Bytes32[];
  asOf?: IsoDateTime;
}

export type EasAttestationKind = "capability" | "fill_history" | "trust_reference" | "identity";

/** Base Sepolia or local fork only. Mainnet (8453) is intentionally not representable. */
export type AllowedEasChainId = 84532 | 31337;

export interface EasAttestationRef {
  kind: EasAttestationKind;
  chainId: AllowedEasChainId;
  schemaUid: Bytes32;
  attestationUid: Bytes32;
  refUid?: Bytes32;
  attester: EvmAddress;
  attestedAt: IsoDateTime;
  revoked: boolean;
  revokedAt?: IsoDateTime | null;
  /** Hash of the off-chain record the attestation commits to. */
  recordHash?: Bytes32;
  /** Attester is independent of the agent (self-attested = false). */
  independent?: boolean;
  alpRecordId?: string;
  /** On-chain expiration time, if known (null/undefined = no expiry known). Phase 3 addition. */
  expiresAt?: IsoDateTime | null;
  /** Result of the last read-only on-chain verification, if one was performed. Phase 3 addition. */
  verification?: EasVerificationSummary;
}

/** Outcome of an on-chain (read-only) check of one attestation. Phase 3 addition. */
export type EasVerificationStatus =
  | "verified"
  | "not_found"
  | "revoked"
  | "expired"
  | "attester_mismatch"
  | "schema_mismatch"
  | "recipient_mismatch"
  | "record_hash_mismatch"
  | "uid_mismatch"
  | "invalid_uid"
  | "chain_not_allowed"
  | "reader_unavailable"
  | "read_error";

/** Individual findings; one verification can have several. */
export type EasMismatch =
  | "revoked"
  | "expired"
  | "attester"
  | "schema"
  | "recipient"
  | "record_hash"
  | "ref_uid"
  | "uid";

export interface EasVerificationSummary {
  status: EasVerificationStatus;
  checkedAt: IsoDateTime;
  mismatches: EasMismatch[];
}

export type WalletAction = "x402_pay" | "hire_agent" | "quote" | "attest";

/** Public policy metadata only. Contains no key material. */
export interface RestrictedPolicyMetadata {
  mode: "trade_only" | "x402_pay_only" | "unrestricted_not_allowed";
  allowedActions: WalletAction[];
  /** Must include: withdraw, transfer, export_key, approve_delegate. */
  deniedActions: string[];
  perTxLimitUsdc: DecimalString;
  dailyLimitUsdc: DecimalString;
  payeeAllowlist?: SolanaAddress[];
  validUntil?: IsoDateTime;
  approvedByOwnerAddress?: SolanaAddress;
}

export interface WalletPublicInfo {
  solanaPaymentAddress: SolanaAddress;
  baseAttestationAddress?: EvmAddress;
  restrictedPolicy: RestrictedPolicyMetadata;
}

/** The agent capability profile (camelCase view of the JSON Schema). */
export interface AgentCapabilityProfile {
  schemaVersion: "0.1.0";
  agentId: string;
  displayName?: string;
  externalRefs?: Record<string, string>;
  /** Union of service capability tags, denormalised for Layer-1 filtering. */
  capabilityTypes: CapabilityType[];
  services: AgentService[];
  historicalQuality: HistoricalQuality;
  easAttestations: EasAttestationRef[];
  wallet: WalletPublicInfo;
  updatedAt?: IsoDateTime;
}

/* ------------------------------------------------------------------ */
/* Layer 1 — Functional matching (hard filters)                       */
/* ------------------------------------------------------------------ */

/** What the buyer needs. Everything here is a hard constraint for Layer 1. */
export interface TaskRequirements {
  /** Capabilities that must ALL be provided by the same service (default) — see allowSplit. */
  requiredCapabilities: CapabilityType[];
  /** If true, capabilities may be covered by different services of one agent. Default false. */
  allowSplit?: boolean;
  /** Format the buyer will send. A service is compatible if it accepts at least one of these. */
  inputFormat?: { mimeTypes: string[]; protocol?: WireProtocol; jsonSchema?: Record<string, unknown> };
  /** Formats the buyer can consume. A service is compatible if it produces at least one. */
  acceptableOutputMimeTypes?: string[];
  /** Acceptable protocols; empty/undefined = any. */
  protocols?: WireProtocol[];
  /** SLA bounds (ms). Compared to declared latency, and measured latency when present. */
  maxP50Ms?: number;
  maxP95Ms?: number;
  maxTimeoutMs?: number;
  /** Hard budget cap per task in USDC; compared with the service's best-case price. */
  budgetCapUsdc: DecimalString;
  /** Minimum EAS evidence required (see EasRequirement). */
  minEas?: EasRequirement;
  /** Only services with status "active" (default true). */
  activeOnly?: boolean;
}

export interface EasRequirement {
  /** Required attestation kinds, e.g. ["capability"]. */
  kinds: EasAttestationKind[];
  /** Minimum count of non-revoked, verified attestations per required kind. Default 1. */
  minCountPerKind?: number;
  /** Require the attester to be independent of the agent. */
  requireIndependent?: boolean;
  /** Accepted EAS schema UIDs; empty/undefined = any schema accepted by the verifier. */
  allowedSchemaUids?: Bytes32[];
  /** Maximum age of the newest qualifying attestation, in seconds. */
  maxAgeSeconds?: number;
  chainId: AllowedEasChainId;
}

/** A (agent, service) pair that passed Layer 1. */
export interface EligibleCandidate {
  agentId: string;
  serviceId: string;
  profile: AgentCapabilityProfile;
  service: AgentService;
  /** Lowest price the service could charge for one task, used against the budget cap. */
  bestCasePriceUsdc: DecimalString;
  /** EAS refs that satisfied minEas, if any were required. */
  qualifyingAttestations: EasAttestationRef[];
}

export type RejectionReason =
  | "capability_missing"
  | "input_format_incompatible"
  | "output_format_incompatible"
  | "protocol_unsupported"
  | "latency_exceeds_bound"
  | "over_budget"
  | "service_inactive"
  | "eas_requirement_unmet"
  | "attestation_revoked_or_unverified";

export interface RejectedCandidate {
  agentId: string;
  serviceId?: string;
  reasons: RejectionReason[];
  detail?: string;
}

export interface FunctionalMatchResult {
  eligible: EligibleCandidate[];
  /** Kept so every exclusion is explainable and auditable. */
  rejected: RejectedCandidate[];
}

/** Layer 1: filter by capability, format, protocol, SLA, budget and minimum EAS evidence. */
export interface IFunctionalMatcher {
  match(
    requirements: TaskRequirements,
    candidates: readonly AgentCapabilityProfile[],
  ): Promise<FunctionalMatchResult>;
}

/* ------------------------------------------------------------------ */
/* Layer 2 — Price & quality matching (soft ranking)                  */
/* ------------------------------------------------------------------ */

/** Weights are non-negative; the engine normalises them to sum to 1 and echoes the result. */
export interface ScoringWeights {
  price: number;
  latency: number;
  historicalQuality: number;
}

export interface PriceQuoteInput {
  agentId: string;
  serviceId: string;
  /** Quote obtained for this task (dynamic quote), if the service supports it. */
  quotedPriceUsdc?: DecimalString;
  quoteId?: string;
  quoteExpiresAt?: IsoDateTime;
}

export interface ScoringOptions {
  weights: ScoringWeights;
  /** Prefer verified quality; if false, self-reported quality is ignored. Default: use verified only. */
  qualitySource?: "verified_only" | "verified_then_self_reported_discounted";
  /** Candidates with fewer verified jobs get their quality score shrunk towards the prior. */
  minVerifiedJobsForFullWeight?: number;
  /** Prior quality (0..1) used for cold-start. */
  coldStartQualityPrior?: number;
  /** Max results to return. */
  limit?: number;
}

export interface ScoreComponent {
  /** The raw input, e.g. price in USDC or latency in ms. */
  raw: number | null;
  /** Normalised to 0..1, higher is better. */
  normalized: number;
  /** Weight actually applied (after normalisation). */
  weight: number;
  /** normalized * weight. */
  contribution: number;
  /** Human-readable explanation of how normalized was computed. */
  note: string;
}

export interface ScoreBreakdown {
  price: ScoreComponent;
  latency: ScoreComponent;
  historicalQuality: ScoreComponent;
  /** Sum of contributions, 0..1. */
  total: number;
  /** Which data the quality component used. */
  qualityBasis: "verified" | "self_reported_discounted" | "prior";
  /** Which latency figure was used. */
  latencyBasis: "measured" | "declared";
  /** Price actually used (quote if present, else best-case static price). */
  effectivePriceUsdc: DecimalString;
}

export interface RankedCandidate {
  rank: number;
  candidate: EligibleCandidate;
  score: ScoreBreakdown;
}

export interface PriceMatchResult {
  ranked: RankedCandidate[];
  /** Weights after normalisation, echoed for auditability. */
  appliedWeights: ScoringWeights;
  /** Identifier of the scoring algorithm and version, so results are reproducible. */
  algorithm: string;
  generatedAt: IsoDateTime;
}

/** Layer 2: rank Layer-1 survivors by price, latency and historical fill quality. */
export interface IPriceMatcher {
  rank(
    eligible: readonly EligibleCandidate[],
    quotes: readonly PriceQuoteInput[],
    options: ScoringOptions,
  ): Promise<PriceMatchResult>;
}

/* ------------------------------------------------------------------ */
/* Layer 3 — Semantic similarity (OPTIONAL, disabled by default)       */
/* ------------------------------------------------------------------ */

/**
 * Vector produced by an ITextEmbedder. Dense (number[]) for neural embedders, sparse (term -> weight) for TF-IDF.
 * Both vectors of a comparison must be of the same kind (and dense ones of the same length).
 */
export type TextVector = readonly number[] | ReadonlyMap<string, number>;

/**
 * Pluggable local text embedder. The built-in default is TF-IDF (zero dependencies); a local
 * sentence-transformers / ONNX model can implement this interface without any change to callers.
 * Implementations MUST be local (no network), deterministic for the same input, and must not read keys.
 */
export interface ITextEmbedder {
  /** Stable identifier recorded in results, e.g. "tfidf-cosine-v1" or "onnx:multilingual-e5-small". */
  readonly id: string;
  /**
   * Embed a batch. Result i corresponds to texts[i]; texts[0] is the query, the rest are candidate documents,
   * so corpus-aware embedders (TF-IDF) may fit on the whole batch. Dense embedders can ignore that.
   */
  embed(texts: readonly string[]): TextVector[] | Promise<TextVector[]>;
}

/** One text to compare against the query. 'id' must be unique within a request. */
export interface SemanticMatchCandidate {
  id: string;
  text: string;
  /** Echoed back in scores and rejections (optional convenience for callers). */
  agentId?: string;
  serviceId?: string;
}

export interface SemanticMatchRequest {
  queryText: string;
  candidates: readonly SemanticMatchCandidate[];
  /** In [0, 1]; a candidate passes when similarity >= minSimilarity. Default: the matcher's configured default (0). */
  minSimilarity?: number;
}

export interface SemanticMatchScore {
  id: string;
  agentId?: string;
  serviceId?: string;
  /** Cosine similarity clamped to [0, 1]. */
  similarity: number;
  /** 1-based position among the matches that passed the threshold. */
  rank: number;
}

export type SemanticRejectionReason = "below_min_similarity" | "empty_query" | "empty_candidate_text";

/** Auditable threshold (or input) rejection; similarity is still reported where it was computed. */
export interface SemanticRejectedCandidate {
  id: string;
  agentId?: string;
  serviceId?: string;
  similarity: number;
  reasons: SemanticRejectionReason[];
  detail?: string;
}

export interface SemanticMatchResult {
  /** Candidates that passed the threshold, ranked by similarity (desc), ties by id. */
  matches: SemanticMatchScore[];
  rejected: SemanticRejectedCandidate[];
  /** Threshold actually applied. */
  minSimilarity: number;
  embedderId: string;
  algorithm: string;
}

/** Layer 3 matcher: score demand text against agent/service text. Pure and local. */
export interface ISemanticMatcher {
  match(request: SemanticMatchRequest): Promise<SemanticMatchResult>;
}

/** How Layer 3 orders the candidates that passed the similarity threshold. */
export type SemanticRerankMode = "none" | "blend" | "semantic_only";

/**
 * Layer 3 switch and settings. Layer 3 runs ONLY when enabled === true; any other value (or omitting this)
 * leaves Layer 1 + Layer 2 behaviour and results exactly as before.
 */
export interface SemanticLayerOptions {
  enabled?: boolean;
  /** Demand text. Required (non-blank) when enabled. */
  queryText?: string;
  /** In [0, 1]. Default 0 (rank only, filter nothing except unscorable candidates). */
  minSimilarity?: number;
  /**
   * "blend" (default): final = (1 - semanticWeight) * layer2.total + semanticWeight * similarity.
   * "semantic_only": final = similarity (ties by layer-2 total, then price, then ids).
   * "none": keep Layer 2 order and score; only apply the threshold.
   */
  rerank?: SemanticRerankMode;
  /** In [0, 1], used by "blend". Default 0.3. */
  semanticWeight?: number;
}

export interface SemanticRankedCandidate {
  /** Final rank after Layer 3. */
  rank: number;
  candidate: EligibleCandidate;
  /** Layer-2 rank and breakdown, unchanged. */
  layer2Rank: number;
  price: ScoreBreakdown;
  semantic: SemanticMatchScore;
  /** Score used for the final order (see SemanticLayerOptions.rerank). */
  finalScore: number;
}

export interface SemanticLayerResult {
  /** Final ordering after the threshold and re-ranking (ScoringOptions.limit is applied here when Layer 3 is on). */
  ranked: SemanticRankedCandidate[];
  /** Layer-2 survivors removed by Layer 3, with auditable reasons. */
  rejected: SemanticRejectedCandidate[];
  applied: { minSimilarity: number; rerank: SemanticRerankMode; semanticWeight: number; embedderId: string; algorithm: string };
}

/** Layers composed (Layer 3 optional). Each layer only ever sees the previous layer's survivors. */
export interface TwoLayerMatchResult {
  functional: FunctionalMatchResult;
  price: PriceMatchResult;
  /** Present ONLY when Layer 3 was explicitly enabled; absent otherwise. */
  semantic?: SemanticLayerResult;
}

export interface ITwoLayerMatchingEngine {
  match(
    requirements: TaskRequirements,
    candidates: readonly AgentCapabilityProfile[],
    options: ScoringOptions,
    quotes?: readonly PriceQuoteInput[],
    semanticOptions?: SemanticLayerOptions,
  ): Promise<TwoLayerMatchResult>;
}

/* ------------------------------------------------------------------ */
/* Boundary stubs (placeholders, to be refined in Phase 2)            */
/* ------------------------------------------------------------------ */

/** Action a wallet-bound agent wants to perform. */
export interface WalletActionRequest {
  agentId: string;
  action: string;
  /** Payee address, when the action moves value. */
  payee?: SolanaAddress;
  amountUsdc?: DecimalString;
  /** Job or quote this action belongs to. */
  referenceId?: string;
  requestedAt: IsoDateTime;
}

export type PolicyDenialReason =
  | "action_not_allowed"
  | "action_denied_list"
  | "per_tx_limit_exceeded"
  | "daily_limit_exceeded"
  | "payee_not_allowlisted"
  | "policy_expired"
  | "policy_missing"
  /** Added in Phase 2: malformed or missing amount/payee on a value-moving action. */
  | "invalid_request";

export interface PolicyDecision {
  allowed: boolean;
  reasons: PolicyDenialReason[];
  /** Remaining daily allowance after this action, if allowed. */
  remainingDailyUsdc?: DecimalString;
}

/**
 * Hyperliquid-API-wallet-style restricted wallet policy: the agent key may only
 * pay x402 / hire; withdraw, transfer, export_key and approve_delegate are always denied.
 * Evaluates a request against a policy. It never signs and never holds keys.
 */
export interface IRestrictedWalletPolicy {
  /** The policy that applies to this agent, from public metadata. */
  getPolicy(agentId: string): Promise<RestrictedPolicyMetadata | null>;
  /** Decide whether a request is permitted. MUST deny anything in the always-denied list. */
  evaluate(request: WalletActionRequest): Promise<PolicyDecision>;
  /** Record spend after a permitted action settled (for daily accounting). */
  recordSpend(agentId: string, amountUsdc: DecimalString, at: IsoDateTime): Promise<void>;
}

export interface EasVerificationResult {
  attestationUid: Bytes32;
  /** Found on-chain at the stated chain. */
  exists: boolean;
  revoked: boolean;
  /** Attester wallet equals the one claimed in the profile. */
  attesterMatches: boolean;
  /** schema_uid matches. */
  schemaMatches: boolean;
  /** recordHash matches the off-chain record, if one was supplied. */
  recordHashMatches?: boolean;
  checkedAt: IsoDateTime;
  /** Always states the limit: an attestation proves who signed what, not that it is true. */
  disclaimer: string;
  error?: string;
  /** Phase 3 additions (optional, so existing producers/consumers keep compiling). */
  status?: EasVerificationStatus;
  chainId?: number;
  /** Every finding, not just the first. Empty when status is "verified". */
  mismatches?: EasMismatch[];
  /** Recipient equals the expected recipient; undefined when no expectation was given. */
  recipientMatches?: boolean;
  /** What the chain actually says (read-only). Present only when the attestation was found. */
  onChain?: EasOnChainSnapshot;
  /** Things that could not be checked (for example expiry when the reader does not expose it). */
  notes?: string[];
}

export interface EasOnChainSnapshot {
  uid: Bytes32;
  schemaUid: Bytes32;
  attester: EvmAddress;
  recipient: EvmAddress;
  refUid?: Bytes32;
  issuedAt: IsoDateTime;
  /** null = no expiry; undefined = reader did not provide it. */
  expiresAt?: IsoDateTime | null;
  revoked: boolean;
  revokedAt: IsoDateTime | null;
}

/** Reads and verifies EAS attestations on Base Sepolia / local fork. Read-only. */
export interface IEasTrustVerifier {
  verify(ref: EasAttestationRef, expectedRecordHash?: Bytes32): Promise<EasVerificationResult>;
  /** Filter a profile's attestations down to those satisfying a requirement. */
  qualify(
    profile: AgentCapabilityProfile,
    requirement: EasRequirement,
  ): Promise<{ satisfied: boolean; qualifying: EasAttestationRef[]; results: EasVerificationResult[] }>;
}

export type AcrLedgerEventType =
  | "quote_accepted"
  | "payment_authorized"
  | "job_completed"
  | "settlement_recorded"
  | "dispute_opened"
  | "refund_recorded";

export interface AcrLedgerEvent {
  eventType: AcrLedgerEventType;
  /** Deterministic, e.g. "acr:<jobId>:<eventType>". Prevents duplicate bookkeeping. */
  idempotencyKey: string;
  jobId: string;
  buyerAgentId: string;
  sellerAgentId: string;
  amount: DecimalString;
  currency: "USDC";
  /** Platform fee, if any, as reported by the settlement source. */
  feeAmount?: DecimalString;
  /** On-chain evidence, e.g. Solana tx signature. */
  paymentEvidence?: { chain: string; txId: string };
  occurredAt: IsoDateTime;
  /** Optional links to EAS attestations for the same job. */
  attestationUids?: Bytes32[];
}

export interface LedgerPublishResult {
  accepted: boolean;
  /** True when the idempotency key was already recorded. */
  duplicate: boolean;
  ledgerRecordId?: string;
  error?: string;
  /** Phase 3 additions (optional). */
  httpStatus?: number;
  /** True for network errors, HTTP 5xx and 429: the caller may retry the same event (idempotent). */
  retryable?: boolean;
}

/** Pushes trade/settlement events to Ledger Staff for double-entry bookkeeping. */
export interface ILedgerWebhookPublisher {
  publish(event: AcrLedgerEvent): Promise<LedgerPublishResult>;
}
