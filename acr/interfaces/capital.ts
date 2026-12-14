/**
 * ACR capital-loop interfaces — DESIGN DRAFT v0.1 (for Bruce's review). INTERFACES ONLY.
 *
 * Companion to acr/docs/capital-loop.md. No implementation, no network, no key handling, no executable behaviour.
 * Additive: this file only IMPORTS types from ./matching.ts; it changes nothing there.
 *
 * Loop: call -> attestation -> double-entry booking -> per-agent revenue anchor -> valuation -> revenue-share rights
 *       -> distribution / reinvestment -> (Hyperliquid testnet execution layer).
 *
 * Reuse of existing types (from ./matching.ts):
 *   AcrLedgerEvent / ILedgerWebhookPublisher  - how a call is booked in Ledger Staff (implemented: src/ledger-publisher.ts)
 *   EasAttestationRef / EasVerificationResult / IEasTrustVerifier - read-only EAS checks (implemented: src/eas-verifier.ts)
 *   AllowedEasChainId                          - EAS stays on Base Sepolia (84532) / local fork (31337); mainnet not representable
 *   RestrictedPolicyMetadata / WalletActionRequest / IRestrictedWalletPolicy - wallet limits (skeleton: src/wallet-policy.ts)
 *   PriceMatchResult / ScoreBreakdown          - the matching engine's quote, cross-checked against settlement
 *
 * Hard rules reflected in the types:
 *   - Hyperliquid is TESTNET ONLY here (HlNetwork has no mainnet member), like AllowedEasChainId has no 8453.
 *   - Agent wallets can never withdraw/transfer/approve: those methods are in HlDeniedMethod (type-level list).
 *   - Self-reported and verified revenue are separate fields and are never summed.
 *   - Every number that a person has to decide is a ParameterRef / DecimalString supplied by the caller; no defaults live here.
 *   - Issuing revenue-share rights is gated (IIssuanceGate). Securities / regulatory treatment is an OPEN RISK, not solved here.
 */
import type {
  AcrLedgerEvent,
  AllowedEasChainId,
  Bytes32,
  DecimalString,
  EasAttestationRef,
  EasVerificationResult,
  EvmAddress,
  IsoDateTime,
  LedgerPublishResult,
  PriceMatchResult,
  RestrictedPolicyMetadata,
  SolanaAddress,
} from "./matching.js";

/* ------------------------------------------------------------------ */
/* 0. Shared                                                           */
/* ------------------------------------------------------------------ */

/** Half-open time window [from, to). Ledger Staff's views bucket by Australia/Sydney (schema_v1.sql v_pnl_by_day); ISO strings carry their own offset. */
export interface TimeWindow {
  from: IsoDateTime;
  to: IsoDateTime;
}

/**
 * A value that a human must decide. It is carried by name so results can say which parameter set produced them.
 * No default is provided anywhere in this file.
 */
export interface ParameterRef {
  /** Identifier of the parameter set that was approved, e.g. a git commit or a ledger evolution record id. */
  parameterSetId: string;
  /** Who approved it. Empty/unknown means "placeholder, not approved" and consumers must treat the result as indicative only. */
  approvedBy?: string;
  approvedAt?: IsoDateTime;
}

/** Account codes. Existing ones come from ALP's migration (ledger/alp/migrations/001_alp_init.sql); proposed ones are marked in the doc. */
export type AccountCode = string;

/** One balanced posting line, in the shape ALP's record_economic_event accepts (account_code + debit|credit). */
export interface PostingLine {
  accountCode: AccountCode;
  debit?: DecimalString;
  credit?: DecimalString;
  memo?: string;
}

/** Who the counterparty is, from the network's point of view. Intra-network calls must be eliminated in consolidation. */
export type CounterpartyClass = "external" | "network_internal" | "treasury_funded" | "unknown";

/* ------------------------------------------------------------------ */
/* 1. Call -> receipt -> attested record                               */
/* ------------------------------------------------------------------ */

/** Metered consumption for one call. Provider-reported or self-reported; it is evidence, not proof. */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  model?: string;
  /** Who produced these numbers. "self_reported" never counts as verified. */
  source: "self_reported" | "platform_observed" | "provider_invoice";
}

/** Cost lines the seller bore for this call (maps to ALP categories api_llm_expense / compute_expense / task_execution_cost). */
export interface CallCosts {
  apiLlmCost?: DecimalString;
  computeCost?: DecimalString;
  taskExecutionCost?: DecimalString;
}

