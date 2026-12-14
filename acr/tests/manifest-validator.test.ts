import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { AllowedPricingRange, ManifestValidationContext } from "../interfaces/manifest.js";
import { computeManifestHash, manifestCanonicalBytes, manifestHashPayload, validateManifest } from "../src/manifest-validator.js";
import { canonicalizeJcs, sha256Bytes32, utf8 } from "../src/contract-hash.js";

/**
 * ajv lives in /workspace/acr-tools (test tooling), not in acr. It is loaded from there for the schema checks.
 * If it is missing the suite fails loudly rather than silently skipping.
 */
const req = createRequire(import.meta.url);
type AjvLike = { compile(s: unknown): ((d: unknown) => boolean) & { errors?: Array<{ instancePath: string; message?: string }> | null }; validateSchema(s: unknown): boolean };
const Ajv2020 = (req("/workspace/acr-tools/node_modules/ajv/dist/2020.js") as { default: new (o: object) => AjvLike }).default;
const addFormats = (req("/workspace/acr-tools/node_modules/ajv-formats/dist/index.js") as { default: (a: AjvLike) => void }).default;

const manifestSchema = JSON.parse(readFileSync(new URL("../../schemas/service-manifest.schema.json", import.meta.url), "utf8")) as object;
const example = (): Record<string, unknown> => JSON.parse(readFileSync(new URL("../../schemas/service-manifest.example.json", import.meta.url), "utf8")) as Record<string, unknown>;

const ajv = new Ajv2020({ strict: true, allErrors: true });
addFormats(ajv);
const validateSchemaDoc = ajv.compile(manifestSchema);
const metaAjv = new Ajv2020({ strict: false, allErrors: true });
addFormats(metaAjv);

const isValidJsonSchema = (s: unknown): boolean => {
  if (typeof s === "boolean") return true;
  if (typeof s !== "object" || s === null) return false;
  try {
    return metaAjv.validateSchema(s) === true;
  } catch {
    return false;
  }
};

/** ALL numbers below are synthetic TEST parameters, not recommendations. */
const ALLOWED: AllowedPricingRange = { unit: "per_task", currency: "USDC", allowedMin: "0.10", allowedMax: "5.00", parameterSetId: "TEST-ONLY" };

function ctx(over: Partial<ManifestValidationContext> = {}): ManifestValidationContext {
  return {
    allowedPricing: ALLOWED,
    isValidJsonSchema,
    isManifestSchemaValid: (m) => {
      const valid = validateSchemaDoc(m);
      return { valid, errors: valid ? [] : (validateSchemaDoc.errors ?? []).map((e) => e.instancePath + " " + (e.message ?? "")) };
    },
    ...over,
  };
}

/** Example manifest with attestation_binding.manifest_hash set to the real computed hash. */
function good(): Record<string, unknown> {
  const m = example();
  (m["attestation_binding"] as Record<string, unknown>)["manifest_hash"] = computeManifestHash(m);
  return m;
}
const attested = (m: Record<string, unknown>, over: Record<string, unknown> = {}) => ({ found: true, verified: true, revoked: false, manifestHash: computeManifestHash(m), chainId: 31337, ...over });
const codes = (r: { issues: Array<{ code: string }> }): string[] => r.issues.map((i) => i.code);

describe("service manifest schema", () => {
  it("compiles in ajv strict mode and accepts the example", () => {
    assert.equal(validateSchemaDoc(example()), true, JSON.stringify(validateSchemaDoc.errors));
  });
  it("rejects unknown top-level fields, bad agent_id, bad enums, mainnet chain id", () => {
    const bad = (f: (m: Record<string, unknown>) => void): boolean => {
      const m = example();
      f(m);
      return validateSchemaDoc(m);
    };
    assert.equal(bad((m) => (m["extra"] = 1)), false);
    assert.equal(bad((m) => (m["agent_id"] = "Bad Id!")), false);
    assert.equal(bad((m) => (m["arbitration_mode"] = "hybrid")), false);
    assert.equal(bad((m) => (m["sla_tier"] = "gold")), false);
    assert.equal(bad((m) => ((m["attestation_binding"] as Record<string, unknown>)["chain_id"] = 8453)), false);
    assert.equal(bad((m) => ((m["pricing_range"] as Record<string, unknown>)["min"] = "1e3")), false);
    assert.equal(bad((m) => delete m["io_format"]), false);
  });
});

