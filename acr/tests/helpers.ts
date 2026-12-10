/** Shared fixtures for tests. All data here is synthetic test data, not real agents. */
import { readFileSync } from "node:fs";
import type {
  AgentCapabilityProfile,
  AgentService,
  EasAttestationRef,
  QualityMetrics,
  RestrictedPolicyMetadata,
  ServicePricing,
  TaskRequirements,
} from "../interfaces/matching.js";
import { profileFromJson } from "../src/profile-mapper.js";

export const NOW = new Date("2026-12-10T12:00:00Z");
export const fixedNow = (): Date => NOW;

export function loadExampleJson(): Record<string, unknown> {
  const url = new URL("../../schemas/agent-capability-profile.example.json", import.meta.url);
  return JSON.parse(readFileSync(url, "utf8")) as Record<string, unknown>;
}

export function loadExampleProfile(): AgentCapabilityProfile {
  return profileFromJson(loadExampleJson());
}

export const SCHEMA_CAP = ("0x" + "11".repeat(32));
const addr = (n: number): string => "0x" + n.toString(16).padStart(2, "0").repeat(20);
export const SOL = "11111111111111111111111111111111";

export function attestation(over: Partial<EasAttestationRef> = {}): EasAttestationRef {
  return {
    kind: "capability",
    chainId: 84532,
    schemaUid: SCHEMA_CAP,
    attestationUid: "0x" + "22".repeat(32),
    attester: addr(0xab),
    attestedAt: "2026-12-09T00:00:00Z",
    revoked: false,
    revokedAt: null,
    independent: true,
    ...over,
  };
}

export function metrics(jobCount: number, completionRate: number, disputeRate: number): QualityMetrics {
  return { jobCount, completionRate, disputeRate, avgRating: null, evaluationScores: [] };
}

export interface ServiceOpts {
  serviceId?: string;
  capabilities?: string[];
  price?: string;
  pricing?: Partial<ServicePricing>;
  p50?: number;
  p95?: number;
  timeout?: number;
  measured?: { p50: number; p95: number; samples: number };
  inMime?: string[];
  outMime?: string[];
  protocol?: "http-json" | "a2a" | "mcp";
  status?: "active" | "paused" | "deprecated";
}

export function makeService(o: ServiceOpts = {}): AgentService {
  const price = o.price ?? "0.50";
  const svc: AgentService = {
    serviceId: o.serviceId ?? "audit",
    capabilityTypes: o.capabilities ?? ["code.audit.solana"],
    inputFormat: { mimeTypes: o.inMime ?? ["application/json"], protocol: o.protocol ?? "http-json" },
    outputFormat: { mimeTypes: o.outMime ?? ["application/json", "text/markdown"], protocol: o.protocol ?? "http-json" },
    latency: {
      declared: { p50Ms: o.p50 ?? 10_000, p95Ms: o.p95 ?? 30_000, timeoutMs: o.timeout ?? 60_000 },
    },
    pricing: { currency: "USDC", unit: "per_task", basePrice: price, model: "fixed", ...o.pricing },
  };
  if (o.measured) {
    svc.latency.measured = {
      p50Ms: o.measured.p50,
      p95Ms: o.measured.p95,
      sampleSize: o.measured.samples,
      windowStart: "2026-12-01T00:00:00Z",
      windowEnd: "2026-12-10T00:00:00Z",
      source: "platform_observed",
    };
  }
  if (o.status) svc.status = o.status;
  return svc;
}

export interface ProfileOpts {
  agentId: string;
  services?: AgentService[];
  verified?: QualityMetrics | null;
  selfReported?: QualityMetrics;
  attestations?: EasAttestationRef[];
}

export function makePolicy(over: Partial<RestrictedPolicyMetadata> = {}): RestrictedPolicyMetadata {
  return {
    mode: "x402_pay_only",
    allowedActions: ["x402_pay", "hire_agent", "quote", "attest"],
    deniedActions: ["withdraw", "transfer", "export_key", "approve_delegate"],
    perTxLimitUsdc: "5.00",
    dailyLimitUsdc: "25.00",
    payeeAllowlist: [SOL],
    validUntil: "2027-01-10T00:00:00Z",
    ...over,
  };
}

export function makeProfile(o: ProfileOpts): AgentCapabilityProfile {
  const services = o.services ?? [makeService()];
  return {
    schemaVersion: "0.1.0",
    agentId: o.agentId,
    capabilityTypes: [...new Set(services.flatMap((s) => s.capabilityTypes))],
    services,
    historicalQuality: {
      selfReported: o.selfReported ?? metrics(0, 0, 0),
      verified: o.verified === undefined ? null : o.verified,
    },
    easAttestations: o.attestations ?? [attestation()],
    wallet: { solanaPaymentAddress: SOL, restrictedPolicy: makePolicy() },
  };
}

export function reqs(over: Partial<TaskRequirements> = {}): TaskRequirements {
  return { requiredCapabilities: ["code.audit.solana"], budgetCapUsdc: "1.00", ...over };
}
