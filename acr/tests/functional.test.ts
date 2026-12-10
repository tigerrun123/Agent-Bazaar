import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FunctionalMatcher, bestCasePrice, mimeCompatible } from "../src/functional-matcher.js";
import { attestation, fixedNow, loadExampleProfile, makeProfile, makeService, reqs, SCHEMA_CAP } from "./helpers.js";
import type { RejectedCandidate } from "../interfaces/matching.js";

const matcher = new FunctionalMatcher({ now: fixedNow });
const easReq = { kinds: ["capability" as const], chainId: 84532 as const };

function rejectionFor(rejected: RejectedCandidate[], agentId: string): RejectedCandidate {
  const r = rejected.find((x) => x.agentId === agentId);
  assert.ok(r, "expected a rejection for " + agentId);
  return r;
}

describe("FunctionalMatcher: pass", () => {
  it("passes a service that satisfies every constraint", async () => {
    const p = makeProfile({ agentId: "ok" });
    const res = await matcher.match(
      reqs({
        inputFormat: { mimeTypes: ["application/json"], protocol: "http-json" },
        acceptableOutputMimeTypes: ["text/markdown"],
        protocols: ["http-json"],
        maxP50Ms: 20_000,
        maxP95Ms: 60_000,
        maxTimeoutMs: 120_000,
        minEas: easReq,
      }),
      [p],
    );
    assert.equal(res.rejected.length, 0);
    assert.equal(res.eligible.length, 1);
    assert.equal(res.eligible[0]!.agentId, "ok");
    assert.equal(res.eligible[0]!.bestCasePriceUsdc, "0.50");
    assert.equal(res.eligible[0]!.qualifyingAttestations.length, 1);
  });

  it("passes the shipped example profile (audit-basic) and rejects its other service on capability", async () => {
    const ex = loadExampleProfile();
    const res = await matcher.match(
      reqs({
        inputFormat: { mimeTypes: ["application/json"] },
        maxP95Ms: 100_000, // declared p95 is 90000; measured has sampleSize 0 so it is ignored
        minEas: { ...easReq, maxAgeSeconds: 7 * 86400 },
      }),
      [ex],
    );
    assert.deepEqual(res.eligible.map((c) => c.serviceId), ["audit-basic"]);
    assert.equal(res.eligible[0]!.bestCasePriceUsdc, "0.40"); // tiered: min(base 0.50, tiers 0.50/0.40), floor min_price 0.40
    const rej = res.rejected.find((r) => r.serviceId === "report-md");
    assert.deepEqual(rej?.reasons, ["capability_missing"]);
    assert.match(rej?.detail ?? "", /missing=code\.audit\.solana/);
  });

  it("supports wildcard mime types and ignores parameters", () => {
    assert.ok(mimeCompatible("text/*", "text/markdown"));
    assert.ok(mimeCompatible("application/json; charset=utf-8", "APPLICATION/JSON"));
    assert.ok(!mimeCompatible("text/plain", "application/json"));
  });

  it("bestCasePrice: fixed, tiered, dynamic_quote (with and without min_price)", () => {
    const fixed = makeService({ price: "0.30" }).pricing;
    assert.equal(bestCasePrice(fixed), "0.30");
    assert.equal(bestCasePrice({ ...fixed, model: "tiered", tiers: [{ upToUnits: 10, unitPrice: "0.30" }, { upToUnits: null, unitPrice: "0.20" }] }), "0.20");
    assert.equal(bestCasePrice({ ...fixed, model: "dynamic_quote", minPrice: "0.10" }), "0.10");
    assert.equal(bestCasePrice({ ...fixed, model: "dynamic_quote" }), "0.30");
  });
});

