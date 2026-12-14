/**
 * ACR responsibility layer — DESIGN DRAFT v0.1 (for Bruce's review). TYPES ONLY.
 *
 * Companion to acr/docs/responsibility-layer.md. No implementation, no legal effect, NOT legal advice.
 * Only IMPORTS types from ./matching.ts, ./capital.ts, ./contract.ts; changes nothing there.
 *
 * Everything here is NEW: no liability / SLA / dispute / attribution component exists locally. Existing reason codes that DO exist are
 * the eight codes of /workspace/verification-staff/verifier/reason_codes.py (OK, FORMAT_INVALID, HASH_MISMATCH, CONTENT_UNFAITHFUL,
 * SNAPSHOT_UNAVAILABLE, ANCHOR_UNAVAILABLE, JUDGE_UNAVAILABLE, CHECK_NOT_RUN); every code proposed in this file is NEW.
 * Every number (multiples, caps, thresholds) is a parameter carried with a ParameterRef; no defaults exist here.
 */
import type { Bytes32, DecimalString, IsoDateTime } from "./matching.js";
import type { ParameterRef } from "./capital.js";
import type { ContractReasonCode, ServiceCategory } from "./contract.js";
import type { WaterTier } from "./custody.js";

/* ------------------------------------------------------------------ */
/* 1. Tiers and clauses                                                */
/* ------------------------------------------------------------------ */

export type LiabilityTier = "retail" | "institutional";

export type RemedyKind = "refund_of_fees" | "service_credit" | "reperformance" | "damages_within_cap" | "none";

/** A clause that goes into a micro-contract template. It is additive to MicroContractTemplate.clauses (contract.ts) and is NOT part of that type yet. */
export interface ResponsibilityClause {
  tier: LiabilityTier;
  /** Retail: standard-form terms. Institutional: negotiable. */
  negotiable: boolean;
  /** Which service categories the clause applies to (contract.ts ServiceCategory). */
  categories: ServiceCategory[];
  /** Remedies offered for a breach; retail remedies are the minimum contractual remedies, subject to mandatory law (see doc). */
  remedies: RemedyKind[];
  capPolicyId: string;
  /** Text that states the clause does not exclude liability that mandatory law (e.g. consumer guarantees) makes non-excludable. */
  mandatoryLawCarveOut: string;
  governingLawStatus: "UNDECIDED" | "DECIDED";
  legalNotice: string;
}

/** Negotiable institutional SLA terms. All targets are parameters. */
export interface SlaTerms {
  availabilityTarget?: DecimalString;
  latencyP95TargetMs?: number;
  accuracyTarget?: DecimalString;
  responseTimeSeconds?: number;
  remedySchedule: Array<{ breach: string; remedy: RemedyKind; creditFraction?: DecimalString }>;
  negotiatedCapPolicyId?: string;
}

/* ------------------------------------------------------------------ */
/* 2. Liability caps                                                   */
/* ------------------------------------------------------------------ */

export type CapBasis = "per_call_multiple" | "monthly_aggregate" | "hybrid_min" | "hybrid_max";

export interface LiabilityCapPolicy {
  policyId: string;
  basis: CapBasis;
  parameters: ParameterRef;
  /** k: multiple of the call amount used by per_call_multiple and the hybrid bases. */
  perCallMultiple?: DecimalString;
  /** M: aggregate cap per calendar month (or other period) per (seller, buyer) pair, in USDC. */
  monthlyAggregateCap?: DecimalString;
  /** Optional absolute floor / ceiling, in USDC. */
  absoluteFloor?: DecimalString;
  absoluteCeiling?: DecimalString;
  /** Tier-dependent multiplier applied to the cap: yellow/red pool lowers offered caps. Keyed by pool tier. */
  tierMultiplier?: Partial<Record<WaterTier, DecimalString>>;
}

