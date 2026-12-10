/**
 * Profile mapper: JSON wire format (snake_case, acr/schemas/agent-capability-profile.schema.json)
 * <-> TypeScript types (camelCase, acr/interfaces/matching.ts).
 *
 * The mapping is explicit field by field (not a generic key converter) so that:
 *  - keys inside free-form objects (inline json_schema, external_refs) are never rewritten;
 *  - every field of the schema is accounted for, which the round-trip test checks.
 *
 * This performs structural checks (required fields, primitive types, enums used by the code),
 * not full JSON Schema validation. Full validation is done with ajv in the test tooling
 * (see acr/ARCHITECTURE.md); ajv is deliberately not a runtime dependency here.
 * No I/O, no network, no keys.
 */
import { isDecimalString } from "./decimal.js";
import type {
  AgentCapabilityProfile,
  AgentService,
  EasAttestationRef,
  EasMismatch,
  EasVerificationStatus,
  EasVerificationSummary,
  FormatSpec,
  HistoricalQuality,
  LatencyProfile,
  PriceTier,
  QualityMetrics,
  RestrictedPolicyMetadata,
  ServicePricing,
  WalletPublicInfo,
  X402Terms,
} from "../interfaces/matching.js";

export class ProfileMappingError extends Error {
  constructor(public readonly path: string, message: string) {
    super(path + ": " + message);
    this.name = "ProfileMappingError";
  }
}

type Obj = Record<string, unknown>;

function obj(v: unknown, path: string): Obj {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new ProfileMappingError(path, "expected object");
  return v as Obj;
}
function str(v: unknown, path: string): string {
  if (typeof v !== "string") throw new ProfileMappingError(path, "expected string");
  return v;
}
function num(v: unknown, path: string): number {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new ProfileMappingError(path, "expected finite number");
  return v;
}
function bool(v: unknown, path: string): boolean {
  if (typeof v !== "boolean") throw new ProfileMappingError(path, "expected boolean");
  return v;
}
function dec(v: unknown, path: string): string {
  const s = str(v, path);
  if (!isDecimalString(s)) throw new ProfileMappingError(path, "expected decimal string, got " + JSON.stringify(s));
  return s;
}
function arr(v: unknown, path: string): unknown[] {
  if (!Array.isArray(v)) throw new ProfileMappingError(path, "expected array");
  return v;
}
function strArr(v: unknown, path: string): string[] {
  return arr(v, path).map((x, i) => str(x, path + "[" + i + "]"));
}
function oneOf<T extends string>(v: unknown, allowed: readonly T[], path: string): T {
  const s = str(v, path);
  if (!(allowed as readonly string[]).includes(s)) throw new ProfileMappingError(path, "expected one of " + allowed.join("|") + ", got " + s);
  return s as T;
}
/** Copy only defined values so objects round-trip without undefined-valued keys. */
function clean<T extends object>(o: T): T {
  const rec = o as Record<string, unknown>;
  for (const k of Object.keys(rec)) if (rec[k] === undefined) delete rec[k];
  return o;
}
function opt<T>(o: Obj, key: string, f: (v: unknown, p: string) => T, path: string): T | undefined {
  return o[key] === undefined ? undefined : f(o[key], path + "." + key);
}

const PROTOCOLS = ["http-json", "a2a", "mcp", "gateway-ws", "acp"] as const;
const LATENCY_SOURCES = ["self_reported", "platform_observed", "independent_verifier"] as const;
const PRICING_UNITS = ["per_request", "per_1k_tokens", "per_minute", "per_mb", "per_task"] as const;
const PRICING_MODELS = ["fixed", "tiered", "dynamic_quote"] as const;
const SERVICE_STATUS = ["active", "paused", "deprecated"] as const;
const EAS_KINDS = ["capability", "fill_history", "trust_reference", "identity"] as const;
const POLICY_MODES = ["trade_only", "x402_pay_only", "unrestricted_not_allowed"] as const;
const EAS_STATUSES = [
  "verified", "not_found", "revoked", "expired", "attester_mismatch", "schema_mismatch", "recipient_mismatch",
  "record_hash_mismatch", "uid_mismatch", "invalid_uid", "chain_not_allowed", "reader_unavailable", "read_error",
] as const satisfies readonly EasVerificationStatus[];
const EAS_MISMATCHES = ["revoked", "expired", "attester", "schema", "recipient", "record_hash", "ref_uid", "uid"] as const satisfies readonly EasMismatch[];
const WALLET_ACTIONS = ["x402_pay", "hire_agent", "quote", "attest"] as const;