/** On-chain (or other) proof that value actually moved. Same shape as AcrLedgerEvent.paymentEvidence. */
export interface SettlementEvidence {
  chain: string;
  txId: string;
}

/**
 * Everything known about ONE call at settlement time, before bookkeeping. It is the unit that gets booked and attested.
 * Prices come from the matching engine's quote; settlement is cross-checked against it.
 */
export interface CallReceipt {
  /** Globally unique. Deterministic idempotency keys are derived from it (see AcrLedgerEvent.idempotencyKey). */
  callId: string;
  /** Matches AcrLedgerEvent.jobId, so ACR events and receipts join on one key. */
  jobId: string;
  buyerAgentId: string;
  sellerAgentId: string;
  /** Gross price paid by the buyer (AcrLedgerEvent.amount semantics). */
  grossAmount: DecimalString;
  currency: "USDC";
  /** Platform fee deducted from the seller's proceeds (AcrLedgerEvent.feeAmount semantics). */
  feeAmount?: DecimalString;
  sellerCosts?: CallCosts;
  usage?: TokenUsage;
  settlement?: SettlementEvidence;
  /** Price the matching engine quoted for this (agent, service); settlement is compared against it. */
  matchedQuote?: {
    quoteId?: string;
    quotedPriceUsdc: DecimalString;
    /** From PriceMatchResult.algorithm, so the quote is reproducible. */
    matchingAlgorithm: PriceMatchResult["algorithm"];
  };
  /** Classification of the buyer relative to the network. Set by the screening step, never by the seller. */
  counterpartyClass: CounterpartyClass;
  occurredAt: IsoDateTime;
}

/** How the call was anchored on EAS. Per-call on-chain attestation costs ~0.65-0.82M gas each (ledger/alp/REPORT.md), so batches are expected. */
export type AttestationMode =
  | { mode: "per_call"; attestation: EasAttestationRef }
  | {
      mode: "batched";
      /** The EAS attestation that commits to the batch root. */
      batchAttestation: EasAttestationRef;
      /** SHA-256 Merkle root over the batch's record hashes (same scheme as ALP's merkleRoot/merkleProof). */
      batchRoot: Bytes32;
      /** Sibling hashes from this call's leaf to batchRoot. */
      merkleProof: Bytes32[];
      leafIndex: number;
    }
  | { mode: "none" };

/** Reference to Ledger Staff's booking of the call. */
export interface LedgerBookingRef {
  /** ALP alp.records.record_id of the economic record (LedgerPublishResult.ledgerRecordId). */
  alpRecordId: string;
  /** ledger.journal_entries.id when the event was valuation_kind "real" and posted. */
  journalEntryId?: string;
  idempotencyKey: string;
  /** Which side's book this entry sits in (ALP books from one agent's perspective). */
  bookedForAgentId: string;
  /** ALP valuation kind. Only "real" can ever enter a revenue anchor. */
  valuationKind: "real" | "simulated" | "hypothetical";
  /** ALP records authored by the agent itself are self-reported. */
  selfReported: boolean;
}

/** An independent check by Verification Staff (ALP submit_verification), never by the record's author. */
export interface IndependentVerificationRef {
  verifierAgentId: string;
  alpVerificationRecordId: string;
  passed: boolean;
  /** 0..1 */
  confidence: number;
  independent: boolean;
}

/** Why a record is, or is not, allowed into a revenue anchor. A record has exactly one status; the first failing rule wins. */
export type AnchorEligibility =
  | "verified" //                    settled + real + EAS verified + independent verification passed
  | "attested_only" //               settled + real + EAS verified, no independent verification yet
  | "excluded_self_reported"
  | "excluded_not_real" //           simulated / hypothetical
  | "excluded_unsettled"
  | "excluded_no_evidence"
  | "excluded_attestation_unverified" // revoked / not found / mismatch / chain not allowed
  | "excluded_wash_suspect"
  | "excluded_reversed" //           refund / correction reversed the entry
  | "excluded_internal"; //          network-internal call, eliminated in consolidation

