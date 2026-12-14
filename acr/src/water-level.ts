/**
 * Water-level (coverage) tier classifier for the backstop pool. Pure, zero I/O, no clock, no keys.
 * coverage ratio = (liquid assets - committed liabilities) / expected max liability over the window.
 * All thresholds are supplied by the caller (WaterLevelPolicy); this file contains no default numbers.
 */
import type { DecimalString } from "../interfaces/matching.js";
import type { PoolSnapshot, WaterAction, WaterLevelAssessment, WaterLevelPolicy, WaterTier } from "../interfaces/custody.js";
import { cmpDecimal, isDecimalString, toScaled, fromScaled } from "./decimal.js";

const SCALE = 10n ** 18n;

/** Fixed-point division a / b, truncated to 18 decimals. */
export function divDecimal(a: DecimalString, b: DecimalString): DecimalString {
  const y = toScaled(b);
  if (y === 0n) throw new RangeError("division by zero");
  return fromScaled((toScaled(a) * SCALE) / y);
}

export function coverageRatio(s: PoolSnapshot): DecimalString {
  for (const v of [s.liquidAssets, s.committedLiabilities, s.expectedMaxLiability]) {
    if (!isDecimalString(v)) throw new RangeError("pool snapshot amounts must be decimal strings");
  }
  if (toScaled(s.expectedMaxLiability) <= 0n) throw new RangeError("expectedMaxLiability must be > 0");
  return divDecimal(fromScaled(toScaled(s.liquidAssets) - toScaled(s.committedLiabilities)), s.expectedMaxLiability);
}

const TIER_ACTIONS: Record<WaterTier, WaterAction[]> = {
  green: ["none"],
  yellow: ["notify_risk_committee", "throttle_high_risk_matches", "raise_protocol_fee_accrual"],
  red: ["notify_risk_committee", "throttle_high_risk_matches", "issue_lp_capital_call", "request_top_up_from_treasury", "tighten_liability_caps", "freeze_redemptions"],
  halt: ["notify_risk_committee", "freeze_new_payouts_except_approved", "halt_new_settlements_requiring_backstop", "freeze_redemptions", "issue_lp_capital_call"],
};

function checkThresholds(p: WaterLevelPolicy): void {
  const t = p.thresholds;
  for (const v of [t.haltBelow, t.redBelow, t.yellowBelow]) if (!isDecimalString(v)) throw new RangeError("thresholds must be decimal strings");
  if (!(cmpDecimal(t.haltBelow, t.redBelow) < 0 && cmpDecimal(t.redBelow, t.yellowBelow) < 0)) {
    throw new RangeError("thresholds must satisfy haltBelow < redBelow < yellowBelow");
  }
}

export function classifyTier(ratio: DecimalString, policy: WaterLevelPolicy): WaterTier {
  checkThresholds(policy);
  const t = policy.thresholds;
  if (cmpDecimal(ratio, t.haltBelow) < 0) return "halt";
  if (cmpDecimal(ratio, t.redBelow) < 0) return "red";
  if (cmpDecimal(ratio, t.yellowBelow) < 0) return "yellow";
  return "green";
}

export function assessWaterLevel(snapshot: PoolSnapshot, policy: WaterLevelPolicy, now: string): WaterLevelAssessment {
  const ratio = coverageRatio(snapshot);
  const tier = classifyTier(ratio, policy);
  return { poolId: snapshot.poolId, coverageRatio: ratio, tier, actions: [...TIER_ACTIONS[tier]], policy: policy.parameters, assessedAt: now };
}