describe("manifest hash", () => {
  it("equals sha256(JCS(manifest without attestation_binding))", () => {
    const m = example();
    const { attestation_binding: _b, ...rest } = m;
    void _b;
    assert.equal(computeManifestHash(m), sha256Bytes32(utf8(canonicalizeJcs(rest))));
    assert.deepEqual(Object.keys(manifestHashPayload(m)).includes("attestation_binding"), false);
  });
  it("does not depend on attestation_binding (uid, declared hash) but does depend on every other field", () => {
    const a = example();
    const b = example();
    (b["attestation_binding"] as Record<string, unknown>)["attestation_uid"] = "0x" + "9".repeat(64);
    (b["attestation_binding"] as Record<string, unknown>)["manifest_hash"] = "0x" + "8".repeat(64);
    assert.equal(computeManifestHash(a), computeManifestHash(b));
    for (const f of ["agent_id", "sla_tier", "arbitration_mode", "model_id", "version_hash", "strategy_hash", "deployer_id"]) {
      const c = example();
      c[f] = f.endsWith("hash") ? "0x" + "3".repeat(64) : f === "sla_tier" ? "institutional" : f === "arbitration_mode" ? "onchain" : "changed-value";
      assert.notEqual(computeManifestHash(c), computeManifestHash(a), f);
    }
    const d = example();
    (d["pricing_range"] as Record<string, unknown>)["suggested"] = "0.60";
    assert.notEqual(computeManifestHash(d), computeManifestHash(a));
  });
  it("is independent of key order", () => {
    const a = example();
    const reordered = Object.fromEntries(Object.entries(a).reverse());
    assert.equal(computeManifestHash(a), computeManifestHash(reordered));
    assert.ok(manifestCanonicalBytes(a).length > 0);
  });
});