export interface AttestedCallRecord {
  receipt: CallReceipt;
  ledger: LedgerBookingRef;
  attestation: AttestationMode;
  /** Result of the read-only on-chain check (src/eas-verifier.ts). Absent = not yet checked. */
  easVerification?: EasVerificationResult;
  independentVerification?: IndependentVerificationRef;
  eligibility: AnchorEligibility;
  /** Human-readable, deterministic reasons behind eligibility (audit trail). */
  eligibilityReasons: string[];
  evaluatedAt: IsoDateTime;
}

/**
 * Node: turns a settled call into a booked + attested record.
 * Implementation sits on top of ILedgerWebhookPublisher (src/ledger-publisher.ts) and IEasTrustVerifier (src/eas-verifier.ts).
 */
export interface ICallRecorder {
  /** Book the call (buyer cost line + seller revenue line, each in its own agent's book) and request/collect attestation. Idempotent. */
  record(receipt: CallReceipt): Promise<{
    bookings: Array<{ events: AcrLedgerEvent[]; result: LedgerPublishResult }>;
    record: AttestedCallRecord;
  }>;
  /** Re-run the read-only EAS + verification checks and recompute eligibility. Never writes on-chain. */
  reevaluate(callId: string): Promise<AttestedCallRecord>;
}

/* ------------------------------------------------------------------ */
/* 2. Wash / self-dealing screening                                    */
/* ------------------------------------------------------------------ */

export type WashSignal =
  | "same_agent" //                 buyer == seller
  | "shared_wallet" //              same payment/attester wallet
  | "shared_owner" //               same owner / controller declared or inferred
  | "funding_graph_proximity" //    buyer funded (directly or within N hops) by seller or its owner
  | "treasury_funded" //            payer funds trace to the capital pool / treasury (circular revenue)
  | "round_trip" //                 A pays B and B pays A within a window
  | "price_off_quote" //            settlement deviates from the matching engine's quote
  | "no_independent_buyer" //       agent's revenue has too few distinct external buyers
  | "burst_pattern" //              call-rate or amount pattern inconsistent with demand
  | "refund_after_settlement";

export interface WashFinding {
  signal: WashSignal;
  /** Evidence pointers (record ids, tx ids, wallet addresses). */
  evidence: string[];
  /** 0..1, produced by a documented rule; not an unexplained model score. */
  severity: number;
  detail: string;
}

export interface WashScreenResult {
  callId: string;
  suspect: boolean;
  findings: WashFinding[];
  /** Thresholds/graph depth actually used, so the decision is reproducible. */
  parameters: ParameterRef;
}

export interface IWashTradeScreen {
  screen(record: AttestedCallRecord, context: { window: TimeWindow; recent: readonly AttestedCallRecord[] }): Promise<WashScreenResult>;
}

/* ------------------------------------------------------------------ */
/* 3. Revenue anchor                                                   */
/* ------------------------------------------------------------------ */

export interface AnchorTotals {
  /** Gross price of included calls. */
  grossRevenue: DecimalString;
  /** Gross revenue minus platform fee and seller costs of the same included calls. */
  netCashFlow: DecimalString;
  callCount: number;
  distinctBuyers: number;
}

/** Count and gross amount of calls dropped, per reason. Nothing is silently discarded. */
export type ExcludedBreakdown = Partial<Record<AnchorEligibility, { count: number; grossAmount: DecimalString }>>;

export interface ConcentrationMetrics {
  /** Largest single buyer's share of verified gross revenue, as a fraction string "0.xxx". */
  topBuyerShare: DecimalString;
  /** Herfindahl-Hirschman index over buyers' shares (0..1) as a string. */
  buyerHhi: DecimalString;
  /** Share of gross revenue whose counterparty is classified "external". */
  externalShare: DecimalString;
}

export interface CoverageMetrics {
  /** verified-or-attested gross / all booked real gross (how much of the books is backed by a verified attestation). */
  attestationCoverage: DecimalString;
  /** independently verified gross / attested gross. */
  independentVerificationCoverage: DecimalString;
}

/**
 * The verifiable revenue anchor of one agent for one closed window.
 * "verified" and "attestedOnly" and "selfReported" are separate and are never added together.
 */
