/**
 * ACR custody layer — DESIGN DRAFT v0.1 (for Bruce's review). TYPES ONLY.
 *
 * Companion to acr/docs/custody-layer.md. No implementation, no network, no key material, no signatures.
 * Only IMPORTS types from ./matching.ts and ./capital.ts; changes nothing there.
 *
 * Everything here is NEW: no custody / backstop-pool component exists locally (acr/ has no escrow, see acr/docs/micro-contract-layer.md
 * section 0 item 4). Existing types reused: DecimalString, IsoDateTime, Bytes32 (matching.ts); ParameterRef, TimeWindow, PostingLine,
 * AccountCode (capital.ts). All thresholds are parameters carried with a ParameterRef; no defaults exist in this file.
 *
 * Custody is NOT a payment/transfer capability for agents: the pool wallet is never an agent wallet, and no type here can move funds.
 */
import type { Bytes32, DecimalString, IsoDateTime } from "./matching.js";
import type { AccountCode, ParameterRef, PostingLine, TimeWindow } from "./capital.js";

/* ------------------------------------------------------------------ */
/* 1. Roles                                                            */
/* ------------------------------------------------------------------ */

export type PoolRole =
  | "gp_custodian" //          independent third-party custodian / general partner. Moves pool assets only under the rules below
  | "lp" //                    limited partner / capital provider. May be a large ("big-tech") participant. Never a GP
  | "protocol_treasury" //     the protocol's own treasury. May seed/top up; not a GP
  | "risk_committee" //        sets/approves risk parameters, thresholds, water-level tiers
  | "guardian" //              can pause / freeze payouts quickly; cannot move funds
  | "auditor" //               independent read-only verification of books and attestation
  | "agent" //                 buyer/seller agents. Never hold pool keys and never sign pool transactions
  | "claimant" //              a buyer/counterparty (or its operator) that files a claim
  | "governance_appointor"; // body that appoints/removes the GP and can veto key changes (NOT an LP that is a big-tech participant)

/** Types of entity that can be an LP. A "big_tech" LP is excluded from gp_custodian and from governance_appointor. */
export type EntityClass = "big_tech" | "other_institutional" | "protocol" | "individual" | "unknown";

export interface PoolParticipant {
  participantId: string;
  role: PoolRole;
  entityClass: EntityClass;
  /** Public key / address used for verification only. Never a private key. */
  publicAddress?: string;
}

/* ------------------------------------------------------------------ */
/* 2. Permission matrix                                                */
/* ------------------------------------------------------------------ */

export type PoolAction =
  | "deposit"
  | "request_redemption"
  | "approve_redemption"
  | "file_claim"
  | "approve_claim_payout"
  | "execute_payout"
  | "trigger_top_up_call"
  | "change_risk_parameters"
  | "change_water_level_thresholds"
  | "pause_pool"
  | "unpause_pool"
  | "rotate_signer_keys"
  | "appoint_gp"
  | "remove_gp"
  | "add_remove_lp"
  | "invest_idle_assets"
  | "view_books"
  | "audit_books";

export type PermissionLevel =
  | "deny"
  | "allow" //                   single party may do it
  | "allow_multisig" //          needs M-of-N signers from the required roles
  | "allow_multisig_timelock" // multisig plus a delay during which it can be vetoed
  | "propose_only" //            may propose; another role must approve
  | "read_only";

export interface PermissionRule {
  role: PoolRole;
  action: PoolAction;
  level: PermissionLevel;
  /** Roles whose signatures are required when level includes multisig. */
  requiredCoSigners?: PoolRole[];
  /** Timelock in seconds (a parameter), only when level is allow_multisig_timelock. */
  timelockSeconds?: number;
  /** Extra condition in words (e.g. "only redemptions that keep coverage ratio above the red threshold"). */
  condition?: string;
}

export interface PermissionMatrix {
  version: string;
  rules: PermissionRule[];
  /** Hard exclusions that no matrix edit can lift, e.g. "no big_tech entity may ever be gp_custodian". */
  invariants: string[];
  parameters: ParameterRef;
}