export interface LiabilityCapInput {
  /** Amount of the call that is the subject of the claim (P). */
  callAmount: DecimalString;
  /** Sum of amounts already paid out under the aggregate cap in the same period (used). */
  aggregateUsedInPeriod: DecimalString;
  /** Proven loss claimed (L). The payout never exceeds proven loss. */
  provenLoss: DecimalString;
  /** Current pool tier, when the policy is tier-dependent. */
  poolTier?: WaterTier;
}

export interface LiabilityCapResult {
  policyId: string;
  /** The cap that applies before proven loss. */
  applicableCap: DecimalString;
  /** min(provenLoss, applicableCap). */
  payable: DecimalString;
  /** Components used to derive applicableCap, for audit. */
  components: { perCallCap?: DecimalString; aggregateRemaining?: DecimalString; tierMultiplier?: DecimalString };
  parameters: ParameterRef;
  warnings: string[];
}

export interface ILiabilityCapCalculator {
  /** Pure. */
  compute(policy: LiabilityCapPolicy, input: LiabilityCapInput): LiabilityCapResult;
}

/* ------------------------------------------------------------------ */
/* 3. Disputes and the per-contract arbitration choice                 */
/* ------------------------------------------------------------------ */

export type DisputeStatus = "opened" | "evidence_collected" | "decided" | "closed" | "rejected";

/**
 * Bruce's rule: each contract fixes EXACTLY ONE arbitration venue at signing: on-chain OR off-chain. A dispute never goes through both.
 * "hybrid" (small claims on-chain, larger ones off-chain) is therefore NOT a venue: amount thresholds may only decide which venue a
 * TEMPLATE defaults to / allows BEFORE signing.
 */
export type ArbitrationVenue = "onchain" | "offchain";

/** Written into the micro-contract body, hence covered by contractHash and both signatures. */
export interface ArbitrationChoice {
  venue: ArbitrationVenue;
  /** How the venue was decided before signing. */
  chosenBy: "template_default" | "parties_negotiated";
  /** For offchain: the named arbitration body / ruleset (a parameter; undecided in this draft). For onchain: the deterministic rule set id. */
  venueRef: string;
  /** True once both parties have signed the contract that contains this choice. After that the choice is immutable for the life of the contract. */
  fixedAtSigning: boolean;
}

/** Template-level rule that sets the DEFAULT / ALLOWED venue before signing. Thresholds are parameters. */
export interface ArbitrationTemplateRule {
  parameters: ParameterRef;
  defaultVenue: ArbitrationVenue;
  allowedVenues: ArbitrationVenue[];
  /** Optional: contracts whose agreed price is above this amount (USDC) default to the other venue. Only affects the pre-signing default. */
  defaultOffchainAboveAmount?: DecimalString;
}

export interface EvidenceRef {
  kind: "contract_hash" | "eas_attestation" | "alp_record" | "settlement_gate_decision" | "verification_verdict" | "delivery_notice" | "acceptance_notice" | "other";
  ref: string;
  sha256?: Bytes32;
}

export interface DisputeCase {
  disputeId: string;
  jobId: string;
  contractHash?: Bytes32;
  claimantId: string;
  respondentAgentId: string;
  tier: LiabilityTier;
  amountClaimed: DecimalString;
  status: DisputeStatus;
  evidence: EvidenceRef[];
  openedAt: IsoDateTime;
  /** Copy of the choice fixed in the signed contract. A dispute without it cannot be routed. */
  arbitration?: ArbitrationChoice;
}

export interface ArbitrationRoute {
  /** Exactly the venue fixed in the contract. */
  venue: ArbitrationVenue | "unroutable";
  reasons: ResponsibilityReasonCode[];
}

export interface IArbitrationRouter {
  /** Returns the venue fixed at signing; never switches venue because of the amount or the evidence. */
  route(dispute: DisputeCase): ArbitrationRoute;
}

/* ------------------------------------------------------------------ */
/* 4. Attribution of responsibility                                    */
/* ------------------------------------------------------------------ */

export type ResponsibleParty = "developer" | "deployer" | "model_provider" | "seller_agent_operator" | "buyer" | "shared" | "undetermined";