export interface RevenueAnchor {
  anchorId: string;
  agentId: string;
  window: TimeWindow;
  currency: "USDC";
  verified: AnchorTotals;
  attestedOnly: AnchorTotals;
  /** Reported for transparency only. Never enters valuation. */
  selfReported: AnchorTotals;
  excluded: ExcludedBreakdown;
  concentration: ConcentrationMetrics;
  coverage: CoverageMetrics;
  /** Merkle root over the included callIds' record hashes; lets a third party recompute the anchor. */
  inclusionRoot: Bytes32;
  /** Where the totals can be re-derived in the books (ledger.journal_lines via v_pnl_by_agent-style queries, or ALP get_economic_summary). */
  ledgerBasis: { source: "ledger.journal_lines"; agentId: string; window: TimeWindow };
  /** Calls younger than this lag are not in a closed window yet (corrections/disputes can still land). Supplied by parameter. */
  finalityLag: ParameterRef;
  /** The anchor itself may be attested (Base Sepolia / local fork only). */
  anchorAttestation?: { chainId: AllowedEasChainId; attestation: EasAttestationRef };
  computedAt: IsoDateTime;
  ruleSetId: string;
}

export interface AnchorRules {
  /** Window length and finality lag are decisions, passed in. */
  window: TimeWindow;
  finalityLag: ParameterRef;
  /** Require independent verification for the "verified" bucket. If false the bucket is "attestedOnly" only. */
  requireIndependentVerification: boolean;
  /** Eliminate network-internal calls from verified totals. */
  excludeNetworkInternal: boolean;
  /** Wash screening parameters. */
  wash: ParameterRef;
}

export interface IRevenueAnchorAggregator {
  /** Build the anchor from records already evaluated for eligibility. Pure function of its inputs. */
  aggregate(agentId: string, records: readonly AttestedCallRecord[], rules: AnchorRules): Promise<RevenueAnchor>;
  /** Independent recomputation from the ledger + chain; returns the differences instead of throwing. */
  verifyAnchor(anchor: RevenueAnchor): Promise<{ matches: boolean; differences: string[]; checkedAt: IsoDateTime }>;
}

/* ------------------------------------------------------------------ */
/* 4. Revenue-share rights (financing)                                 */
/* ------------------------------------------------------------------ */

export type RightsScope =
  | { kind: "single_agent"; agentId: string }
  | { kind: "network_pool"; poolId: string; memberAgentIds: string[] };

/**
 * Terms of a revenue-share right. The legal form is NOT decided (see doc: decision 2 and the regulatory open risk).
 * A right is a claim on a share of verified net cash flow; it is not a token and it carries no governance.
 */
export interface RevenueShareTerms {
  scope: RightsScope;
  /** Fraction of the scope's distributable verified net cash flow owed to the whole issue, as a decimal string in [0,1]. */
  shareOfNetCashFlow: DecimalString;
  /** Which anchor bucket the share is computed on. "attested_only" is not allowed as a payout basis by default design. */
  basis: "verified_net_cash_flow";
  term: TimeWindow;
  /** Optional ceiling on total payouts to the issue (a cap multiple of the price paid), as a decimal string. */
  payoutCapMultiple?: DecimalString;
  /** Minimum distinct external buyers for a period to be distributable. */
  minDistinctBuyers?: number;
  transferable: boolean;
  /** How the issue is classified in the books. Depends on legal form; undecided. */
  accountingClass: "liability_like" | "equity_like" | "undecided";
}

export type RightStatus = "draft" | "blocked_by_gate" | "open" | "closed" | "defaulted";

export interface RevenueShareRight {
  rightId: string;
  terms: RevenueShareTerms;
  status: RightStatus;
  /** Registered holders. Identity/KYC handling is out of scope of this interface. */
  holders: Array<{ holderId: string; units: DecimalString }>;
  /** Price paid for the issue, in USDC. Comes from ICashflowValuator output plus a human-approved margin. */
  issuePriceUsdc?: DecimalString;
  /** Ledger records of the capital received (Dr 1110 / Cr financing account). */
  capitalReceivedRef?: LedgerBookingRef;
  createdAt: IsoDateTime;
}

export type IssuanceGateDecision =
  | { allowed: true; reviewRef: string; reviewedBy: string; reviewedAt: IsoDateTime }
  | { allowed: false; blockers: Array<"legal_review_missing" | "investor_eligibility_unchecked" | "jurisdiction_unresolved" | "terms_not_approved" | "valuation_parameters_unapproved"> };

/**
 * Gate every issuance must pass. It exists because selling revenue-share rights may be a regulated activity
 * (securities / collective investment rules). That question is open and is NOT answered by this design.
 */
