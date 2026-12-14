import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { PoolSnapshot, WaterLevelPolicy } from "../interfaces/custody.js";
import type { LiabilityCapPolicy, LiabilityAttributionEvidence } from "../interfaces/responsibility.js";
import { assessWaterLevel, classifyTier, coverageRatio } from "../src/water-level.js";
import { computeLiabilityCap, mulDecimal } from "../src/liability-cap.js";
import { attributeLiability } from "../src/liability-attribution.js";

/** ALL numbers in this file are synthetic TEST parameters chosen to exercise the formulas. None is a recommendation. */
const PARAMS = { parameterSetId: "TEST-ONLY" };
const policy = (over: Partial<WaterLevelPolicy["thresholds"]> = {}): WaterLevelPolicy => ({
  parameters: PARAMS,
  thresholds: { haltBelow: "0.5", redBelow: "1", yellowBelow: "1.5", ...over },
  liabilityWindow: { from: "2026-12-01T00:00:00Z", to: "2026-12-31T00:00:00Z" },
  cooldownSeconds: 60,
});
const snap = (assets: string, committed: string, expected: string): PoolSnapshot => ({
  poolId: "test-pool",
  liquidAssets: assets,
  committedLiabilities: committed,
  expectedMaxLiability: expected,
  currency: "USDC",
  asOf: "2026-12-10T00:00:00Z",
});

describe("water level", () => {
  it("computes coverage ratio = (assets - committed) / expected", () => {
    assert.equal(coverageRatio(snap("300", "100", "100")), "2");
    assert.equal(coverageRatio(snap("150", "50", "100")), "1");
  });
  it("classifies tiers at and around the thresholds", () => {
    const p = policy();
    assert.equal(classifyTier("2", p), "green");
    assert.equal(classifyTier("1.5", p), "green");
    assert.equal(classifyTier("1.4999", p), "yellow");
    assert.equal(classifyTier("1", p), "yellow");
    assert.equal(classifyTier("0.9999", p), "red");
    assert.equal(classifyTier("0.5", p), "red");
    assert.equal(classifyTier("0.4999", p), "halt");
    assert.equal(classifyTier("-1", p), "halt");
  });
  it("assessment lists tier actions and carries the parameter set", () => {
    const a = assessWaterLevel(snap("120", "20", "100"), policy(), "2026-12-10T00:00:00Z");
    assert.equal(a.tier, "yellow");
    assert.ok(a.actions.includes("throttle_high_risk_matches"));
    assert.equal(a.policy.parameterSetId, "TEST-ONLY");
    const g = assessWaterLevel(snap("500", "0", "100"), policy(), "2026-12-10T00:00:00Z");
    assert.deepEqual(g.actions, ["none"]);
  });
  it("rejects misordered thresholds, zero expected liability and invalid numbers", () => {
    assert.throws(() => classifyTier("1", policy({ redBelow: "2" })));
    assert.throws(() => coverageRatio(snap("1", "0", "0")));
    assert.throws(() => coverageRatio(snap("x", "0", "1")));
  });
});

describe("liability cap", () => {
  const base = { parameters: PARAMS };
  const inp = (call: string, used: string, loss: string) => ({ callAmount: call, aggregateUsedInPeriod: used, provenLoss: loss });

  it("exact multiplication", () => {
    assert.equal(mulDecimal("1.5", "2"), "3");
    assert.equal(mulDecimal("0.1", "0.2"), "0.02");
  });
  it("per_call_multiple: cap = k * P, payable = min(loss, cap)", () => {
    const p: LiabilityCapPolicy = { ...base, policyId: "t", basis: "per_call_multiple", perCallMultiple: "3" };
    const r = computeLiabilityCap(p, inp("10", "0", "50"));
    assert.equal(r.applicableCap, "30");
    assert.equal(r.payable, "30");
    assert.equal(computeLiabilityCap(p, inp("10", "0", "12")).payable, "12");
  });
  it("monthly_aggregate: remaining = max(0, M - used)", () => {
    const p: LiabilityCapPolicy = { ...base, policyId: "t", basis: "monthly_aggregate", monthlyAggregateCap: "100" };
    assert.equal(computeLiabilityCap(p, inp("10", "40", "1000")).applicableCap, "60");
    assert.equal(computeLiabilityCap(p, inp("10", "150", "1000")).applicableCap, "0");
  });
  it("hybrid_min takes the smaller of per-call and remaining aggregate; hybrid_max the larger", () => {
    const mn: LiabilityCapPolicy = { ...base, policyId: "t", basis: "hybrid_min", perCallMultiple: "5", monthlyAggregateCap: "100" };
    const mx: LiabilityCapPolicy = { ...mn, basis: "hybrid_max" };
    // per-call cap = 5*10 = 50; remaining aggregate = 100-80 = 20
    assert.equal(computeLiabilityCap(mn, inp("10", "80", "1000")).applicableCap, "20");
    assert.equal(computeLiabilityCap(mx, inp("10", "80", "1000")).applicableCap, "50");
    // remaining aggregate = 100-10 = 90 > 50
    assert.equal(computeLiabilityCap(mn, inp("10", "10", "1000")).applicableCap, "50");
    assert.equal(computeLiabilityCap(mx, inp("10", "10", "1000")).applicableCap, "90");
  });
  it("applies tier multiplier, floor and ceiling", () => {
    const p: LiabilityCapPolicy = { ...base, policyId: "t", basis: "per_call_multiple", perCallMultiple: "2", tierMultiplier: { green: "1", red: "0.5" }, absoluteFloor: "5", absoluteCeiling: "15" };
    assert.equal(computeLiabilityCap(p, { ...inp("10", "0", "100"), poolTier: "green" }).applicableCap, "15"); // 20 -> ceiling 15
    assert.equal(computeLiabilityCap(p, { ...inp("10", "0", "100"), poolTier: "red" }).applicableCap, "10"); // 20*0.5 = 10
    assert.equal(computeLiabilityCap(p, { ...inp("1", "0", "100"), poolTier: "green" }).applicableCap, "5"); // 2 -> floor 5
    const w = computeLiabilityCap(p, { ...inp("10", "0", "100"), poolTier: "halt" });
    assert.ok(w.warnings.some((x) => x.includes("no tier multiplier")));
  });
  it("throws on missing parameters or negative inputs instead of guessing", () => {
    assert.throws(() => computeLiabilityCap({ ...base, policyId: "t", basis: "per_call_multiple" }, inp("1", "0", "1")));
    assert.throws(() => computeLiabilityCap({ ...base, policyId: "t", basis: "monthly_aggregate" }, inp("1", "0", "1")));
    assert.throws(() => computeLiabilityCap({ ...base, policyId: "t", basis: "per_call_multiple", perCallMultiple: "1" }, inp("-1", "0", "1")));
  });
  it("does not mutate inputs", () => {
    const p: LiabilityCapPolicy = { ...base, policyId: "t", basis: "hybrid_min", perCallMultiple: "2", monthlyAggregateCap: "9" };
    const i = inp("3", "1", "4");
    const before = JSON.stringify([p, i]);
    computeLiabilityCap(p, i);
    assert.equal(JSON.stringify([p, i]), before);
  });
});