/* ------------------------------------------------------------------ */
/* 3. Pool state, water level                                          */
/* ------------------------------------------------------------------ */

export type WaterTier = "green" | "yellow" | "red" | "halt";

/** Snapshot of the pool, from Ledger Staff postings of the pool's books plus custody confirmations. */
export interface PoolSnapshot {
  poolId: string;
  /** Liquid assets actually held in custody (A). */
  liquidAssets: DecimalString;
  /** Approved but unpaid payouts / committed liabilities (L). */
  committedLiabilities: DecimalString;
  /** Expected maximum liability over the look-ahead window (E), computed by a documented method; a parameterised estimate. */
  expectedMaxLiability: DecimalString;
  /** Committed but not yet funded capital callable from LPs (optional buffer). */
  callableCommitments?: DecimalString;
  currency: "USDC";
  asOf: IsoDateTime;
}

export interface WaterLevelPolicy {
  parameters: ParameterRef;
  /** Lower bounds of coverage ratio = (A - L) / E for each tier. Must satisfy halt < red < yellow <= ... ; validated by the classifier. */
  thresholds: {
    /** Below this the pool is "halt". */
    haltBelow: DecimalString;
    /** Below this (and >= haltBelow) the pool is "red". */
    redBelow: DecimalString;
    /** Below this (and >= redBelow) the pool is "yellow". Otherwise "green". */
    yellowBelow: DecimalString;
  };
  /** Look-ahead window over which E is estimated. */
  liabilityWindow: TimeWindow;
  /** Minimum time between automatic escalations (seconds). A parameter. */
  cooldownSeconds: number;
}

export interface WaterLevelAssessment {
  poolId: string;
  /** (A - L) / E, as a decimal string. */
  coverageRatio: DecimalString;
  tier: WaterTier;
  /** Actions implied by the tier (see doc). None of them moves funds by itself. */
  actions: WaterAction[];
  policy: ParameterRef;
  assessedAt: IsoDateTime;
}

export type WaterAction =
  | "none"
  | "notify_risk_committee"
  | "throttle_high_risk_matches"
  | "raise_protocol_fee_accrual"
  | "issue_lp_capital_call"
  | "request_top_up_from_treasury"
  | "tighten_liability_caps"
  | "freeze_new_payouts_except_approved"
  | "halt_new_settlements_requiring_backstop"
  | "freeze_redemptions";

/* ------------------------------------------------------------------ */
/* 4. Top-up triggers                                                  */
/* ------------------------------------------------------------------ */

export type TopUpSource = "lp_capital_call" | "protocol_fee_accrual" | "protocol_treasury" | "anchor_buyer_prepayment";

export interface TopUpTrigger {
  triggerId: string;
  /** Tier at which the trigger fires. */
  firesAtOrBelow: WaterTier;
  sources: TopUpSource[];
  /** Who may fire it. */
  firedBy: PoolRole[];
  /** Amount rule is symbolic (e.g. "amount needed to restore coverage ratio to the yellow threshold"); the concrete formula is a parameter. */
  amountRule: string;
  cooldownSeconds: number;
  parameters: ParameterRef;
}

export interface TopUpPlan {
  triggerId: string;
  poolId: string;
  allocations: Array<{ source: TopUpSource; amount: DecimalString; requiresSignatureFrom: PoolRole[] }>;
  total: DecimalString;
  parametersUsed: ParameterRef;
  plannedAt: IsoDateTime;
}

export interface ITopUpTrigger {
  /** Pure: returns a PLAN. It never moves funds; every allocation needs signatures from the named roles. */
  plan(snapshot: PoolSnapshot, assessment: WaterLevelAssessment, triggers: readonly TopUpTrigger[], now: IsoDateTime): Promise<TopUpPlan | null>;
}

/* ------------------------------------------------------------------ */
/* 5. Seed funding                                                     */
/* ------------------------------------------------------------------ */

