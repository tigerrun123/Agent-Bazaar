import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { profileFromJson, profileToJson, ProfileMappingError } from "../src/profile-mapper.js";
import { loadExampleJson } from "./helpers.js";

describe("profile mapper (snake_case JSON <-> camelCase TS)", () => {
  it("maps the example profile to typed camelCase fields", () => {
    const p = profileFromJson(loadExampleJson());
    assert.equal(p.agentId, "example-solana-auditor");
    assert.equal(p.services.length, 2);
    const audit = p.services[0]!;
    assert.equal(audit.serviceId, "audit-basic");
    assert.deepEqual(audit.capabilityTypes, ["code.audit.solana"]);
    assert.equal(audit.latency.declared.p95Ms, 90000);
    assert.equal(audit.latency.measured?.sampleSize, 0);
    assert.equal(audit.pricing.model, "tiered");
    assert.equal(audit.pricing.tiers?.[1]?.upToUnits, null);
    assert.equal(audit.pricing.x402?.maxAmountRequired, "2.00");
    assert.equal(p.historicalQuality.verified, null);
    assert.equal(p.easAttestations[0]?.chainId, 84532);
    assert.equal(p.wallet.restrictedPolicy.perTxLimitUsdc, "5.00");
    assert.ok(p.wallet.restrictedPolicy.deniedActions.includes("withdraw"));
  });

  it("round-trips: toJson(fromJson(example)) deep-equals the example (all schema fields aligned)", () => {
    const json = loadExampleJson();
    assert.deepEqual(profileToJson(profileFromJson(json)), json);
  });

  it("does not rewrite keys inside free-form objects (inline json_schema, external_refs)", () => {
    const json = loadExampleJson() as any;
    json.services[0].input_format.json_schema = { some_key: { nested_key: 1 } };
    json.external_refs = { agentbazaar_authority: "abc", nft_8004: "x" };
    const p = profileFromJson(json);
    assert.deepEqual(p.services[0]!.inputFormat.jsonSchema, { some_key: { nested_key: 1 } });
    assert.deepEqual(p.externalRefs, { agentbazaar_authority: "abc", nft_8004: "x" });
    assert.deepEqual(profileToJson(p), json);
  });

  it("rejects mainnet chain_id 8453", () => {
    const json = loadExampleJson() as any;
    json.eas_attestations[0].chain_id = 8453;
    assert.throws(() => profileFromJson(json), (e: unknown) => e instanceof ProfileMappingError && /chain_id/.test((e as Error).message));
  });

  it("rejects malformed money strings", () => {
    const json = loadExampleJson() as any;
    json.services[0].pricing.base_price = "0,50";
    assert.throws(() => profileFromJson(json), ProfileMappingError);
  });

  it("rejects a missing required field and a wrong schema_version", () => {
    const a = loadExampleJson() as any;
    delete a.agent_id;
    assert.throws(() => profileFromJson(a), ProfileMappingError);
    const b = loadExampleJson() as any;
    b.schema_version = "9.9.9";
    assert.throws(() => profileFromJson(b), ProfileMappingError);
  });

  it("rejects tiered pricing without tiers", () => {
    const json = loadExampleJson() as any;
    delete json.services[0].pricing.tiers;
    assert.throws(() => profileFromJson(json), ProfileMappingError);
  });
});