/** Provenance fields proposed as NEW attestation extension columns (draft only; nothing registered). */
export interface AgentProvenance {
  /** Hash of the agent code/artefact version that produced the output. */
  agentVersionHash?: Bytes32;
  /** Model identifier and version, as declared by the operator. */
  modelId?: string;
  modelVersion?: string;
  /** Identity of the deployer/operator that ran the agent for this job. */
  deployerId?: string;
  /** Hash of the policy (wallet policy, capability declaration, SLA) in force at the time. */
  policyHash?: Bytes32;
}

/** Evidence for one job. Each flag is a fact established by verification, not a claim by a party. undefined = unknown / not established. */
export interface LiabilityAttributionEvidence {
  jobId: string;
  contractHash?: Bytes32;
  provenance: AgentProvenance;
  /** Deployer acted outside declared capability or outside the policy in force. */
  deployerOutsideDeclaredCapability?: boolean;
  deployerViolatedPolicy?: boolean;
  /** Code actually run differs from the attested version hash. */
  deployedCodeDiffersFromAttested?: boolean;
  /** The developer shipped defective code/version (established by independent verification). */
  developerDefectEstablished?: boolean;
  /** The model provider breached its published terms (e.g. silent model change, outage against SLA). */
  modelProviderBreachedTerms?: boolean;
  /** Loss was caused by the buyer's own input/instructions or misuse. */
  buyerCausedLoss?: boolean;
  /** Output/decision that caused the loss is attributable to a specific attested component. */
  causalComponent?: "agent_code" | "model_output" | "deployment_config" | "unknown";
  evidence: EvidenceRef[];
}

export interface AttributionShare {
  party: ResponsibleParty;
  /** Fraction in [0,1] as a decimal string. Shares sum to 1. */
  share: DecimalString;
  /** True when this party is liable to the counterparty but may recover from another party (recourse). */
  hasRecourseAgainst?: ResponsibleParty[];
}

export interface AttributionResult {
  jobId: string;
  primary: ResponsibleParty;
  allocation: AttributionShare[];
  /** Ordered rule that fired. */
  ruleId: string;
  reasons: ResponsibilityReasonCode[];
  /** True when evidence was insufficient and the default allocation (deployer primary, with recourse) was applied. */
  defaultApplied: boolean;
}

export interface ILiabilityAttributor {
  /** Pure, ordered rules. */
  attribute(evidence: LiabilityAttributionEvidence): AttributionResult;
}

/* ------------------------------------------------------------------ */
/* 5. Reason codes (ALL NEW unless stated)                             */
/* ------------------------------------------------------------------ */

export type ResponsibilityReasonCode =
  | "OK" //                                            existing name (verification-staff), reused with same meaning
  | "CHECK_NOT_RUN" //                                 existing name (verification-staff)
  | "CONTRACT_MISSING" //                              proposed earlier in interfaces/contract.ts (not existing locally)
  | "CLAIM_EVIDENCE_INCOMPLETE"
  | "CLAIM_EXCEEDS_CAP"
  | "CLAIM_OUTSIDE_WINDOW"
  | "CLAIM_DUPLICATE"
  | "CLAIMANT_NOT_PARTY"
  | "POOL_TIER_BLOCKS_PAYOUT"
  | "ATTRIBUTION_EVIDENCE_INSUFFICIENT"
  | "ATTRIBUTION_CONFLICTING_EVIDENCE"
  | "ARBITRATION_VENUE_MISSING"
  | "ARBITRATION_VENUE_MISMATCH";

/** Re-exported for convenience of readers; the settlement-gate codes are defined in contract.ts. */
export type RelatedContractReasonCode = ContractReasonCode;

/* ------------------------------------------------------------------ */
/* 6. Attestation extension draft (NEW fields; nothing registered)     */
/* ------------------------------------------------------------------ */

export interface ResponsibilityEasExtensionField {
  name: "agentVersionHash" | "modelIdHash" | "deployerIdHash" | "policyHash" | "liabilityTier" | "attributionResultHash";
  solidityType: "bytes32" | "uint8";
  meaning: string;
  required: boolean;
  examplePlaceholder: string;
}