export interface IIssuanceGate {
  check(terms: RevenueShareTerms, context: { valuationParams: ParameterRef }): Promise<IssuanceGateDecision>;
}

export interface IRevenueShareRegistry {
  /** Creates a draft; it only becomes "open" after IIssuanceGate allows it. */
  createDraft(terms: RevenueShareTerms): Promise<RevenueShareRight>;
  open(rightId: string, gate: IssuanceGateDecision): Promise<RevenueShareRight>;
  get(rightId: string): Promise<RevenueShareRight | null>;
  listByScope(scope: RightsScope): Promise<RevenueShareRight[]>;
  /** Only when terms.transferable. Must be recorded as a ledger event; the registry never moves funds. */
  recordTransfer(rightId: string, fromHolderId: string, toHolderId: string, units: DecimalString, at: IsoDateTime): Promise<RevenueShareRight>;
  close(rightId: string, reason: string): Promise<RevenueShareRight>;
}

/* ------------------------------------------------------------------ */
/* 5. Valuation (framework only; every parameter is supplied)          */
/* ------------------------------------------------------------------ */

/**
 * Symbolic parameters of the pricing framework (see doc section "收益分成权定价"). All are DecimalString inputs
 * carried with a ParameterRef. None has a default or a recommended value in this repository.
 */
export interface ValuationParameters {
  ref: ParameterRef;
  /** r: discount rate per period. */
  discountRatePerPeriod: DecimalString;
  /** T: number of future periods valued. */
  horizonPeriods: number;
  /** g: expected growth of verified net cash flow per period (may be negative). */
  growthPerPeriod: DecimalString;
  /** Haircut coefficients; each maps one measured risk metric to a fraction in [0,1]. */
  concentrationHaircut: { coefficient: DecimalString; floor: DecimalString };
  volatilityHaircut: { coefficient: DecimalString; floor: DecimalString };
  coverageHaircut: { coefficient: DecimalString; floor: DecimalString };
  trackRecordHaircut: { minPeriodsForNoHaircut: number; coefficient: DecimalString };
  /** Number of trailing closed anchors used as the base. */
  baseWindowCount: number;
}

export interface ValuationInputs {
  right: RevenueShareTerms;
  /** Trailing closed anchors, oldest first. Only the "verified" bucket is read. */
  anchors: readonly RevenueAnchor[];
  asOf: IsoDateTime;
}

export interface ValuationComponent {
  name: string;
  /** The measured metric (from the anchors) that drove this component, as a string for exactness. */
  metric: DecimalString;
  /** Resulting multiplier or amount, as a string. */
  effect: DecimalString;
  note: string;
}

export interface ValuationResult {
  /** Indicative value of the whole issue, USDC. */
  valueUsdc: DecimalString;
  /** Base (undiscounted, un-haircut) expected distributable cash flow per period. */
  baseCashFlowPerPeriod: DecimalString;
  haircuts: ValuationComponent[];
  /** Formula identifier + version, so the number is reproducible. */
  formulaId: string;
  parameters: ParameterRef;
  /** "indicative" whenever parameters are not approved or the track record is shorter than the approved minimum. */
  quality: "indicative" | "approved_parameters";
  warnings: string[];
  asOf: IsoDateTime;
}

export interface ICashflowValuator {
  value(inputs: ValuationInputs, params: ValuationParameters): Promise<ValuationResult>;
}

/* ------------------------------------------------------------------ */
/* 6. Distribution                                                     */
/* ------------------------------------------------------------------ */

/** New capital-loop ledger events. They reuse ALP's record_economic_event with explicit lines (category "liability"/"asset" need lines). */
export type CapitalEventType =
  | "capital_received"
  | "revenue_share_accrued"
  | "revenue_share_paid"
  | "reinvestment_allocated"
  | "vault_funding_transfer"
  | "vault_realized_pnl";

export interface CapitalLedgerEvent {
  eventType: CapitalEventType;
  /** Deterministic, e.g. "acr:capital:<rightId>:<period>:<eventType>". */
  idempotencyKey: string;
  /** The ALP agent whose book this sits in (e.g. a registered "capital-pool" agent). */
  bookedForAgentId: string;
  amount: DecimalString;
  currency: "USDC";
  lines: PostingLine[];
  /** Real events need evidence in ALP (tx hash, statement, anchor id). */
  evidence: Array<{ kind: string; ref: string; sha256?: string }>;
  occurredAt: IsoDateTime;
  memo?: string;
}

