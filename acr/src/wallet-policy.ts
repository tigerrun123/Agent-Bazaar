/**
 * RestrictedWalletPolicy — read-only, in-memory SKELETON of IRestrictedWalletPolicy.
 *
 * STATUS: PLACEHOLDER. PENDING Bruce's decision on how limits are enforced on Solana:
 *   (a) off-chain policy proxy that sits in front of the agent signer, or
 *   (b) on-chain limit enforcement (program / spending-limit mechanism).
 * This class only EVALUATES a request against public policy metadata. It does not sign, does not
 * hold keys, does not read or write key files, does not touch the network, and moves no funds.
 * The decision it returns is advice for whatever enforcement layer is chosen later; on its own it
 * enforces nothing.
 *
 * Model (Hyperliquid API wallet style): the agent key may only pay x402 / hire; withdraw*, transfer*,
 * export_key and approval of new delegates are always denied, regardless of policy contents.
 * Fail-closed: unknown action, missing policy, missing/invalid amount or payee => denied.
 *
 * Chosen placeholder semantics (change when the enforcement design is decided):
 *  - Daily cap = rolling 24h sum of recorded spend (not a UTC-midnight reset).
 *  - Expiry is judged against the injected clock, not the caller-supplied requestedAt.
 *  - mode "unrestricted_not_allowed" is treated as deny-all.
 *  - Value-moving actions are x402_pay and hire_agent; they need a positive amount and a payee that is in
 *    the policy's payeeAllowlist (empty/missing allowlist => no payee is allowed).
 */
import type {
  DecimalString,
  IRestrictedWalletPolicy,
  IsoDateTime,
  PolicyDecision,
  PolicyDenialReason,
  RestrictedPolicyMetadata,
  WalletActionRequest,
} from "../interfaces/matching.js";
import { addDecimal, cmpDecimal, isDecimalString, subDecimal } from "./decimal.js";

/** Hyperliquid-style method denylist (normalised: lower-case, non-alphanumerics removed). Prefix entries end with '*'. */
export const DENIED_ACTION_PATTERNS: readonly string[] = [
  "withdraw*",
  "transfer*",
  "usdsend",
  "spotsend",
  "vaulttransfer",
  "approveagent",
  "approvedelegate",
  "agentsendasset",
  "exportkey",
];

/** Actions an agent key may ever be allowed to perform (a policy can only narrow this set). */
export const PERMITTED_ACTIONS: readonly string[] = ["x402_pay", "hire_agent", "quote", "attest"];
const VALUE_MOVING: ReadonlySet<string> = new Set(["x402_pay", "hire_agent"]);
const DAY_MS = 24 * 60 * 60 * 1000;

export function normalizeAction(a: string): string {
  return a.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function isDeniedAction(action: string, extraDenied: readonly string[] = []): boolean {
  const n = normalizeAction(action);
  const patterns = [...DENIED_ACTION_PATTERNS, ...extraDenied.map((d) => normalizeAction(d))];
  return patterns.some((p) => (p.endsWith("*") ? n.startsWith(p.slice(0, -1)) : n === p) || n.startsWith("withdraw"));
}

export interface RestrictedWalletPolicyOptions {
  now?: () => Date;
}

interface SpendRecord {
  amount: DecimalString;
  atMs: number;
}

export class RestrictedWalletPolicy implements IRestrictedWalletPolicy {
  private readonly policies: Map<string, RestrictedPolicyMetadata>;
  private readonly spend = new Map<string, SpendRecord[]>();
  private readonly now: () => Date;

  /** Policies are copied; later mutation of the inputs does not change evaluation. */
  constructor(policies: Readonly<Record<string, RestrictedPolicyMetadata>>, options: RestrictedWalletPolicyOptions = {}) {
    this.policies = new Map(Object.entries(policies).map(([k, v]) => [k, structuredClone(v)]));
    this.now = options.now ?? (() => new Date());
  }

  async getPolicy(agentId: string): Promise<RestrictedPolicyMetadata | null> {
    const p = this.policies.get(agentId);
    return p ? structuredClone(p) : null;
  }

  async evaluate(request: WalletActionRequest): Promise<PolicyDecision> {
    return this.evaluateSync(request);
  }

  evaluateSync(request: WalletActionRequest): PolicyDecision {
    const policy = this.policies.get(request.agentId);
    if (!policy) return deny(["policy_missing"]);

    const reasons: PolicyDenialReason[] = [];
    const add = (r: PolicyDenialReason): void => {
      if (!reasons.includes(r)) reasons.push(r);
    };

    // 1) denylist always wins
    if (isDeniedAction(request.action, policy.deniedActions)) {
      add("action_denied_list");
      return deny(reasons); // nothing else matters
    }
    if (policy.mode === "unrestricted_not_allowed") {
      add("action_not_allowed");
      return deny(reasons);
    }
    // 2) allowlist (policy can only narrow the globally permitted set)
    if (!PERMITTED_ACTIONS.includes(request.action) || !policy.allowedActions.includes(request.action as never)) {
      add("action_not_allowed");
    }
    // 3) expiry
    if (policy.validUntil !== undefined) {
      const until = Date.parse(policy.validUntil);
      if (Number.isNaN(until) || until <= this.now().getTime()) add("policy_expired");
    }
    // 4) value-moving checks
    let remaining: DecimalString | undefined;
    if (VALUE_MOVING.has(request.action)) {
      const amount = request.amountUsdc;
      if (amount === undefined || !isDecimalString(amount) || cmpDecimal(amount, "0") <= 0) {
        add("invalid_request");
      } else {
        if (cmpDecimal(amount, policy.perTxLimitUsdc) > 0) add("per_tx_limit_exceeded");
        const spent = this.spentLast24h(request.agentId);
        const after = addDecimal(spent, amount);
        if (cmpDecimal(after, policy.dailyLimitUsdc) > 0) add("daily_limit_exceeded");
        else remaining = subDecimal(policy.dailyLimitUsdc, after);
      }
      const allow = policy.payeeAllowlist ?? [];
      if (request.payee === undefined || !allow.includes(request.payee)) add("payee_not_allowlisted");
    }

    if (reasons.length > 0) return deny(reasons);
    return remaining === undefined ? { allowed: true, reasons: [] } : { allowed: true, reasons: [], remainingDailyUsdc: remaining };
  }

  /** Record settled spend for daily accounting (in-memory only; evaluate() never records). */
  async recordSpend(agentId: string, amountUsdc: DecimalString, at: IsoDateTime): Promise<void> {
    if (!isDecimalString(amountUsdc) || cmpDecimal(amountUsdc, "0") <= 0) throw new RangeError("amount must be a positive decimal string");
    const atMs = Date.parse(at);
    if (Number.isNaN(atMs)) throw new RangeError("invalid timestamp");
    const list = this.spend.get(agentId) ?? [];
    list.push({ amount: amountUsdc, atMs });
    this.spend.set(agentId, list);
  }

  private spentLast24h(agentId: string): DecimalString {
    const nowMs = this.now().getTime();
    let total: DecimalString = "0";
    for (const r of this.spend.get(agentId) ?? []) {
      if (r.atMs > nowMs - DAY_MS && r.atMs <= nowMs) total = addDecimal(total, r.amount);
    }
    return total;
  }
}

function deny(reasons: PolicyDenialReason[]): PolicyDecision {
  return { allowed: false, reasons };
}