describe("FunctionalMatcher: rejection with auditable reasons", () => {
  it("rejects on capability mismatch", async () => {
    const p = makeProfile({ agentId: "cap", services: [makeService({ capabilities: ["translate.en.zh"] })] });
    const { eligible, rejected } = await matcher.match(reqs(), [p]);
    assert.equal(eligible.length, 0);
    const r = rejectionFor(rejected, "cap");
    assert.deepEqual(r.reasons, ["capability_missing"]);
    assert.equal(r.serviceId, "audit");
    assert.match(r.detail ?? "", /missing=code\.audit\.solana/);
  });

  it("requires ALL required capabilities in the same service", async () => {
    const p = makeProfile({ agentId: "partial", services: [makeService({ capabilities: ["code.audit.solana"] })] });
    const { rejected } = await matcher.match(reqs({ requiredCapabilities: ["code.audit.solana", "report.write.markdown"] }), [p]);
    assert.match(rejectionFor(rejected, "partial").detail ?? "", /missing=report\.write\.markdown/);
  });

  it("rejects on input and output format mismatch", async () => {
    const p = makeProfile({ agentId: "fmt", services: [makeService({ inMime: ["text/plain"], outMime: ["application/pdf"] })] });
    const { rejected } = await matcher.match(
      reqs({ inputFormat: { mimeTypes: ["application/json"] }, acceptableOutputMimeTypes: ["text/markdown"] }),
      [p],
    );
    const r = rejectionFor(rejected, "fmt");
    assert.deepEqual([...r.reasons].sort(), ["input_format_incompatible", "output_format_incompatible"]);
  });

  it("rejects on protocol (declared elsewhere, or undeclared)", async () => {
    const p = makeProfile({ agentId: "proto", services: [makeService({ protocol: "mcp" })] });
    const noProto = makeService({ serviceId: "none" });
    delete noProto.inputFormat.protocol;
    delete noProto.outputFormat.protocol;
    const q = makeProfile({ agentId: "undeclared", services: [noProto] });
    const { rejected } = await matcher.match(reqs({ protocols: ["http-json", "a2a"] }), [p, q]);
    assert.deepEqual(rejectionFor(rejected, "proto").reasons, ["protocol_unsupported"]);
    assert.match(rejectionFor(rejected, "proto").detail ?? "", /declared=mcp/);
    assert.match(rejectionFor(rejected, "undeclared").detail ?? "", /declared=none/);
  });

  it("rejects when declared latency exceeds bounds, naming each violated bound", async () => {
    const p = makeProfile({ agentId: "slow", services: [makeService({ p50: 50_000, p95: 200_000, timeout: 400_000 })] });
    const { rejected } = await matcher.match(reqs({ maxP50Ms: 20_000, maxP95Ms: 100_000, maxTimeoutMs: 300_000 }), [p]);
    const r = rejectionFor(rejected, "slow");
    assert.deepEqual(r.reasons, ["latency_exceeds_bound"]);
    assert.match(r.detail ?? "", /declared_p50=50000>20000/);
    assert.match(r.detail ?? "", /declared_p95=200000>100000/);
    assert.match(r.detail ?? "", /declared_timeout=400000>300000/);
  });

  it("uses measured latency too when it has samples, and ignores it when sampleSize is 0", async () => {
    const liar = makeProfile({ agentId: "liar", services: [makeService({ p95: 20_000, measured: { p50: 15_000, p95: 90_000, samples: 50 } })] });
    const noSamples = makeProfile({ agentId: "nosamples", services: [makeService({ p95: 20_000, measured: { p50: 15_000, p95: 90_000, samples: 0 } })] });
    const { eligible, rejected } = await matcher.match(reqs({ maxP95Ms: 30_000 }), [liar, noSamples]);
    assert.match(rejectionFor(rejected, "liar").detail ?? "", /measured_p95=90000>30000/);
    assert.deepEqual(eligible.map((c) => c.agentId), ["nosamples"]);
  });

  it("rejects over budget using the best-case price (inclusive boundary passes)", async () => {
    const dear = makeProfile({ agentId: "dear", services: [makeService({ price: "1.50" })] });
    const edge = makeProfile({ agentId: "edge", services: [makeService({ price: "1.00" })] });
    const { eligible, rejected } = await matcher.match(reqs({ budgetCapUsdc: "1.00" }), [dear, edge]);
    assert.deepEqual(rejectionFor(rejected, "dear").reasons, ["over_budget"]);
    assert.match(rejectionFor(rejected, "dear").detail ?? "", /best_case_price=1\.50 budget_cap=1\.00/);
    assert.deepEqual(eligible.map((c) => c.agentId), ["edge"]);
  });

  it("rejects inactive services by default and allows them with activeOnly=false", async () => {
    const p = makeProfile({ agentId: "paused", services: [makeService({ status: "paused" })] });
    assert.deepEqual(rejectionFor((await matcher.match(reqs(), [p])).rejected, "paused").reasons, ["service_inactive"]);
    assert.equal((await matcher.match(reqs({ activeOnly: false }), [p])).eligible.length, 1);
  });

  it("collects multiple reasons for one service", async () => {
    const p = makeProfile({ agentId: "multi", services: [makeService({ capabilities: ["x.y"], price: "9.00", p95: 999_999 })] });
    const { rejected } = await matcher.match(reqs({ maxP95Ms: 1000 }), [p]);
    assert.deepEqual([...rejectionFor(rejected, "multi").reasons].sort(), ["capability_missing", "latency_exceeds_bound", "over_budget"]);
  });

  it("evaluates each service of an agent independently", async () => {
    const good = makeService({ serviceId: "good" });
    const bad = makeService({ serviceId: "bad", price: "5.00" });
    const { eligible, rejected } = await matcher.match(reqs(), [makeProfile({ agentId: "two", services: [good, bad] })]);
    assert.deepEqual(eligible.map((c) => c.serviceId), ["good"]);
    assert.equal(rejected.find((r) => r.serviceId === "bad")?.reasons[0], "over_budget");
  });
});

