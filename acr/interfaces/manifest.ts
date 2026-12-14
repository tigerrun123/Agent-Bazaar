/**
 * ACR Service Manifest — DRAFT v0.1 types (for Bruce's review). TYPES ONLY.
 * Companion to acr/docs/service-manifest-spec.md and acr/schemas/service-manifest.schema.json.
 * Wire format (JSON) is snake_case, like acr/schemas/agent-capability-profile.schema.json; the types below use the same names so
 * there is no mapping layer.
 * Imports types from ./matching.ts and ./contract.ts only; changes nothing there.
 */
import type { AllowedEasChainId, Bytes32, DecimalString, WireProtocol } from "./matching.js";
import type { JsonValue } from "./contract.js";

export type ManifestVersion = "acr-service-manifest/0.1.0";
export type ManifestSlaTier = "retail" | "institutional";
export type ManifestArbitrationMode = "onchain" | "offchain";
export type ManifestPricingUnit = "per_request" | "per_1k_tokens" | "per_minute" | "per_mb" | "per_task";

/** A JSON Schema document: an object or a boolean schema. */
export type JsonSchemaDocument = boolean | { [key: string]: JsonValue };

export interface ManifestCapability {
  capability_id: string;
  task_types: string[];
  description?: string;
  input_schema: JsonSchemaDocument;
  output_schema: JsonSchemaDocument;
}

export interface ManifestIoSide {
  mime_types: string[];
  protocol?: WireProtocol;
  json_schema: JsonSchemaDocument;
  max_bytes?: number;
}

export interface ManifestIoFormat {
  input: ManifestIoSide;
  output: ManifestIoSide;
}

export interface ManifestPricingRange {
  currency: "USDC";
  unit: ManifestPricingUnit;
  min: DecimalString;
  suggested: DecimalString;
  max: DecimalString;
}

export interface ManifestContractTemplateChoice {
  template_id: string;
  template_version?: string;
}

/** Carries the manifest hash. EXCLUDED from the hashed payload. */
export interface ManifestAttestationBinding {
  hash_algorithm: "sha256";
  canonicalization: "jcs-rfc8785";
  manifest_hash: Bytes32;
  attestation_uid?: Bytes32;
  chain_id?: AllowedEasChainId;
  schema_uid?: Bytes32;
}

export interface ServiceManifest {
  manifest_version: ManifestVersion;
  agent_id: string;
  capabilities: ManifestCapability[];
  io_format: ManifestIoFormat;
  pricing_range: ManifestPricingRange;
  sla_tier: ManifestSlaTier;
  contract_template_choice: ManifestContractTemplateChoice;
  arbitration_mode: ManifestArbitrationMode;
  attestation_binding: ManifestAttestationBinding;
  /** Optional provenance (responsibility layer). */
  version_hash?: Bytes32;
  model_id?: string;
  deployer_id?: string;
  strategy_hash?: Bytes32;
}

/** The manifest without attestation_binding: exactly the object that is canonicalised and hashed. */
export type ManifestHashPayload = Omit<ServiceManifest, "attestation_binding">;

/**
 * The range the exchange allows for a pricing unit. NOT implemented anywhere in acr/ today: this is a parameter/interface.
 * Where it comes from (governance, risk committee, per-category table) is an open decision.
 */
export interface AllowedPricingRange {
  unit: ManifestPricingUnit;
  currency: "USDC";
  /** Lowest price the exchange accepts for this unit. */
  allowedMin: DecimalString;
  /** Highest price the exchange accepts for this unit. */
  allowedMax: DecimalString;
  /** Identifier of the approved parameter set. */
  parameterSetId: string;
}

export interface IAllowedPricingRangeProvider {
  /** Returns null when no allowed range is configured for the unit: validation then fails closed. */
  getAllowedRange(unit: ManifestPricingUnit): AllowedPricingRange | null;
}

/** What the EAS attestation says about the manifest (read-only facts collected elsewhere). */
export interface ManifestAttestationFacts {
  found: boolean;
  revoked?: boolean;
  /** Result of the read-only EAS verification; only "verified" is acceptable. */
  verified?: boolean;
  /** Value of the manifest-hash field carried by the attestation; undefined = the attestation has no such field. */
  manifestHash?: Bytes32;
  chainId?: number;
  attestationUid?: Bytes32;
}

export interface ManifestValidationContext {
  /** null = not configured (fail closed). */
  allowedPricing: AllowedPricingRange | null;
  /**
   * undefined = attestation not checked yet (listing cannot be approved); null = no attestation supplied.
   */
  attestation?: ManifestAttestationFacts | null;
  /** Checks that a JSON Schema document is itself valid. Injected so this module stays dependency-free. */
  isValidJsonSchema: (schema: JsonSchemaDocument) => boolean;
  /** Checks that the manifest document satisfies service-manifest.schema.json (structure, types, enums). Injected. */
  isManifestSchemaValid: (manifest: unknown) => { valid: boolean; errors: string[] };
  /** Optional registry check: does the chosen template exist? */
  templateExists?: (templateId: string, version?: string) => boolean;
}

/** PROPOSED listing rejection reason codes. None of them exists in local code today. */
export type ManifestReasonCode =
  | "OK"
  | "MANIFEST_SCHEMA_INVALID"
  | "MANIFEST_FIELD_MISSING"
  | "MANIFEST_HASH_MISMATCH"
  | "MANIFEST_HASH_DECLARED_MISMATCH"
  | "MANIFEST_ATTESTATION_MISSING"
  | "MANIFEST_ATTESTATION_UNVERIFIED"
  | "MANIFEST_ATTESTATION_REVOKED"
  | "MANIFEST_ATTESTATION_FIELD_MISSING"
  | "MANIFEST_NOT_CANONICALIZABLE"
  | "PRICING_RANGE_ORDER_INVALID"
  | "PRICING_OUT_OF_ALLOWED_BOUNDS"
  | "PRICING_ALLOWED_RANGE_UNAVAILABLE"
  | "PRICING_UNIT_MISMATCH"
  | "IO_FORMAT_SCHEMA_INVALID"
  | "CAPABILITY_SCHEMA_INVALID"
  | "ARBITRATION_MODE_INVALID"
  | "SLA_TIER_INVALID"
  | "CONTRACT_TEMPLATE_UNKNOWN"
  | "CHAIN_NOT_ALLOWED";

export interface ManifestIssue {
  code: ManifestReasonCode;
  /** JSON pointer-ish path of the field concerned. */
  path: string;
  detail: string;
}

export type ListingStatus = "rejected" | "pending_attestation" | "accepted";

export interface ManifestValidationResult {
  status: ListingStatus;
  manifestHash?: Bytes32;
  issues: ManifestIssue[];
}

export interface IManifestValidator {
  validate(manifest: unknown, ctx: ManifestValidationContext): ManifestValidationResult;
  computeHash(manifest: unknown): Bytes32;
}
