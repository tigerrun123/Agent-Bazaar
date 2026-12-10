import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { TwoLayerMatchingEngine } from "../src/price-matcher.js";
import { attestation, fixedNow, loadExampleProfile, makeProfile, makeService, metrics, reqs } from "./helpers.js";
import type { ScoringOptions } from "../interfaces/matching.js";

const engine = new TwoLayerMatchingEngine({ now: fixedNow });
const balanced: ScoringOptions = { weights: { price: 1, latency: 1, historicalQuality: 1 } };
const easReq = { kinds: ["capability" as const], chainId: 84532 as const };

const good = makeProfile({ agentId: "good", services: [makeService({ price: "0.30", p95: 30_000 })], verified: metrics(50, 0.95, 0.02) });
const better = makeProfile({ agentId: "better", services: [makeService({ price: "0.20", p95: 20_000 })], verified: metrics(80, 0.98, 0.01) });
const wrongCap = makeProfile({ agentId: "wrongcap", services: [makeService({ capabilities: ["translate.en.zh"], price: "0.01", p95: 1000 })] });
const noEas = makeProfile({ agentId: "noeas", attestations: [], services: [makeService({ price: "0.05", p95: 1000 })] });
const revoked = makeProfile({ agentId: "revoked", attestations: [attestation({ revoked: true, revokedAt: "2026-12-09T09:00:00Z" })] });
const tooDear = makeProfile({ agentId: "toodear", services: [makeService({ price: "3.00" })] });

describe("TwoLayerMatchingEngine: end to end (filter -> rank)", () => {
  it("only Layer-1 survivors are ranked; every other candidate has an audited rejection", async () => {
    const res = await engine.match(reqs({ minEas: easReq }), [wrongCap, good, noEas, better, revoked, tooDear], balanced);
    assert.deepEqual(res.functional.eligible.map((c) => c.agentId), ["good", "better"]);
    assert.deepEqual(res.price.ranked.map((r) => r.candidate.agentId), ["better", "good"]);
    assert.deepEqual(res.price.ranked.map((r) => r.rank), [1, 2]);

    const reasons = Object.fromEntries(res.functional.rejected.map((r) => [r.agentId, r.reasons]));
    assert.deepEqual(reasons["wrongcap"], ["capability_missing"]);
    assert.deepEqual(reasons["noeas"], ["eas_requirement_unmet"]);
    assert.deepEqual(reasons["revoked"], ["attestation_revoked_or_unverified"]);
    assert.deepEqual(reasons["toodear"], ["over_budget"]);
    // cheap/fast but ineligible candidates must never appear in the ranking
    assert.ok(!res.price.ranked.some((r) => ["wrongcap", "noeas"].includes(r.candidate.agentId)));
  });

  it("ranking breakdowns are present and consistent", async () => {
    const res = await engine.match(reqs(), [good, better], balanced);
    for (const r of res.price.ranked) {
      const s = r.score;
      assert.ok(Math.abs(s.price.contribution + s.latency.contribution + s.historicalQuality.contribution - s.total) < 1e-12);
    }
    assert.equal(res.price.ranked[0]!.candidate.agentId, "better");
  });

  it("weights flow through the engine and can flip the winner", async () => {
    const fastExpensive = makeProfile({ agentId: "fast", services: [makeService({ price: "0.90", p95: 2_000 })], verified: metrics(50, 0.9, 0.05) });
    const slowCheap = makeProfile({ agentId: "slow", services: [makeService({ price: "0.10", p95: 100_000 })], verified: metrics(50, 0.9, 0.05) });
    const r1 = await engine.match(reqs(), [fastExpensive, slowCheap], { weights: { price: 10, latency: 1, historicalQuality: 1 } });
    const r2 = await engine.match(reqs(), [fastExpensive, slowCheap], { weights: { price: 1, latency: 10, historicalQuality: 1 } });
    assert.equal(r1.price.ranked[0]!.candidate.agentId, "slow");
    assert.equal(r2.price.ranked[0]!.candidate.agentId, "fast");
  });

  it("a live quote above the budget cap eliminates a candidate (over_budget), an expired one does not", async () => {
    const quotes = [
      { agentId: "good", serviceId: "audit", quotedPriceUsdc: "1.50", quoteId: "q-good", quoteExpiresAt: "2026-12-10T13:00:00Z" },
      { agentId: "better", serviceId: "audit", quotedPriceUsdc: "1.50", quoteId: "q-better", quoteExpiresAt: "2026-12-10T11:00:00Z" },
    ];
    const res = await engine.match(reqs({ budgetCapUsdc: "1.00" }), [good, better], balanced, quotes);
    assert.deepEqual(res.price.ranked.map((r) => r.candidate.agentId), ["better"]);
    const rej = res.functional.rejected.find((r) => r.agentId === "good");
    assert.deepEqual(rej?.reasons, ["over_budget"]);
    assert.match(rej?.detail ?? "", /quote q-good price=1\.50 budget_cap=1\.00/);
    // expired quote ignored -> ranked on its static price
    assert.equal(res.price.ranked[0]!.score.effectivePriceUsdc, "0.20");
  });

  it("returns an empty ranking (with rejections) when nobody qualifies", async () => {
    const res = await engine.match(reqs({ requiredCapabilities: ["nonexistent.capability"] }), [good, better], balanced);
    assert.deepEqual(res.price.ranked, []);
    assert.equal(res.functional.rejected.length, 2);
  });

  it("works on the shipped example profile mixed with in-memory fixtures", async () => {
    const ex = loadExampleProfile();
    const res = await engine.match(
      reqs({ inputFormat: { mimeTypes: ["application/json"] }, minEas: { ...easReq, maxAgeSeconds: 7 * 86400 } }),
      [ex, good],
      { weights: { price: 1, latency: 1, historicalQuality: 1 } },
    );
    const ids = res.price.ranked.map((r) => r.candidate.agentId + "/" + r.candidate.serviceId).sort();
    assert.deepEqual(ids, ["example-solana-auditor/audit-basic", "good/audit"]);
    const exRank = res.price.ranked.find((r) => r.candidate.agentId === "example-solana-auditor")!;
    assert.equal(exRank.score.qualityBasis, "prior"); // example has no verified history and self-reported is not used
    assert.equal(exRank.score.effectivePriceUsdc, "0.40");
  });

  it("is deterministic: same inputs and clock give identical output", async () => {
    const a = await engine.match(reqs(), [good, better], balanced);
    const b = await engine.match(reqs(), [good, better], balanced);
    assert.deepEqual(a, b);
  });
});