export interface DistributionStatement {
  statementId: string;
  rightId: string;
  period: TimeWindow;
  /** The anchor(s) the amount was computed from. A statement without an anchor is invalid. */
  anchorIds: string[];
  /** Verified net cash flow of the period (from the anchors). */
  basisNetCashFlow: DecimalString;
  /** basisNetCashFlow * shareOfNetCashFlow, before reserve and cap. */
  grossEntitlement: DecimalString;
  reserveRetained: DecimalString;
  cappedBy?: "payout_cap" | "min_distinct_buyers" | "no_verified_cash";
  payable: DecimalString;
  perHolder: Array<{ holderId: string; amount: DecimalString }>;
  /** Events that would be booked; computing the statement never books anything by itself. */
  events: CapitalLedgerEvent[];
  computedAt: IsoDateTime;
}

export interface IDistributionEngine {
  /** Pure computation. Moves no funds. */
  compute(right: RevenueShareRight, period: TimeWindow, anchors: readonly RevenueAnchor[], reserve: ParameterRef): Promise<DistributionStatement>;
}

/* ------------------------------------------------------------------ */
/* 7. Reinvestment                                                     */
/* ------------------------------------------------------------------ */

export type ReinvestmentTarget = "agent_working_capital" | "execution_vault" | "reserve" | "holder_distribution";

export interface ReinvestmentInputs {
  /** Cash available after distribution obligations. */
  distributableCash: DecimalString;
  /** Verified net cash flow of the period and its trend. */
  anchors: readonly RevenueAnchor[];
  vaultState?: VaultStateSnapshot;
  asOf: IsoDateTime;
}

export interface ReinvestmentAllocation {
  target: ReinvestmentTarget;
  amount: DecimalString;
  /** True when carrying it out needs a signature that agents must never hold (any move across the owner/master boundary or across chains). */
  requiresOwnerSignature: boolean;
  reason: string;
}

export interface ReinvestmentDecision {
  allocations: ReinvestmentAllocation[];
  /** Sum of allocations; must equal distributableCash. */
  total: DecimalString;
  /** Rules/limits applied (caps per target, drawdown stops, kill switch state). */
  parametersUsed: ParameterRef;
  blockedBy: Array<"kill_switch" | "drawdown_stop" | "vault_cap_reached" | "anchor_unverified" | "owner_approval_pending">;
}

export interface IReinvestmentPolicy {
  /** Produces a PLAN. It never moves funds; steps with requiresOwnerSignature need a human-held key. */
  decide(inputs: ReinvestmentInputs, parameters: ParameterRef): Promise<ReinvestmentDecision>;
}

/* ------------------------------------------------------------------ */
/* 8. Hyperliquid execution layer (TESTNET ONLY)                       */
/* ------------------------------------------------------------------ */

/** Mainnet is deliberately not representable. */
export type HlNetwork = "testnet";

export type VaultRole = "owner_master" | "vault_leader" | "agent_wallet" | "depositor";

/**
 * Exchange methods/actions that an agent wallet may NEVER be allowed to request. Mirrors BLOCKED_METHODS / BLOCKED_ACTION_TYPES in
 * hyperliquid-lab/bot/safety.py. vaultTransfer and subAccountTransfer are listed because the official Python SDK signs them with
 * the same L1 scheme that agent wallets use (hyperliquid-python-sdk exchange.py), so the protocol alone may not stop an agent from signing them.
 */
export type HlDeniedMethod =
  | "withdraw3"
  | "usdSend"
  | "spotSend"
  | "sendAsset"
  | "agentSendAsset"
  | "usdClassTransfer"
  | "vaultTransfer"
  | "subAccountTransfer"
  | "subAccountSpotTransfer"
  | "createSubAccount"
  | "approveAgent"
  | "approveBuilderFee"
  | "cDeposit"
  | "cWithdraw"
  | "tokenDelegate"
  | "convertToMultiSigUser"
  | "userSetAbstraction"
  | "agentSetAbstraction";

/** The only actions an agent wallet may be allowed to request (mirrors ALLOWED_METHODS in safety.py, in exchange-action terms). */
export type HlAgentAllowedAction = "order" | "cancel" | "cancelByCloid" | "batchModify" | "updateLeverage";

