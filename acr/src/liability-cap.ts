/**
 * Liability cap calculator. Pure, zero I/O, no clock, no keys. Exact decimal-string arithmetic (BigInt, 18 decimals).
 *
 * Bases (all parameters come from the policy; nothing is defaulted here):
 *   per_call_multiple  C = k * P
 *   monthly_aggregate  C = max(0, M - used)
 *   hybrid_min         C = min(k * P, max(0, M - used))
 *   hybrid_max         C = max(k * P, max(0, M - used))
 * Then optional tier multiplier, absolute floor, absolute ceiling are applied, then payable = min(provenLoss, C).
 */
import type { DecimalString } from "../interfaces/matching.js";
import type { LiabilityCapInput, LiabilityCapPolicy, LiabilityCapResult } from "../interfaces/responsibility.js";
import { cmpDecimal, fromScaled, isDecimalString, maxDecimal, minDecimal, toScaled } from "./decimal.js";

const SCALE = 10n ** 18n;

/** Exact multiplication, truncated to 18 decimals. */
export function mulDecimal(a: DecimalString, b: DecimalString): DecimalString {
  return fromScaled((toScaled(a) * toScaled(b)) / SCALE);
}

function nonNeg(v: DecimalString, name: string): void {
  if (!isDecimalString(v)) throw new RangeError(name + " must be a decimal string");
  if (toScaled(v) < 0n) throw new RangeError(name + " must be >= 0");
}

function need(v: DecimalString | undefined, name: string): DecimalString {
  if (v === undefined) throw new RangeError(name + " is required for this cap basis");
  nonNeg(v, name);
  return v;
}

export function computeLiabilityCap(policy: LiabilityCapPolicy, input: LiabilityCapInput): LiabilityCapResult {
  nonNeg(input.callAmount, "callAmount");
  nonNeg(input.aggregateUsedInPeriod, "aggregateUsedInPeriod");
  nonNeg(input.provenLoss, "provenLoss");

  const warnings: string[] = [];
  let perCallCap: DecimalString | undefined;
  let aggregateRemaining: DecimalString | undefined;
  if (policy.basis !== "monthly_aggregate") perCallCap = mulDecimal(need(policy.perCallMultiple, "perCallMultiple"), input.callAmount);
  if (policy.basis !== "per_call_multiple") {
    const m = need(policy.monthlyAggregateCap, "monthlyAggregateCap");
    const rem = toScaled(m) - toScaled(input.aggregateUsedInPeriod);
    aggregateRemaining = fromScaled(rem > 0n ? rem : 0n);
  }

  let cap: DecimalString;
  switch (policy.basis) {
    case "per_call_multiple":
      cap = perCallCap as DecimalString;
      break;
    case "monthly_aggregate":
      cap = aggregateRemaining as DecimalString;
      break;
    case "hybrid_min":
      cap = minDecimal([perCallCap as DecimalString, aggregateRemaining as DecimalString]);
      break;
    case "hybrid_max":
      cap = maxDecimal(perCallCap as DecimalString, aggregateRemaining as DecimalString);
      break;
    default:
      throw new RangeError("unknown cap basis");
  }

  let tierMultiplier: DecimalString | undefined;
  if (policy.tierMultiplier !== undefined && input.poolTier !== undefined) {
    tierMultiplier = policy.tierMultiplier[input.poolTier];
    if (tierMultiplier !== undefined) {
      nonNeg(tierMultiplier, "tierMultiplier");
      cap = mulDecimal(cap, tierMultiplier);
    } else {
      warnings.push("no tier multiplier configured for pool tier " + input.poolTier);
    }
  }

  if (policy.absoluteFloor !== undefined) {
    nonNeg(policy.absoluteFloor, "absoluteFloor");
    if (cmpDecimal(cap, policy.absoluteFloor) < 0) cap = policy.absoluteFloor;
  }
  if (policy.absoluteCeiling !== undefined) {
    nonNeg(policy.absoluteCeiling, "absoluteCeiling");
    if (cmpDecimal(cap, policy.absoluteCeiling) > 0) cap = policy.absoluteCeiling;
  }

  const payable = minDecimal([input.provenLoss, cap]);
  if (cmpDecimal(input.provenLoss, cap) > 0) warnings.push("proven loss exceeds the applicable cap");

  return {
    policyId: policy.policyId,
    applicableCap: cap,
    payable,
    components: {
      ...(perCallCap !== undefined ? { perCallCap } : {}),
      ...(aggregateRemaining !== undefined ? { aggregateRemaining } : {}),
      ...(tierMultiplier !== undefined ? { tierMultiplier } : {}),
    },
    parameters: policy.parameters,
    warnings,
  };
}