describe("liability attribution (ordered rules)", () => {
  const H = "0x" + "11".repeat(32);
  const full = (over: Partial<LiabilityAttributionEvidence> = {}): LiabilityAttributionEvidence => ({
    jobId: "j",
    provenance: { agentVersionHash: H, deployerId: "dep", policyHash: H, modelId: "m", modelVersion: "v" },
    evidence: [],
    ...over,
  });

  it("R0 buyer-caused", () => {
    const r = attributeLiability(full({ buyerCausedLoss: true }));
    assert.equal(r.primary, "buyer");
    assert.equal(r.ruleId, "R0_buyer_caused");
  });
  it("R1 provenance missing -> default deployer with recourse", () => {
    const r = attributeLiability({ jobId: "j", provenance: {}, evidence: [] });
    assert.equal(r.primary, "deployer");
    assert.equal(r.defaultApplied, true);
    assert.deepEqual(r.allocation[0]?.hasRecourseAgainst, ["developer", "model_provider"]);
    assert.ok(r.reasons.includes("ATTRIBUTION_EVIDENCE_INSUFFICIENT"));
  });
  it("R2 deployer out of declared capability or policy", () => {
    assert.equal(attributeLiability(full({ deployerViolatedPolicy: true })).ruleId, "R2_deployer_out_of_scope");
    assert.equal(attributeLiability(full({ deployerOutsideDeclaredCapability: true })).primary, "deployer");
  });
  it("R3 code differs from attested -> deployer, recourse against developer", () => {
    const r = attributeLiability(full({ deployedCodeDiffersFromAttested: true, developerDefectEstablished: true }));
    assert.equal(r.ruleId, "R3_code_differs_from_attested");
    assert.deepEqual(r.allocation[0]?.hasRecourseAgainst, ["developer"]);
  });
  it("R5 developer defect, R6 model provider breach", () => {
    assert.equal(attributeLiability(full({ developerDefectEstablished: true })).primary, "developer");
    assert.equal(attributeLiability(full({ modelProviderBreachedTerms: true })).primary, "model_provider");
  });
  it("R4 both developer and model provider established -> conflict, default deployer with recourse", () => {
    const r = attributeLiability(full({ developerDefectEstablished: true, modelProviderBreachedTerms: true }));
    assert.equal(r.primary, "deployer");
    assert.ok(r.reasons.includes("ATTRIBUTION_CONFLICTING_EVIDENCE"));
  });
  it("R7 nothing established -> default deployer", () => {
    const r = attributeLiability(full({ developerDefectEstablished: false }));
    assert.equal(r.ruleId, "R7_insufficient_evidence_default_deployer");
    assert.equal(r.primary, "deployer");
  });
  it("shares sum to 1 for every path", () => {
    const cases: LiabilityAttributionEvidence[] = [
      full({ buyerCausedLoss: true }),
      { jobId: "j", provenance: {}, evidence: [] },
      full({ deployerViolatedPolicy: true }),
      full({ deployedCodeDiffersFromAttested: true }),
      full({ developerDefectEstablished: true, modelProviderBreachedTerms: true }),
      full({ developerDefectEstablished: true }),
      full({ modelProviderBreachedTerms: true }),
      full(),
    ];
    for (const c of cases) assert.equal(attributeLiability(c).allocation.reduce((s, x) => s + Number(x.share), 0), 1);
  });
});