/* ------------------------------ JSON -> TS ------------------------------ */

function fmtFromJson(v: unknown, path: string): FormatSpec {
  const o = obj(v, path);
  return clean<FormatSpec>({
    mimeTypes: strArr(o.mime_types, path + ".mime_types"),
    jsonSchemaUri: opt(o, "json_schema_uri", str, path),
    jsonSchema: opt(o, "json_schema", obj, path),
    protocol: opt(o, "protocol", (x, p) => oneOf(x, PROTOCOLS, p), path),
    maxBytes: opt(o, "max_bytes", num, path),
  } as FormatSpec);
}

function latencyFromJson(v: unknown, path: string): LatencyProfile {
  const o = obj(v, path);
  const d = obj(o.declared, path + ".declared");
  const m = o.measured === undefined ? undefined : obj(o.measured, path + ".measured");
  return clean<LatencyProfile>({
    declared: {
      p50Ms: num(d.p50_ms, path + ".declared.p50_ms"),
      p95Ms: num(d.p95_ms, path + ".declared.p95_ms"),
      timeoutMs: num(d.timeout_ms, path + ".declared.timeout_ms"),
    },
    measured: m && {
      p50Ms: num(m.p50_ms, path + ".measured.p50_ms"),
      p95Ms: num(m.p95_ms, path + ".measured.p95_ms"),
      sampleSize: num(m.sample_size, path + ".measured.sample_size"),
      windowStart: str(m.window_start, path + ".measured.window_start"),
      windowEnd: str(m.window_end, path + ".measured.window_end"),
      source: oneOf(m.source, LATENCY_SOURCES, path + ".measured.source"),
    },
  } as LatencyProfile);
}

function x402FromJson(v: unknown, path: string): X402Terms {
  const o = obj(v, path);
  return clean<X402Terms>({
    scheme: oneOf(o.scheme, ["exact"] as const, path + ".scheme"),
    network: str(o.network, path + ".network"),
    asset: str(o.asset, path + ".asset"),
    payTo: opt(o, "pay_to", str, path),
    maxAmountRequired: opt(o, "max_amount_required", dec, path),
  } as X402Terms);
}

function pricingFromJson(v: unknown, path: string): ServicePricing {
  const o = obj(v, path);
  const q = o.quote === undefined ? undefined : obj(o.quote, path + ".quote");
  const tiers = opt(
    o,
    "tiers",
    (x, p) =>
      arr(x, p).map((t, i): PriceTier => {
        const to = obj(t, p + "[" + i + "]");
        return {
          upToUnits: to.up_to_units === null ? null : num(to.up_to_units, p + "[" + i + "].up_to_units"),
          unitPrice: dec(to.unit_price, p + "[" + i + "].unit_price"),
        };
      }),
    path,
  );
  const pricing = clean<ServicePricing>({
    currency: oneOf(o.currency, ["USDC"] as const, path + ".currency"),
    unit: oneOf(o.unit, PRICING_UNITS, path + ".unit"),
    basePrice: dec(o.base_price, path + ".base_price"),
    model: oneOf(o.model, PRICING_MODELS, path + ".model"),
    tiers,
    minPrice: opt(o, "min_price", dec, path),
    maxPrice: opt(o, "max_price", dec, path),
    quote:
      q &&
      clean({
        supported: bool(q.supported, path + ".quote.supported"),
        endpoint: opt(q, "endpoint", str, path + ".quote"),
        ttlSeconds: opt(q, "ttl_seconds", num, path + ".quote"),
        negotiable: opt(q, "negotiable", bool, path + ".quote"),
      }),
    x402: opt(o, "x402", x402FromJson, path),
  } as ServicePricing);
  if (pricing.model === "tiered" && (!pricing.tiers || pricing.tiers.length === 0)) {
    throw new ProfileMappingError(path + ".tiers", "model 'tiered' requires at least one tier");
  }
  return pricing;
}