describe("validateManifest", () => {
  it("accepts a valid manifest whose attestation carries the same hash", () => {
    const m = good();
    const r = validateManifest(m, ctx({ attestation: attested(m) }));
    assert.equal(r.status, "accepted", JSON.stringify(r.issues));
    assert.deepEqual(r.issues, []);
    assert.equal(r.manifestHash, computeManifestHash(m));
  });
  it("is pending (not accepted) when no attestation facts are supplied", () => {
    const r = validateManifest(good(), ctx());
    assert.equal(r.status, "pending_attestation");
  });
  it("rejects when the attestation hash differs (MANIFEST_HASH_MISMATCH)", () => {
    const m = good();
    const r = validateManifest(m, ctx({ attestation: attested(m, { manifestHash: "0x" + "f".repeat(64) }) }));
    assert.equal(r.status, "rejected");
    assert.ok(codes(r).includes("MANIFEST_HASH_MISMATCH"));
  });
  it("rejects missing / unverified / revoked attestation and attestation without a manifest hash field", () => {
    const m = good();
    assert.ok(codes(validateManifest(m, ctx({ attestation: null }))).includes("MANIFEST_ATTESTATION_MISSING"));
    assert.ok(codes(validateManifest(m, ctx({ attestation: { found: false } }))).includes("MANIFEST_ATTESTATION_MISSING"));
    assert.ok(codes(validateManifest(m, ctx({ attestation: attested(m, { verified: false }) }))).includes("MANIFEST_ATTESTATION_UNVERIFIED"));
    assert.ok(codes(validateManifest(m, ctx({ attestation: attested(m, { revoked: true }) }))).includes("MANIFEST_ATTESTATION_REVOKED"));
    const noField = attested(m);
    delete (noField as Record<string, unknown>)["manifestHash"];
    assert.ok(codes(validateManifest(m, ctx({ attestation: noField }))).includes("MANIFEST_ATTESTATION_FIELD_MISSING"));
  });
  it("rejects a declared hash in attestation_binding that is not the computed one", () => {
    const m = good();
    (m["attestation_binding"] as Record<string, unknown>)["manifest_hash"] = "0x" + "a".repeat(64);
    assert.ok(codes(validateManifest(m, ctx({ attestation: attested(m) }))).includes("MANIFEST_HASH_DECLARED_MISMATCH"));
  });
  it("rejects missing required fields", () => {
    for (const k of ["agent_id", "capabilities", "io_format", "pricing_range", "sla_tier", "contract_template_choice", "arbitration_mode", "attestation_binding"]) {
      const m = good();
      delete m[k];
      const r = validateManifest(m, ctx({ attestation: attested(m) }));
      assert.equal(r.status, "rejected", k);
      assert.ok(codes(r).includes("MANIFEST_FIELD_MISSING"), k);
    }
  });
  it("rejects arbitration_mode outside {onchain, offchain} and bad sla_tier with their own codes", () => {
    const m = good();
    m["arbitration_mode"] = "hybrid";
    assert.ok(codes(validateManifest(m, ctx())).includes("ARBITRATION_MODE_INVALID"));
    const s = good();
    s["sla_tier"] = "gold";
    assert.ok(codes(validateManifest(s, ctx())).includes("SLA_TIER_INVALID"));
  });
  it("rejects min > suggested or suggested > max", () => {
    const a = good();
    (a["pricing_range"] as Record<string, unknown>)["min"] = "0.60";
    assert.ok(codes(validateManifest(a, ctx())).includes("PRICING_RANGE_ORDER_INVALID"));
    const b = good();
    (b["pricing_range"] as Record<string, unknown>)["suggested"] = "3.00";
    assert.ok(codes(validateManifest(b, ctx())).includes("PRICING_RANGE_ORDER_INVALID"));
  });
  it("rejects a range outside the allowed bounds, a unit mismatch, and fails closed when no allowed range exists", () => {
    const a = good();
    (a["pricing_range"] as Record<string, unknown>)["max"] = "9.00";
    assert.ok(codes(validateManifest(a, ctx())).includes("PRICING_OUT_OF_ALLOWED_BOUNDS"));
    const b = good();
    (b["pricing_range"] as Record<string, unknown>)["min"] = "0.01";
    assert.ok(codes(validateManifest(b, ctx())).includes("PRICING_OUT_OF_ALLOWED_BOUNDS"));
    assert.ok(codes(validateManifest(good(), ctx({ allowedPricing: { ...ALLOWED, unit: "per_minute" } }))).includes("PRICING_UNIT_MISMATCH"));
    assert.ok(codes(validateManifest(good(), ctx({ allowedPricing: null }))).includes("PRICING_ALLOWED_RANGE_UNAVAILABLE"));
  });
  it("accepts bounds exactly at the allowed limits", () => {
    const m = example();
    m["pricing_range"] = { currency: "USDC", unit: "per_task", min: "0.10", suggested: "1.00", max: "5.00" };
    (m["attestation_binding"] as Record<string, unknown>)["manifest_hash"] = computeManifestHash(m);
    assert.equal(validateManifest(m, ctx({ attestation: attested(m) })).status, "accepted");
  });
  it("rejects io_format whose json_schema is not a valid JSON Schema", () => {
    const m = good();
    ((m["io_format"] as Record<string, unknown>)["input"] as Record<string, unknown>)["json_schema"] = { type: "not-a-type" };
    const r = validateManifest(m, ctx());
    assert.ok(codes(r).includes("IO_FORMAT_SCHEMA_INVALID"));
    const c = good();
    ((c["capabilities"] as Array<Record<string, unknown>>)[0] as Record<string, unknown>)["output_schema"] = { type: 5 };
    assert.ok(codes(validateManifest(c, ctx())).includes("CAPABILITY_SCHEMA_INVALID"));
  });
  it("rejects an unknown contract template when a registry check is supplied", () => {
    const m = good();
    assert.ok(codes(validateManifest(m, ctx({ templateExists: () => false }))).includes("CONTRACT_TEMPLATE_UNKNOWN"));
    assert.equal(validateManifest(m, ctx({ templateExists: () => true, attestation: attested(m) })).status, "accepted");
  });
  it("rejects non-object input and reports every problem together", () => {
    assert.equal(validateManifest(null, ctx()).status, "rejected");
    assert.equal(validateManifest([], ctx()).status, "rejected");
    const m = good();
    m["arbitration_mode"] = "both";
    (m["pricing_range"] as Record<string, unknown>)["min"] = "4.00";
    const c = codes(validateManifest(m, ctx({ allowedPricing: null })));
    for (const want of ["ARBITRATION_MODE_INVALID", "PRICING_RANGE_ORDER_INVALID", "PRICING_ALLOWED_RANGE_UNAVAILABLE"]) assert.ok(c.includes(want), want);
  });
  it("does not mutate the manifest", () => {
    const m = good();
    const before = JSON.stringify(m);
    validateManifest(m, ctx({ attestation: attested(m) }));
    assert.equal(JSON.stringify(m), before);
  });
});