export type SeedFundingKind = "big_tech_lp_subscription" | "protocol_fee_auto_accrual" | "anchor_buyer_prepayment";

export interface SeedFundingSource {
  kind: SeedFundingKind;
  description: string;
  /** Share/rate/amount parameters, all symbolic; keys are parameter names, values decimal strings. */
  parameters: Record<string, DecimalString>;
  /** Conflicts of interest and regulatory flags identified in the doc (open risks, not legal advice). */
  conflictsOfInterest: string[];
  regulatoryFlags: string[];
  /** How this source behaves when the water level falls (adds, depletes, or is unaffected). */
  waterLevelInteraction: string;
  /** True when funding from this source gives the funder any GP / governance / payout-approval power. Must be false for big-tech LPs. */
  confersControl: boolean;
}

/* ------------------------------------------------------------------ */
/* 6. Where custody lives                                              */
/* ------------------------------------------------------------------ */

export type CustodyVenue =
  | "regulated_custodian_offchain"
  | "onchain_multisig_safe" //    GP is one signer among several; never the sole signer
  | "hyperliquid_vault" //        not recommended for a backstop pool; see doc (testnet-only status, agent-signability unverified)
  | "undecided";

export interface CustodyArrangement {
  venue: CustodyVenue;
  /** Signer roles and threshold, e.g. { signers: ["gp_custodian","guardian","risk_committee"], threshold: 2 }. Parameters. */
  multisig?: { signers: PoolRole[]; threshold: number };
  /** True only if the arrangement is allowed by counsel and Bruce. Always false in this design draft. */
  approvedForProduction: boolean;
  notes: string[];
}

/* ------------------------------------------------------------------ */
/* 7. Ledger mapping (proposed accounts are marked PROPOSED in the doc) */
/* ------------------------------------------------------------------ */

export type CustodyLedgerEventType =
  | "pool_deposit_lp"
  | "pool_seed_fee_accrual"
  | "pool_seed_anchor_prepayment"
  | "pool_top_up"
  | "pool_payout_approved"
  | "pool_payout_paid"
  | "pool_redemption_paid"
  | "pool_recovery_from_responsible_party";

export interface CustodyLedgerEvent {
  eventType: CustodyLedgerEventType;
  idempotencyKey: string;
  poolId: string;
  amount: DecimalString;
  currency: "USDC";
  lines: Array<PostingLine & { accountCode: AccountCode }>;
  evidence: Array<{ kind: string; ref: string; sha256?: Bytes32 }>;
  occurredAt: IsoDateTime;
  memo?: string;
}

/* ------------------------------------------------------------------ */
/* 8. Pool interface                                                   */
/* ------------------------------------------------------------------ */

export interface ClaimPayoutRequest {
  claimId: string;
  claimantId: string;
  /** From the responsibility layer: the decided amount, never above the applicable liability cap. */
  approvedAmount: DecimalString;
  /** Reference to the responsibility-layer decision that authorised it. */
  decisionRef: string;
  requestedAt: IsoDateTime;
}

export interface PoolActionResult {
  accepted: boolean;
  /** Reason for refusal, e.g. "role not permitted", "insufficient signatures", "pool paused", "timelock not elapsed". */
  reason?: string;
  /** Ledger events that would be booked; the pool interface never moves funds itself. */
  ledgerEvents: CustodyLedgerEvent[];
}

/** Evaluates requests against the permission matrix and pool state. Plans only; does not sign or transfer. */
export interface IBackstopPool {
  snapshot(): Promise<PoolSnapshot>;
  permissions(): Promise<PermissionMatrix>;
  request(actor: PoolParticipant, action: PoolAction, payload: Record<string, unknown>, now: IsoDateTime): Promise<PoolActionResult>;
}

export interface IWaterLevelPolicy {
  assess(snapshot: PoolSnapshot, policy: WaterLevelPolicy, now: IsoDateTime): WaterLevelAssessment;
}