function serviceFromJson(v: unknown, path: string): AgentService {
  const o = obj(v, path);
  return clean<AgentService>({
    serviceId: str(o.service_id, path + ".service_id"),
    title: opt(o, "title", str, path),
    description: opt(o, "description", str, path),
    capabilityTypes: strArr(o.capability_types, path + ".capability_types"),
    inputFormat: fmtFromJson(o.input_format, path + ".input_format"),
    outputFormat: fmtFromJson(o.output_format, path + ".output_format"),
    latency: latencyFromJson(o.latency, path + ".latency"),
    pricing: pricingFromJson(o.pricing, path + ".pricing"),
    status: opt(o, "status", (x, p) => oneOf(x, SERVICE_STATUS, p), path),
  } as AgentService);
}

function metricsFromJson(v: unknown, path: string): QualityMetrics {
  const o = obj(v, path);
  return clean<QualityMetrics>({
    jobCount: num(o.job_count, path + ".job_count"),
    completionRate: num(o.completion_rate, path + ".completion_rate"),
    disputeRate: num(o.dispute_rate, path + ".dispute_rate"),
    avgRating: o.avg_rating === undefined ? undefined : o.avg_rating === null ? null : num(o.avg_rating, path + ".avg_rating"),
    evaluationScores: opt(
      o,
      "evaluation_scores",
      (x, p) =>
        arr(x, p).map((e, i) => {
          const eo = obj(e, p + "[" + i + "]");
          const pp = p + "[" + i + "]";
          return clean({
            dimension: str(eo.dimension, pp + ".dimension"),
            score: num(eo.score, pp + ".score"),
            scaleMin: num(eo.scale_min, pp + ".scale_min"),
            scaleMax: num(eo.scale_max, pp + ".scale_max"),
            evaluator: str(eo.evaluator, pp + ".evaluator"),
            methodology: str(eo.methodology, pp + ".methodology"),
            uncertainty: opt(eo, "uncertainty", num, pp),
          });
        }),
      path,
    ),
  } as QualityMetrics);
}

function qualityFromJson(v: unknown, path: string): HistoricalQuality {
  const o = obj(v, path);
  return clean<HistoricalQuality>({
    selfReported: metricsFromJson(o.self_reported, path + ".self_reported"),
    verified: o.verified === null || o.verified === undefined ? null : metricsFromJson(o.verified, path + ".verified"),
    verifiedBasis: opt(o, "verified_basis", strArr, path),
    asOf: opt(o, "as_of", str, path),
  } as HistoricalQuality);
}

function easFromJson(v: unknown, path: string): EasAttestationRef {
  const o = obj(v, path);
  const chainId = num(o.chain_id, path + ".chain_id");
  if (chainId !== 84532 && chainId !== 31337) {
    throw new ProfileMappingError(path + ".chain_id", "only Base Sepolia (84532) or local fork (31337) allowed, got " + chainId);
  }
  return clean<EasAttestationRef>({
    kind: oneOf(o.kind, EAS_KINDS, path + ".kind"),
    chainId,
    schemaUid: str(o.schema_uid, path + ".schema_uid"),
    attestationUid: str(o.attestation_uid, path + ".attestation_uid"),
    refUid: opt(o, "ref_uid", str, path),
    attester: str(o.attester, path + ".attester"),
    attestedAt: str(o.attested_at, path + ".attested_at"),
    revoked: bool(o.revoked, path + ".revoked"),
    revokedAt: o.revoked_at === undefined ? undefined : o.revoked_at === null ? null : str(o.revoked_at, path + ".revoked_at"),
    recordHash: opt(o, "record_hash", str, path),
    independent: opt(o, "independent", bool, path),
    alpRecordId: opt(o, "alp_record_id", str, path),
    expiresAt: o.expires_at === undefined ? undefined : o.expires_at === null ? null : str(o.expires_at, path + ".expires_at"),
    verification: opt(
      o,
      "verification",
      (x, p): EasVerificationSummary => {
        const vo = obj(x, p);
        return {
          status: oneOf(vo.status, EAS_STATUSES, p + ".status"),
          checkedAt: str(vo.checked_at, p + ".checked_at"),
          mismatches: arr(vo.mismatches, p + ".mismatches").map((m, i) => oneOf(m, EAS_MISMATCHES, p + ".mismatches[" + i + "]")),
        };
      },
      path,
    ),
  } as EasAttestationRef);
}