describe("FunctionalMatcher: EAS requirements", () => {
  it("rejects when the required attestation is missing", async () => {
    const p = makeProfile({ agentId: "noeas", attestations: [] });
    const { rejected } = await matcher.match(reqs({ minEas: easReq }), [p]);
    assert.deepEqual(rejectionFor(rejected, "noeas").reasons, ["eas_requirement_unmet"]);
    assert.match(rejectionFor(rejected, "noeas").detail ?? "", /capability: need 1, qualifying 0 \(on_chain=0/);
  });

  it("rejects a revoked attestation (revoked flag, or revokedAt set)", async () => {
    const a = makeProfile({ agentId: "rev", attestations: [attestation({ revoked: true, revokedAt: "2026-12-09T10:00:00Z" })] });
    const b = makeProfile({ agentId: "rev2", attestations: [attestation({ revoked: false, revokedAt: "2026-12-09T10:00:00Z" })] });
    const { rejected } = await matcher.match(reqs({ minEas: easReq }), [a, b]);
    assert.deepEqual(rejectionFor(rejected, "rev").reasons, ["attestation_revoked_or_unverified"]);
    assert.match(rejectionFor(rejected, "rev").detail ?? "", /revoked=1/);
    assert.deepEqual(rejectionFor(rejected, "rev2").reasons, ["attestation_revoked_or_unverified"]);
  });

  it("rejects an expired (too old) attestation as unmet", async () => {
    const p = makeProfile({ agentId: "old", attestations: [attestation({ attestedAt: "2026-10-01T00:00:00Z" })] });
    const { rejected } = await matcher.match(reqs({ minEas: { ...easReq, maxAgeSeconds: 30 * 86400 } }), [p]);
    assert.deepEqual(rejectionFor(rejected, "old").reasons, ["eas_requirement_unmet"]);
    assert.match(rejectionFor(rejected, "old").detail ?? "", /stale=1/);
  });

  it("rejects wrong kind, wrong chain, non-allowlisted schema, and non-independent attester", async () => {
    const wrongKind = makeProfile({ agentId: "kind", attestations: [attestation({ kind: "identity" })] });
    const wrongChain = makeProfile({ agentId: "chain", attestations: [attestation({ chainId: 31337 })] });
    const wrongSchema = makeProfile({ agentId: "schema", attestations: [attestation({ schemaUid: "0x" + "99".repeat(32) })] });
    const selfAttested = makeProfile({ agentId: "self", attestations: [attestation({ independent: false })] });
    const { rejected } = await matcher.match(
      reqs({ minEas: { ...easReq, allowedSchemaUids: [SCHEMA_CAP], requireIndependent: true } }),
      [wrongKind, wrongChain, wrongSchema, selfAttested],
    );
    assert.deepEqual(rejectionFor(rejected, "kind").reasons, ["eas_requirement_unmet"]);
    assert.deepEqual(rejectionFor(rejected, "chain").reasons, ["eas_requirement_unmet"]);
    assert.deepEqual(rejectionFor(rejected, "schema").reasons, ["attestation_revoked_or_unverified"]);
    assert.match(rejectionFor(rejected, "schema").detail ?? "", /schema_excluded=1/);
    assert.deepEqual(rejectionFor(rejected, "self").reasons, ["attestation_revoked_or_unverified"]);
    assert.match(rejectionFor(rejected, "self").detail ?? "", /not_independent=1/);
  });

  it("honours minCountPerKind and requires every listed kind", async () => {
    const one = makeProfile({ agentId: "one", attestations: [attestation()] });
    const two = makeProfile({
      agentId: "two",
      attestations: [attestation(), attestation({ attestationUid: "0x" + "23".repeat(32) }), attestation({ kind: "fill_history", attestationUid: "0x" + "24".repeat(32) })],
    });
    const { eligible, rejected } = await matcher.match(
      reqs({ minEas: { kinds: ["capability", "fill_history"], minCountPerKind: 1, chainId: 84532 } }),
      [one, two],
    );
    assert.deepEqual(eligible.map((c) => c.agentId), ["two"]);
    assert.match(rejectionFor(rejected, "one").detail ?? "", /fill_history: need 1, qualifying 0/);
    const strict = await matcher.match(reqs({ minEas: { ...easReq, minCountPerKind: 2 } }), [one, two]);
    assert.deepEqual(strict.eligible.map((c) => c.agentId), ["two"]);
  });
});

describe("FunctionalMatcher: input guards", () => {
  it("throws on allowSplit=true (unsupported) instead of approximating", () => {
    assert.throws(() => matcher.matchSync(reqs({ allowSplit: true }), []), /allowSplit/);
  });
  it("throws on empty required capabilities and an invalid budget string", () => {
    assert.throws(() => matcher.matchSync(reqs({ requiredCapabilities: [] }), []), RangeError);
    assert.throws(() => matcher.matchSync(reqs({ budgetCapUsdc: "abc" }), []), RangeError);
  });
});
