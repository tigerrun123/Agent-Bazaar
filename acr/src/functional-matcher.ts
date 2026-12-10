/**
 * Layer 1 — FunctionalMatcher (implements IFunctionalMatcher).
 *
 * Hard filters only; nothing here ranks. Every eliminated (agent, service) pair gets a
 * RejectedCandidate with machine-readable reasons plus a deterministic detail string.
 *
 * Local-only: attestations are judged from the fields in the profile (revoked flag, kind, chain,
 * schema, independence, age). Nothing is read from a chain; on-chain confirmation is the job of
 * IEasTrustVerifier (not implemented yet). So "qualifying" here means "claimed in the profile and
 * consistent with the requirement", not "verified on-chain".
 *
 * Documented v0.1 behaviour:
 *  - requirements.allowSplit=true is NOT supported and throws (no silent approximation).
 *  - requirements.inputFormat.jsonSchema is not evaluated (schema compatibility is future work);
 *    MIME type overlap and (optionally) protocol are checked.
 *  - Price is compared per pricing unit as a lower bound (see bestCasePrice).
 *  - Measured latency is applied only when sampleSize > 0, in addition to declared latency.
 */
import type {
  AgentCapabilityProfile,
  AgentService,
  EasAttestationRef,
  EasRequirement,
  EligibleCandidate,
  FunctionalMatchResult,
  IFunctionalMatcher,
  RejectedCandidate,
  RejectionReason,
  ServicePricing,
  TaskRequirements,
  DecimalString,
} from "../interfaces/matching.js";
import { cmpDecimal, maxDecimal, minDecimal, toScaled } from "./decimal.js";

export interface FunctionalMatcherOptions {
  /** Injected clock for attestation age checks (deterministic tests). */
  now?: () => Date;
}

/** Lowest per-unit price this service could charge: fixed=base; tiered=min(base, tiers); dynamic=minPrice??base; never below minPrice. */
export function bestCasePrice(p: ServicePricing): DecimalString {
  let best: DecimalString;
  switch (p.model) {
    case "fixed":
      best = p.basePrice;
      break;
    case "tiered":
      best = minDecimal([p.basePrice, ...(p.tiers ?? []).map((t) => t.unitPrice)]);
      break;
    case "dynamic_quote":
      best = p.minPrice ?? p.basePrice;
      break;
  }
  return p.minPrice !== undefined ? maxDecimal(best, p.minPrice) : best;
}

function normMime(m: string): string {
  return (m.split(";")[0] ?? "").trim().toLowerCase();
}

/** Exact match, or a wildcard subtype or type on either side (for example text/<any>). Parameters like charset are ignored. */
export function mimeCompatible(a: string, b: string): boolean {
  const x = normMime(a);
  const y = normMime(b);
  if (x === y) return true;
  const [xt = "", xs = ""] = x.split("/");
  const [yt = "", ys = ""] = y.split("/");
  const typeOk = xt === yt || xt === "*" || yt === "*";
  const subOk = xs === ys || xs === "*" || ys === "*";
  return typeOk && subOk;
}

function mimeOverlap(req: readonly string[], offered: readonly string[]): boolean {
  return req.some((r) => offered.some((o) => mimeCompatible(r, o)));
}

interface EasEvaluation {
  satisfied: boolean;
  qualifying: EasAttestationRef[];
  reasons: RejectionReason[];
  details: string[];
}