function policyFromJson(v: unknown, path: string): RestrictedPolicyMetadata {
  const o = obj(v, path);
  return clean<RestrictedPolicyMetadata>({
    mode: oneOf(o.mode, POLICY_MODES, path + ".mode"),
    allowedActions: arr(o.allowed_actions, path + ".allowed_actions").map((a, i) =>
      oneOf(a, WALLET_ACTIONS, path + ".allowed_actions[" + i + "]"),
    ),
    deniedActions: strArr(o.denied_actions, path + ".denied_actions"),
    perTxLimitUsdc: dec(o.per_tx_limit_usdc, path + ".per_tx_limit_usdc"),
    dailyLimitUsdc: dec(o.daily_limit_usdc, path + ".daily_limit_usdc"),
    payeeAllowlist: opt(o, "payee_allowlist", strArr, path),
    validUntil: opt(o, "valid_until", str, path),
    approvedByOwnerAddress: opt(o, "approved_by_owner_address", str, path),
  } as RestrictedPolicyMetadata);
}

function walletFromJson(v: unknown, path: string): WalletPublicInfo {
  const o = obj(v, path);
  return clean<WalletPublicInfo>({
    solanaPaymentAddress: str(o.solana_payment_address, path + ".solana_payment_address"),
    baseAttestationAddress: opt(o, "base_attestation_address", str, path),
    restrictedPolicy: policyFromJson(o.restricted_policy, path + ".restricted_policy"),
  } as WalletPublicInfo);
}

/** Map a parsed JSON profile (snake_case) to the typed camelCase profile. Throws ProfileMappingError. */
export function profileFromJson(json: unknown): AgentCapabilityProfile {
  const path = "$";
  const o = obj(json, path);
  if (o.schema_version !== "0.1.0") throw new ProfileMappingError(path + ".schema_version", 'expected "0.1.0"');
  const services = arr(o.services, path + ".services").map((s, i) => serviceFromJson(s, path + ".services[" + i + "]"));
  if (services.length === 0) throw new ProfileMappingError(path + ".services", "at least one service required");
  return clean<AgentCapabilityProfile>({
    schemaVersion: "0.1.0",
    agentId: str(o.agent_id, path + ".agent_id"),
    displayName: opt(o, "display_name", str, path),
    externalRefs: opt(
      o,
      "external_refs",
      (x, p) => {
        const r = obj(x, p);
        return Object.fromEntries(Object.entries(r).map(([k, val]) => [k, str(val, p + "." + k)]));
      },
      path,
    ),
    capabilityTypes: strArr(o.capability_types, path + ".capability_types"),
    services,
    historicalQuality: qualityFromJson(o.historical_quality, path + ".historical_quality"),
    easAttestations: arr(o.eas_attestations, path + ".eas_attestations").map((a, i) =>
      easFromJson(a, path + ".eas_attestations[" + i + "]"),
    ),
    wallet: walletFromJson(o.wallet, path + ".wallet"),
    updatedAt: opt(o, "updated_at", str, path),
  } as AgentCapabilityProfile);
}

/* ------------------------------ TS -> JSON ------------------------------ */

function fmtToJson(f: FormatSpec): Obj {
  return clean({
    mime_types: f.mimeTypes,
    json_schema_uri: f.jsonSchemaUri,
    json_schema: f.jsonSchema,
    protocol: f.protocol,
    max_bytes: f.maxBytes,
  });
}

function metricsToJson(m: QualityMetrics): Obj {
  return clean({
    job_count: m.jobCount,
    completion_rate: m.completionRate,
    dispute_rate: m.disputeRate,
    avg_rating: m.avgRating,
    evaluation_scores: m.evaluationScores?.map((e) =>
      clean({
        dimension: e.dimension,
        score: e.score,
        scale_min: e.scaleMin,
        scale_max: e.scaleMax,
        evaluator: e.evaluator,
        methodology: e.methodology,
        uncertainty: e.uncertainty,
      }),
    ),
  });
}

