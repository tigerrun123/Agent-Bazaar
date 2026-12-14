/**
 * Service Manifest validator. Pure, zero I/O, no clock, no keys, no network.
 *
 * Hash: manifest_hash = SHA-256( UTF-8( JCS_RFC8785( manifest WITHOUT the top-level "attestation_binding" member ) ) ).
 * attestation_binding is excluded because it carries the hash itself (circular otherwise). Optional provenance fields ARE included,
 * so changing version_hash / model_id / deployer_id / strategy_hash changes the manifest hash.
 *
 * JSON Schema validity is NOT implemented here: the two schema checks are injected (ctx.isValidJsonSchema, ctx.isManifestSchemaValid)
 * so this file has no dependency. ajv exists locally only in /workspace/acr-tools (test tooling), not as an acr dependency.
 */
import type { Bytes32 } from "../interfaces/matching.js";
import type {
  JsonSchemaDocument,
  ManifestHashPayload,
  ManifestIssue,
  ManifestValidationContext,
  ManifestValidationResult,
  ServiceManifest,
} from "../interfaces/manifest.js";
import { canonicalizeJcs, isBytes32, sha256Bytes32, utf8 } from "./contract-hash.js";
import { cmpDecimal, isDecimalString } from "./decimal.js";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Returns the manifest without attestation_binding. Throws if the input is not an object. */
export function manifestHashPayload(manifest: unknown): ManifestHashPayload {
  if (!isObj(manifest)) throw new TypeError("manifest must be a JSON object");
  const { attestation_binding: _drop, ...rest } = manifest;
  void _drop;
  return rest as unknown as ManifestHashPayload;
}

/** The exact bytes that are hashed. */
export function manifestCanonicalBytes(manifest: unknown): Uint8Array {
  return utf8(canonicalizeJcs(manifestHashPayload(manifest)));
}

export function computeManifestHash(manifest: unknown): Bytes32 {
  return sha256Bytes32(manifestCanonicalBytes(manifest));
}

const REQUIRED = ["manifest_version", "agent_id", "capabilities", "io_format", "pricing_range", "sla_tier", "contract_template_choice", "arbitration_mode", "attestation_binding"] as const;
const SLA_TIERS = ["retail", "institutional"];
const ARB_MODES = ["onchain", "offchain"];
const ALLOWED_CHAINS = [84532, 31337];
const DECIMAL_RE = /^(0|[1-9][0-9]*)(\.[0-9]{1,18})?$/;

