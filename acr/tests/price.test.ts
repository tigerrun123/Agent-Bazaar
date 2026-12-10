import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FunctionalMatcher } from "../src/functional-matcher.js";
import { PriceMatcher, normalizeWeights, SELF_REPORTED_DISCOUNT } from "../src/price-matcher.js";
import { fixedNow, makeProfile, makeService, metrics, reqs } from "./helpers.js";
import type { AgentCapabilityProfile, EligibleCandidate, ScoringOptions } from "../interfaces/matching.js";

const fm = new FunctionalMatcher({ now: fixedNow });
const pm = new PriceMatcher({ now: fixedNow });

/** Synthetic trio: A is cheapest, B is fastest, C has the best verified history. */
const A = makeProfile({ agentId: "cheap-slow", services: [makeService({ price: "0.10", p95: 120_000 })], verified: metrics(40, 0.9, 0.05) });
const B = makeProfile({ agentId: "fast-pricey", services: [makeService({ price: "0.60", p95: 15_000 })], verified: metrics(40, 0.8, 0.1) });
const C = makeProfile({ agentId: "reliable", services: [makeService({ price: "0.35", p95: 60_000 })], verified: metrics(200, 0.99, 0.005) });

async function eligible(profiles: AgentCapabilityProfile[]): Promise<EligibleCandidate[]> {
  const res = await fm.match(reqs({ budgetCapUsdc: "5.00" }), profiles);
  assert.equal(res.rejected.length, 0);
  return res.eligible;
}
const opts = (w: [number, number, number], extra: Partial<ScoringOptions> = {}): ScoringOptions => ({
  weights: { price: w[0], latency: w[1], historicalQuality: w[2] },
  ...extra,
});
const order = (r: { ranked: { candidate: { agentId: string } }[] }): string[] => r.ranked.map((x) => x.candidate.agentId);