/** Inverse of profileFromJson (used for the round-trip alignment test). */
export function profileToJson(p: AgentCapabilityProfile): Obj {
  return clean({
    schema_version: p.schemaVersion,
    agent_id: p.agentId,
    display_name: p.displayName,
    external_refs: p.externalRefs,
    capability_types: p.capabilityTypes,
    services: p.services.map((s) =>
      clean({
        service_id: s.serviceId,
        title: s.title,
        description: s.description,
        capability_types: s.capabilityTypes,
        input_format: fmtToJson(s.inputFormat),
        output_format: fmtToJson(s.outputFormat),
        latency: clean({
          declared: { p50_ms: s.latency.declared.p50Ms, p95_ms: s.latency.declared.p95Ms, timeout_ms: s.latency.declared.timeoutMs },
          measured: s.latency.measured && {
            p50_ms: s.latency.measured.p50Ms,
            p95_ms: s.latency.measured.p95Ms,
            sample_size: s.latency.measured.sampleSize,
            window_start: s.latency.measured.windowStart,
            window_end: s.latency.measured.windowEnd,
            source: s.latency.measured.source,
          },
        }),
        pricing: clean({
          currency: s.pricing.currency,
          unit: s.pricing.unit,
          base_price: s.pricing.basePrice,
          model: s.pricing.model,
          tiers: s.pricing.tiers?.map((t) => ({ up_to_units: t.upToUnits, unit_price: t.unitPrice })),
          min_price: s.pricing.minPrice,
          max_price: s.pricing.maxPrice,
          quote:
            s.pricing.quote &&
            clean({
              supported: s.pricing.quote.supported,
              endpoint: s.pricing.quote.endpoint,
              ttl_seconds: s.pricing.quote.ttlSeconds,
              negotiable: s.pricing.quote.negotiable,
            }),
          x402:
            s.pricing.x402 &&
            clean({
              scheme: s.pricing.x402.scheme,
              network: s.pricing.x402.network,
              asset: s.pricing.x402.asset,
              pay_to: s.pricing.x402.payTo,
              max_amount_required: s.pricing.x402.maxAmountRequired,
            }),
        }),
        status: s.status,
      }),
    ),
    historical_quality: clean({
      self_reported: metricsToJson(p.historicalQuality.selfReported),
      verified: p.historicalQuality.verified === null ? null : metricsToJson(p.historicalQuality.verified),
      verified_basis: p.historicalQuality.verifiedBasis,
      as_of: p.historicalQuality.asOf,
    }),
    eas_attestations: p.easAttestations.map((a) =>
      clean({
        kind: a.kind,
        chain_id: a.chainId,
        schema_uid: a.schemaUid,
        attestation_uid: a.attestationUid,
        ref_uid: a.refUid,
        attester: a.attester,
        attested_at: a.attestedAt,
        revoked: a.revoked,
        revoked_at: a.revokedAt,
        record_hash: a.recordHash,
        independent: a.independent,
        alp_record_id: a.alpRecordId,
        expires_at: a.expiresAt,
        verification:
          a.verification &&
          { status: a.verification.status, checked_at: a.verification.checkedAt, mismatches: a.verification.mismatches },
      }),
    ),
    wallet: clean({
      solana_payment_address: p.wallet.solanaPaymentAddress,
      base_attestation_address: p.wallet.baseAttestationAddress,
      restricted_policy: clean({
        mode: p.wallet.restrictedPolicy.mode,
        allowed_actions: p.wallet.restrictedPolicy.allowedActions,
        denied_actions: p.wallet.restrictedPolicy.deniedActions,
        per_tx_limit_usdc: p.wallet.restrictedPolicy.perTxLimitUsdc,
        daily_limit_usdc: p.wallet.restrictedPolicy.dailyLimitUsdc,
        payee_allowlist: p.wallet.restrictedPolicy.payeeAllowlist,
        valid_until: p.wallet.restrictedPolicy.validUntil,
        approved_by_owner_address: p.wallet.restrictedPolicy.approvedByOwnerAddress,
      }),
    }),
    updated_at: p.updatedAt,
  });
}