export function validateManifest(input: unknown, ctx: ManifestValidationContext): ManifestValidationResult {
  const issues: ManifestIssue[] = [];
  const add = (code: ManifestIssue["code"], path: string, detail: string): void => {
    issues.push({ code, path, detail });
  };

  if (!isObj(input)) {
    return { status: "rejected", issues: [{ code: "MANIFEST_SCHEMA_INVALID", path: "", detail: "manifest must be a JSON object" }] };
  }
  const m = input as Partial<ServiceManifest> & Record<string, unknown>;

  // 1. required fields present
  for (const k of REQUIRED) if (!(k in m) || m[k] === undefined) add("MANIFEST_FIELD_MISSING", "/" + k, "required field is missing");

  // 2. structural schema check (injected)
  const schemaRes = ctx.isManifestSchemaValid(input);
  if (!schemaRes.valid) for (const e of schemaRes.errors) add("MANIFEST_SCHEMA_INVALID", "", e);

  // 3. enums that deserve their own reason code
  if ("sla_tier" in m && !SLA_TIERS.includes(m.sla_tier as string)) add("SLA_TIER_INVALID", "/sla_tier", "sla_tier must be retail or institutional");
  if ("arbitration_mode" in m && !ARB_MODES.includes(m.arbitration_mode as string)) add("ARBITRATION_MODE_INVALID", "/arbitration_mode", "arbitration_mode must be exactly one of onchain or offchain");

  // 4. canonicalisable + hash
  let hash: Bytes32 | undefined;
  try {
    hash = computeManifestHash(input);
  } catch (e) {
    add("MANIFEST_NOT_CANONICALIZABLE", "", e instanceof Error ? e.message : "cannot canonicalise");
  }

  // 5. declared hash inside attestation_binding must equal the computed hash
  const binding = m.attestation_binding;
  if (isObj(binding) && hash !== undefined) {
    const declared = binding["manifest_hash"];
    if (typeof declared === "string" && isBytes32(declared) && declared !== hash) {
      add("MANIFEST_HASH_DECLARED_MISMATCH", "/attestation_binding/manifest_hash", "declared " + declared + " differs from computed " + hash);
    }
    const chain = binding["chain_id"];
    if (chain !== undefined && !ALLOWED_CHAINS.includes(chain as number)) add("CHAIN_NOT_ALLOWED", "/attestation_binding/chain_id", "only 84532 and 31337 are allowed");
  }

  // 6. pricing
  const pr = m.pricing_range;
  if (isObj(pr)) {
    const vals = [pr["min"], pr["suggested"], pr["max"]];
    const okNums = vals.every((v) => typeof v === "string" && DECIMAL_RE.test(v) && isDecimalString(v));
    if (okNums) {
      const [mn, sg, mx] = vals as [string, string, string];
      if (cmpDecimal(mn, sg) > 0 || cmpDecimal(sg, mx) > 0) add("PRICING_RANGE_ORDER_INVALID", "/pricing_range", "must satisfy min <= suggested <= max");
      const allowed = ctx.allowedPricing;
      if (allowed === null) {
        add("PRICING_ALLOWED_RANGE_UNAVAILABLE", "/pricing_range", "no allowed pricing range configured (fail closed)");
      } else {
        if (allowed.unit !== pr["unit"]) add("PRICING_UNIT_MISMATCH", "/pricing_range/unit", "allowed range is for unit " + allowed.unit);
        else if (cmpDecimal(mn, allowed.allowedMin) < 0 || cmpDecimal(mx, allowed.allowedMax) > 0) {
          add("PRICING_OUT_OF_ALLOWED_BOUNDS", "/pricing_range", "range [" + mn + ", " + mx + "] is outside allowed [" + allowed.allowedMin + ", " + allowed.allowedMax + "]");
        }
      }
    } else {
      add("MANIFEST_SCHEMA_INVALID", "/pricing_range", "min/suggested/max must be non-negative decimal strings");
    }
  }

  // 7. io_format and capability schemas must themselves be valid JSON Schemas
  const io = m.io_format;
  if (isObj(io)) {
    for (const side of ["input", "output"] as const) {
      const s = io[side];
      if (isObj(s) && "json_schema" in s) {
        if (!ctx.isValidJsonSchema(s["json_schema"] as JsonSchemaDocument)) add("IO_FORMAT_SCHEMA_INVALID", "/io_format/" + side + "/json_schema", "not a valid JSON Schema");
      }
    }
  }
  if (Array.isArray(m.capabilities)) {
    m.capabilities.forEach((c, i) => {
      if (!isObj(c)) return;
      for (const k of ["input_schema", "output_schema"] as const) {
        if (k in c && !ctx.isValidJsonSchema(c[k] as JsonSchemaDocument)) add("CAPABILITY_SCHEMA_INVALID", "/capabilities/" + String(i) + "/" + k, "not a valid JSON Schema");
      }
    });
  }

  // 8. template registry (optional)
  const tc = m.contract_template_choice;
  if (ctx.templateExists !== undefined && isObj(tc) && typeof tc["template_id"] === "string") {
    const v = tc["template_version"];
    if (!ctx.templateExists(tc["template_id"], typeof v === "string" ? v : undefined)) add("CONTRACT_TEMPLATE_UNKNOWN", "/contract_template_choice/template_id", "template not found in registry");
  }

  // 9. attestation binding
  let pending = false;
  const att = ctx.attestation;
  if (att === undefined) {
    pending = true;
  } else if (att === null || !att.found) {
    add("MANIFEST_ATTESTATION_MISSING", "/attestation_binding", "no attestation found for this manifest");
  } else if (att.revoked === true) {
    add("MANIFEST_ATTESTATION_REVOKED", "/attestation_binding", "attestation is revoked");
  } else if (att.verified !== true) {
    add("MANIFEST_ATTESTATION_UNVERIFIED", "/attestation_binding", "attestation is not verified");
  } else if (att.manifestHash === undefined) {
    add("MANIFEST_ATTESTATION_FIELD_MISSING", "/attestation_binding", "attestation carries no manifest hash field");
  } else if (hash === undefined || att.manifestHash.toLowerCase() !== hash) {
    add("MANIFEST_HASH_MISMATCH", "/attestation_binding", "attestation manifest hash " + att.manifestHash + " differs from computed " + String(hash));
  }
  if (att !== undefined && att !== null && att.chainId !== undefined && !ALLOWED_CHAINS.includes(att.chainId)) add("CHAIN_NOT_ALLOWED", "/attestation_binding/chain_id", "attestation chain not allowed");

  const status = issues.length > 0 ? "rejected" : pending ? "pending_attestation" : "accepted";
  return { status, ...(hash !== undefined ? { manifestHash: hash } : {}), issues };
}