export function evaluateEasRequirement(
  attestations: readonly EasAttestationRef[],
  req: EasRequirement,
  now: Date,
): EasEvaluation {
  const minCount = req.minCountPerKind ?? 1;
  const qualifying: EasAttestationRef[] = [];
  const reasons = new Set<RejectionReason>();
  const details: string[] = [];

  for (const kind of req.kinds) {
    const onChain = attestations.filter((a) => a.kind === kind && a.chainId === req.chainId);
    let revoked = 0;
    let schemaExcluded = 0;
    let notIndependent = 0;
    let stale = 0;
    let expired = 0;
    let unverified = 0;
    let badTimestamp = 0;
    const ok: EasAttestationRef[] = [];
    for (const a of onChain) {
      if (a.revoked || (a.revokedAt !== undefined && a.revokedAt !== null)) {
        revoked++;
        continue;
      }
      // a failed on-chain verification (written by EasTrustVerifier) disqualifies the claim
      if (a.verification !== undefined && a.verification.status !== "verified") {
        unverified++;
        continue;
      }
      if (a.expiresAt !== undefined && a.expiresAt !== null) {
        const exp = Date.parse(a.expiresAt);
        if (Number.isNaN(exp)) {
          badTimestamp++;
          continue;
        }
        if (exp <= now.getTime()) {
          expired++;
          continue;
        }
      }
      if (req.allowedSchemaUids && req.allowedSchemaUids.length > 0 && !req.allowedSchemaUids.includes(a.schemaUid)) {
        schemaExcluded++;
        continue;
      }
      if (req.requireIndependent && a.independent !== true) {
        notIndependent++;
        continue;
      }
      const t = Date.parse(a.attestedAt);
      if (Number.isNaN(t)) {
        badTimestamp++;
        continue;
      }
      if (req.maxAgeSeconds !== undefined && (now.getTime() - t) / 1000 > req.maxAgeSeconds) {
        stale++;
        continue;
      }
      ok.push(a);
    }
    qualifying.push(...ok);
    if (ok.length < minCount) {
      details.push(
        kind +
          ": need " + minCount + ", qualifying " + ok.length +
          " (on_chain=" + onChain.length + ", revoked=" + revoked + ", schema_excluded=" + schemaExcluded +
          ", not_independent=" + notIndependent + ", stale=" + stale + ", expired=" + expired + ", unverified=" + unverified + ", bad_timestamp=" + badTimestamp + ")",
      );
      if (revoked > 0 || schemaExcluded > 0 || notIndependent > 0 || unverified > 0 || badTimestamp > 0) reasons.add("attestation_revoked_or_unverified");
      if (onChain.length === 0 || stale > 0 || expired > 0) reasons.add("eas_requirement_unmet");
      if (reasons.size === 0) reasons.add("eas_requirement_unmet");
    }
  }
  return { satisfied: details.length === 0, qualifying, reasons: [...reasons], details };
}

export class FunctionalMatcher implements IFunctionalMatcher {
  private readonly now: () => Date;

  constructor(options: FunctionalMatcherOptions = {}) {
    this.now = options.now ?? (() => new Date());
  }

  async match(
    requirements: TaskRequirements,
    candidates: readonly AgentCapabilityProfile[],
  ): Promise<FunctionalMatchResult> {
    return this.matchSync(requirements, candidates);
  }

  /** Synchronous core (the interface is async so a future implementation may call a verifier). */
  matchSync(requirements: TaskRequirements, candidates: readonly AgentCapabilityProfile[]): FunctionalMatchResult {
    if (requirements.allowSplit === true) {
      throw new Error("allowSplit=true is not supported in FunctionalMatcher v0.1");
    }
    if (requirements.requiredCapabilities.length === 0) {
      throw new RangeError("requiredCapabilities must not be empty");
    }
    toScaled(requirements.budgetCapUsdc); // validates the budget string up front
    const now = this.now();
    const eligible: EligibleCandidate[] = [];
    const rejected: RejectedCandidate[] = [];

    for (const profile of candidates) {
      if (profile.services.length === 0) {
        rejected.push({ agentId: profile.agentId, reasons: ["capability_missing"], detail: "agent has no services" });
        continue;
      }
      for (const service of profile.services) {
        const r = this.evaluateService(requirements, profile, service, now);
        if (r.reasons.length === 0) {
          eligible.push({
            agentId: profile.agentId,
            serviceId: service.serviceId,
            profile,
            service,
            bestCasePriceUsdc: bestCasePrice(service.pricing),
            qualifyingAttestations: r.qualifying,
          });
        } else {
          rejected.push({ agentId: profile.agentId, serviceId: service.serviceId, reasons: r.reasons, detail: r.details.join("; ") });
        }
      }
    }
    return { eligible, rejected };
  }