export interface VaultExecutionLimits {
  /** Same knobs as SafetyLimits in safety.py. Values are supplied by configuration; testnet demo values live in hyperliquid-lab/bot/config.py. */
  maxNotionalPerOrderUsd: DecimalString;
  maxPositionNotionalUsd: DecimalString;
  maxOpenOrders: number;
  maxDailyOrders: number;
  /** Equity-percentage caps (as in hyperliquid-lab/docs/execution-playbook.md section 3), supplied by configuration. */
  maxTotalExposureFractionOfEquity?: DecimalString;
  maxDailyLossFractionOfEquity?: DecimalString;
  maxLeverage: number;
  /** Agent-wallet validity. Hyperliquid caps a named agent's valid_until at 180 days. */
  agentWalletValidUntil: IsoDateTime;
}

export interface VaultExecutionConfig {
  network: HlNetwork;
  /** Master (owner) account address. Holds the funds; its key is never given to an agent. */
  ownerMasterAddress: EvmAddress;
  /** Vault or sub-account address when trading on behalf of one (the "vaultAddress" request field). Has no private key of its own. */
  vaultAddress?: EvmAddress;
  /** Approved agent wallet address (signer only). Account queries must use the master/vault address, not this one. */
  agentWalletAddress: EvmAddress;
  limits: VaultExecutionLimits;
  /** Public policy metadata reused from the wallet policy skeleton (mode "trade_only"). */
  basePolicy: RestrictedPolicyMetadata;
  /** Kill-switch identifier checked before every order (file path in safety.py). */
  killSwitchRef: string;
}

export interface VaultActionRequest {
  role: VaultRole;
  /** Raw exchange action type, e.g. "order", "withdraw3". Normalised before comparison. */
  action: string;
  coin?: string;
  isBuy?: boolean;
  size?: DecimalString;
  limitPx?: DecimalString;
  reduceOnly?: boolean;
  /** Present when the request carries a builder fee; denied unless explicitly approved by the owner. */
  builderFee?: unknown;
  requestedAt: IsoDateTime;
}

export type VaultDenialReason =
  | "network_not_testnet"
  | "role_not_permitted"
  | "action_always_denied"
  | "action_not_allowed"
  | "kill_switch_armed"
  | "notional_per_order_exceeded"
  | "position_notional_exceeded"
  | "open_orders_exceeded"
  | "daily_orders_exceeded"
  | "leverage_exceeded"
  | "agent_wallet_expired"
  | "builder_fee_not_allowed"
  | "invalid_request";

export interface VaultPolicyDecision {
  allowed: boolean;
  reasons: VaultDenialReason[];
}

/** Read-only snapshot used by the policy and the reinvestment policy. Comes from Info API reads on the master/vault address. */
export interface VaultStateSnapshot {
  address: EvmAddress;
  accountValueUsd: DecimalString;
  withdrawableUsd?: DecimalString;
  openOrderCount: number;
  positionNotionalByCoin: Record<string, DecimalString>;
  dailyOrderCount: number;
  asOf: IsoDateTime;
}

/**
 * Deny-by-default evaluator that sits IN FRONT of the agent wallet's signer. It never signs and never holds keys; whatever signs
 * must refuse anything this returns as not allowed. Roles other than agent_wallet get no trading authority from this policy.
 */
export interface IVaultExecutionPolicy {
  config(): VaultExecutionConfig;
  evaluate(request: VaultActionRequest, state: VaultStateSnapshot): Promise<VaultPolicyDecision>;
}

/* ------------------------------------------------------------------ */
/* 9. Cross-chain gap (Solana x402 side)                               */
/* ------------------------------------------------------------------ */

/**
 * Revenue is earned on Solana/x402 while the execution layer is on Hyperliquid. Moving funds between them is an owner-signed step.
 * This type only records such a step for the ledger; nothing here can perform it.
 */
export interface OwnerSignedTransferRecord {
  from: { chain: "solana"; address: SolanaAddress } | { chain: "hyperliquid-testnet"; address: EvmAddress };
  to: { chain: "solana"; address: SolanaAddress } | { chain: "hyperliquid-testnet"; address: EvmAddress };
  amountUsdc: DecimalString;
  /** Transaction identifiers on each side, required before it can be booked as real. */
  evidence: SettlementEvidence[];
  approvedBy: string;
  at: IsoDateTime;
}