describe("PriceMatcher: scoring and breakdown", () => {
  it("price-only weights: total equals min(price)/price and ranks cheapest first", async () => {
    const res = await pm.rank(await eligible([A, B, C]), [], opts([1, 0, 0]));
    assert.deepEqual(order(res), ["cheap-slow", "reliable", "fast-pricey"]);
    const byId = Object.fromEntries(res.ranked.map((r) => [r.candidate.agentId, r]));
    assert.equal(byId["cheap-slow"]!.score.total, 1);
    assert.ok(Math.abs(byId["reliable"]!.score.total - 0.1 / 0.35) < 1e-12);
    assert.ok(Math.abs(byId["fast-pricey"]!.score.total - 0.1 / 0.6) < 1e-12);
    assert.deepEqual(res.ranked.map((r) => r.rank), [1, 2, 3]);
  });

  it("returns an auditable breakdown whose contributions sum to the total", async () => {
    const res = await pm.rank(await eligible([A, B, C]), [], opts([2, 1, 1]));
    for (const r of res.ranked) {
      const s = r.score;
      const sum = s.price.contribution + s.latency.contribution + s.historicalQuality.contribution;
      assert.ok(Math.abs(sum - s.total) < 1e-12);
      assert.ok(s.total >= 0 && s.total <= 1);
      assert.equal(s.price.contribution, s.price.normalized * s.price.weight);
      assert.ok(s.price.note.length > 0 && s.latency.note.length > 0 && s.historicalQuality.note.length > 0);
      assert.equal(s.latencyBasis, "declared");
      assert.equal(s.qualityBasis, "verified");
    }
    assert.deepEqual(res.appliedWeights, { price: 0.5, latency: 0.25, historicalQuality: 0.25 });
    assert.match(res.algorithm, /acr-price-matcher\/v0\.1/);
    assert.equal(res.generatedAt, "2026-12-10T12:00:00.000Z");
  });

  it("verified quality: completion*(1-dispute), full evidence weight at >= minVerifiedJobs", async () => {
    const res = await pm.rank(await eligible([C]), [], opts([0, 0, 1]));
    const q = res.ranked[0]!.score.historicalQuality;
    assert.ok(Math.abs(q.normalized - 0.99 * (1 - 0.005)) < 1e-12);
    assert.ok(Math.abs((q.raw ?? 0) - 0.99 * (1 - 0.005)) < 1e-12);
  });

  it("thin verified history is shrunk towards the cold-start prior", async () => {
    const thin = makeProfile({ agentId: "thin", verified: metrics(5, 1, 0) });
    const res = await pm.rank(await eligible([thin]), [], opts([0, 0, 1], { minVerifiedJobsForFullWeight: 10, coldStartQualityPrior: 0.4 }));
    // w = 5/10 = 0.5 ; q = 0.5*1 + 0.5*0.4 = 0.7
    assert.ok(Math.abs(res.ranked[0]!.score.historicalQuality.normalized - 0.7) < 1e-12);
  });

  it("verified_only never uses self-reported data (qualityBasis = prior), even if self-reported is perfect", async () => {
    const brag = makeProfile({ agentId: "brag", verified: null, selfReported: metrics(1000, 1, 0) });
    const res = await pm.rank(await eligible([brag]), [], opts([0, 0, 1]));
    const s = res.ranked[0]!.score;
    assert.equal(s.qualityBasis, "prior");
    assert.equal(s.historicalQuality.normalized, 0.5);
    assert.equal(s.historicalQuality.raw, null);
  });

  it("verified metrics with zero jobs count as no history (prior), not as a 0% score", async () => {
    const empty = makeProfile({ agentId: "empty", verified: metrics(0, 0, 0) });
    const s = (await pm.rank(await eligible([empty]), [], opts([0, 0, 1]))).ranked[0]!.score;
    assert.equal(s.qualityBasis, "prior");
    assert.equal(s.historicalQuality.normalized, 0.5);
  });

  it("verified beats an identical self-reported claim; discounted self-reported is opt-in and halved", async () => {
    const verified = makeProfile({ agentId: "verified", verified: metrics(100, 0.9, 0) });
    const selfRep = makeProfile({ agentId: "selfrep", verified: null, selfReported: metrics(100, 0.9, 0) });
    const el = await eligible([selfRep, verified]);
    const strict = await pm.rank(el, [], opts([0, 0, 1]));
    assert.deepEqual(order(strict), ["verified", "selfrep"]);
    const lenient = await pm.rank(el, [], opts([0, 0, 1], { qualitySource: "verified_then_self_reported_discounted" }));
    const s = lenient.ranked.find((r) => r.candidate.agentId === "selfrep")!.score;
    assert.equal(s.qualityBasis, "self_reported_discounted");
    const w = 1 * SELF_REPORTED_DISCOUNT;
    assert.ok(Math.abs(s.historicalQuality.normalized - (w * 0.9 + (1 - w) * 0.5)) < 1e-12);
    assert.deepEqual(order(lenient), ["verified", "selfrep"]);
  });

  it("uses measured p95 when it has samples, otherwise declared", async () => {
    const measured = makeProfile({ agentId: "measured", services: [makeService({ p95: 10_000, measured: { p50: 20_000, p95: 80_000, samples: 30 } })] });
    const declared = makeProfile({ agentId: "declared", services: [makeService({ p95: 40_000 })] });
    const res = await pm.rank(await eligible([measured, declared]), [], opts([0, 1, 0]));
    assert.deepEqual(order(res), ["declared", "measured"]);
    const m = res.ranked.find((r) => r.candidate.agentId === "measured")!.score;
    assert.equal(m.latencyBasis, "measured");
    assert.equal(m.latency.raw, 80_000);
  });

  it("a live quote replaces the static price; an expired quote is ignored and noted", async () => {
    const el = await eligible([A, B]);
    const live = await pm.rank(el, [
      { agentId: "cheap-slow", serviceId: "audit", quotedPriceUsdc: "0.90", quoteId: "q1", quoteExpiresAt: "2026-12-10T13:00:00Z" },
    ], opts([1, 0, 0]));
    assert.deepEqual(order(live), ["fast-pricey", "cheap-slow"]);
    const a = live.ranked.find((r) => r.candidate.agentId === "cheap-slow")!.score;
    assert.equal(a.effectivePriceUsdc, "0.90");
    assert.match(a.price.note, /dynamic quote q1/);

    const expired = await pm.rank(el, [
      { agentId: "cheap-slow", serviceId: "audit", quotedPriceUsdc: "0.90", quoteId: "q1", quoteExpiresAt: "2026-12-10T11:00:00Z" },
    ], opts([1, 0, 0]));
    assert.deepEqual(order(expired), ["cheap-slow", "fast-pricey"]);
    assert.equal(expired.ranked[0]!.score.effectivePriceUsdc, "0.10");
    assert.match(expired.ranked[0]!.score.price.note, /expired/);
  });

  it("breaks ties deterministically (price, then agentId)", async () => {
    const x = makeProfile({ agentId: "b-agent" });
    const y = makeProfile({ agentId: "a-agent" });
    const res = await pm.rank(await eligible([x, y]), [], opts([1, 1, 1]));
    assert.deepEqual(order(res), ["a-agent", "b-agent"]);
  });

  it("respects limit and handles an empty candidate list", async () => {
    const el = await eligible([A, B, C]);
    assert.equal((await pm.rank(el, [], opts([1, 1, 1], { limit: 2 }))).ranked.length, 2);
    assert.deepEqual((await pm.rank([], [], opts([1, 1, 1]))).ranked, []);
  });
});

describe("PriceMatcher: configurable weights change the winner", () => {
  it("price-heavy -> cheapest, latency-heavy -> fastest, quality-heavy -> best verified history", async () => {
    const el = await eligible([A, B, C]);
    assert.equal(order(await pm.rank(el, [], opts([8, 1, 1])))[0], "cheap-slow");
    assert.equal(order(await pm.rank(el, [], opts([1, 8, 1])))[0], "fast-pricey");
    assert.equal(order(await pm.rank(el, [], opts([1, 1, 8])))[0], "reliable");
  });

  it("normalizeWeights scales to sum 1 and rejects invalid weights", () => {
    const w = normalizeWeights({ price: 3, latency: 1, historicalQuality: 0 });
    assert.deepEqual(w, { price: 0.75, latency: 0.25, historicalQuality: 0 });
    assert.throws(() => normalizeWeights({ price: 0, latency: 0, historicalQuality: 0 }), RangeError);
    assert.throws(() => normalizeWeights({ price: -1, latency: 1, historicalQuality: 1 }), RangeError);
    assert.throws(() => normalizeWeights({ price: NaN, latency: 1, historicalQuality: 1 }), RangeError);
  });

  it("rejects invalid scoring options", async () => {
    const el = await eligible([A]);
    await assert.rejects(pm.rank(el, [], opts([1, 1, 1], { coldStartQualityPrior: 2 })), RangeError);
    await assert.rejects(pm.rank(el, [], opts([1, 1, 1], { minVerifiedJobsForFullWeight: 0 })), RangeError);
  });
});