  private evaluateService(
    req: TaskRequirements,
    profile: AgentCapabilityProfile,
    service: AgentService,
    now: Date,
  ): { reasons: RejectionReason[]; details: string[]; qualifying: EasAttestationRef[] } {
    const reasons: RejectionReason[] = [];
    const details: string[] = [];
    const add = (reason: RejectionReason, detail: string): void => {
      if (!reasons.includes(reason)) reasons.push(reason);
      details.push(detail);
    };

    // status
    if ((req.activeOnly ?? true) && (service.status ?? "active") !== "active") {
      add("service_inactive", "status=" + service.status);
    }

    // capabilities: the same service must provide every required capability
    const missing = req.requiredCapabilities.filter((c) => !service.capabilityTypes.includes(c));
    if (missing.length > 0) add("capability_missing", "missing=" + missing.join(","));

    // input format
    if (req.inputFormat) {
      if (!mimeOverlap(req.inputFormat.mimeTypes, service.inputFormat.mimeTypes)) {
        add("input_format_incompatible", "buyer_sends=" + req.inputFormat.mimeTypes.join("|") + " service_accepts=" + service.inputFormat.mimeTypes.join("|"));
      } else if (req.inputFormat.protocol !== undefined && service.inputFormat.protocol !== undefined && req.inputFormat.protocol !== service.inputFormat.protocol) {
        add("input_format_incompatible", "buyer_protocol=" + req.inputFormat.protocol + " service_protocol=" + service.inputFormat.protocol);
      }
    }

    // output format
    if (req.acceptableOutputMimeTypes && req.acceptableOutputMimeTypes.length > 0) {
      if (!mimeOverlap(req.acceptableOutputMimeTypes, service.outputFormat.mimeTypes)) {
        add("output_format_incompatible", "buyer_accepts=" + req.acceptableOutputMimeTypes.join("|") + " service_produces=" + service.outputFormat.mimeTypes.join("|"));
      }
    }

    // protocol (undeclared protocol cannot be confirmed => rejected when a protocol constraint exists)
    if (req.protocols && req.protocols.length > 0) {
      const declared = service.inputFormat.protocol ?? service.outputFormat.protocol;
      if (declared === undefined || !req.protocols.includes(declared)) {
        add("protocol_unsupported", "required=" + req.protocols.join("|") + " declared=" + (declared ?? "none"));
      }
    }

    // latency: declared always; measured too when it has samples
    const lat = service.latency;
    const m = lat.measured !== undefined && lat.measured.sampleSize > 0 ? lat.measured : undefined;
    const latencyFails: string[] = [];
    if (req.maxP50Ms !== undefined) {
      if (lat.declared.p50Ms > req.maxP50Ms) latencyFails.push("declared_p50=" + lat.declared.p50Ms + ">" + req.maxP50Ms);
      if (m && m.p50Ms > req.maxP50Ms) latencyFails.push("measured_p50=" + m.p50Ms + ">" + req.maxP50Ms);
    }
    if (req.maxP95Ms !== undefined) {
      if (lat.declared.p95Ms > req.maxP95Ms) latencyFails.push("declared_p95=" + lat.declared.p95Ms + ">" + req.maxP95Ms);
      if (m && m.p95Ms > req.maxP95Ms) latencyFails.push("measured_p95=" + m.p95Ms + ">" + req.maxP95Ms);
    }
    if (req.maxTimeoutMs !== undefined && lat.declared.timeoutMs > req.maxTimeoutMs) {
      latencyFails.push("declared_timeout=" + lat.declared.timeoutMs + ">" + req.maxTimeoutMs);
    }
    if (latencyFails.length > 0) add("latency_exceeds_bound", latencyFails.join(","));

    // budget
    const best = bestCasePrice(service.pricing);
    if (cmpDecimal(best, req.budgetCapUsdc) > 0) {
      add("over_budget", "best_case_price=" + best + " budget_cap=" + req.budgetCapUsdc);
    }

    // EAS
    let qualifying: EasAttestationRef[] = [];
    if (req.minEas) {
      const ev = evaluateEasRequirement(profile.easAttestations, req.minEas, now);
      qualifying = ev.qualifying;
      if (!ev.satisfied) {
        for (const reason of ev.reasons) if (!reasons.includes(reason)) reasons.push(reason);
        details.push("eas " + ev.details.join(" | "));
      }
    }

    return { reasons, details, qualifying };
  }
}
