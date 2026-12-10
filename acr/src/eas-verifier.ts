/**
 * EasTrustVerifier — read-only implementation of IEasTrustVerifier.
 *
 * Hard rules enforced here:
 *  - Only Base Sepolia (84532) and a local fork (31337) are allowed. Base mainnet (8453) is rejected
 *    explicitly, and so is every unknown chain id; a reader for a disallowed chain cannot even be registered.
 *  - Read-only: the reader interface has a single method, getAttestation(uid). There is no write, no signer,
 *    no key handling, no file access in this module.
 *  - Unit tests use mock readers; nothing here opens a network connection by itself. A real reader is
 *    provided by AlpEasReader, which wraps ALP's BaseEasAdapter (/workspace/ledger/alp/src/eas-adapter.ts)
 *    through a structural type, so ACR does not import ALP code, ethers or pg.
 *
 * What the result means: an attestation only proves that an attester signed some data at some time. It does not
 * prove the content is true. Every result carries that disclaimer (same wording principle as ALP).
 *
 * Known limit of the ALP read path: BaseEasAdapter.readAttestation() returns time, revocationTime, attester,
 * recipient, schema, refUID and (when the schema is an ALP one) decoded data, but NOT expirationTime. ALP itself
 * always attests with expirationTime 0, so for ALP-issued attestations expiry is moot, but for others the
 * verifier reports "expiry not checked" in notes instead of guessing.
 */
import type {
  AgentCapabilityProfile,
  Bytes32,
  EasAttestationRef,
  EasMismatch,
  EasOnChainSnapshot,
  EasRequirement,
  EasVerificationResult,
  EasVerificationStatus,
  EasVerificationSummary,
  IEasTrustVerifier,
  IsoDateTime,
} from "../interfaces/matching.js";
import { evaluateEasRequirement } from "./functional-matcher.js";

export const EAS_DISCLAIMER =
  "An attestation only proves that the attester signed this data at the stated time. It does not prove the content is true.";

export const BASE_MAINNET_CHAIN_ID = 8453;
export const BASE_SEPOLIA_CHAIN_ID = 84532;
export const LOCAL_FORK_CHAIN_ID = 31337;
/** The only chain ids this module will ever talk about. */
export const ALLOWED_EAS_CHAIN_IDS: ReadonlySet<number> = new Set([BASE_SEPOLIA_CHAIN_ID, LOCAL_FORK_CHAIN_ID]);

export class EasChainNotAllowedError extends Error {
  constructor(public readonly chainId: number) {
    super(chainNotAllowedMessage(chainId));
    this.name = "EasChainNotAllowedError";
  }
}

export function isAllowedEasChain(chainId: number): boolean {
  return ALLOWED_EAS_CHAIN_IDS.has(chainId);
}

export function chainNotAllowedMessage(chainId: number): string {
  return chainId === BASE_MAINNET_CHAIN_ID
    ? "Base mainnet (8453) is not allowed; only Base Sepolia (84532) or a local fork (31337)"
    : "chainId " + chainId + " is not allowed; only Base Sepolia (84532) or a local fork (31337)";
}

export function assertAllowedEasChain(chainId: number): void {
  if (!isAllowedEasChain(chainId)) throw new EasChainNotAllowedError(chainId);
}

/* --------------------------- reader abstraction --------------------------- */

/** Raw attestation data as stored by the EAS contract (times in unix seconds; 0 = not set). */
export interface OnChainAttestationData {
  uid: Bytes32;
  schemaUid: Bytes32;
  attester: string;
  recipient: string;
  refUid?: Bytes32;
  issuedAtSec: number;
  /** 0 = never expires; undefined = the reader cannot tell. */
  expiresAtSec?: number;
  /** 0 = not revoked. */
  revokedAtSec: number;
  /** Decoded schema data when the reader can decode it (ALP schemas), else undefined/null. */
  decoded?: Record<string, unknown> | null;
}

/** Read-only access to one chain's EAS contract. */
export interface EasAttestationReader {
  readonly chainId: number;
  /** Returns null when no attestation with this UID exists. */
  getAttestation(uid: Bytes32): Promise<OnChainAttestationData | null>;
}

/**
 * The part of ALP's BaseEasAdapter that AlpEasReader uses (structural type; ALP is not imported).
 * readAttestation and assertChain never touch ALP's database pool or keystore.
 */
export interface AlpEasAdapterLike {
  readonly net: { readonly chainId: number };
  assertChain(): Promise<void>;
  readAttestation(
    uid: string,
    recordType?: never,
  ): Promise<{
    uid: string;
    schema: string;
    refUID: string;
    attester: string;
    recipient: string;
    time: number;
    revocationTime: number;
    revocable: boolean;
    decoded: Record<string, unknown> | null;
  } | null>;
}

const ZERO32 = "0x" + "00".repeat(32);

/** Wraps ALP's read-only EAS call. The chain is checked twice: here (allowlist) and by ALP's assertChain(). */
export class AlpEasReader implements EasAttestationReader {
  readonly chainId: number;

  constructor(private readonly adapter: AlpEasAdapterLike) {
    this.chainId = adapter.net.chainId;
    assertAllowedEasChain(this.chainId);
  }

  async getAttestation(uid: Bytes32): Promise<OnChainAttestationData | null> {
    await this.adapter.assertChain();
    const a = await this.adapter.readAttestation(uid);
    if (!a) return null;
    return {
      uid: a.uid,
      schemaUid: a.schema,
      attester: a.attester,
      recipient: a.recipient,
      ...(a.refUID && a.refUID !== ZERO32 ? { refUid: a.refUID } : {}),
      issuedAtSec: a.time,
      revokedAtSec: a.revocationTime,
      decoded: a.decoded,
      // expirationTime is not exposed by ALP's readAttestation => expiresAtSec stays undefined (unknown)
    };
  }
}

/* -------------------------------- verifier -------------------------------- */

export interface EasVerifierOptions {
  readers: readonly EasAttestationReader[];
  /** Injected clock (deterministic tests). */
  now?: () => Date;
}

export interface VerifyOptions {
  /** If given, the on-chain recipient must equal it. ALP attestations use the zero address as recipient. */
  expectedRecipient?: string;
}

const UID_RE = /^0x[0-9a-fA-F]{64}$/;
const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
const iso = (sec: number): IsoDateTime => new Date(sec * 1000).toISOString();

export class EasTrustVerifier implements IEasTrustVerifier {
  private readonly readers = new Map<number, EasAttestationReader>();
  private readonly now: () => Date;

  constructor(options: EasVerifierOptions) {
    this.now = options.now ?? (() => new Date());
    for (const r of options.readers) {
      assertAllowedEasChain(r.chainId); // throws for 8453 and every unknown chain
      if (this.readers.has(r.chainId)) throw new RangeError("duplicate reader for chainId " + r.chainId);
      this.readers.set(r.chainId, r);
    }
  }

  async verify(ref: EasAttestationRef, expectedRecordHash?: Bytes32, options: VerifyOptions = {}): Promise<EasVerificationResult> {
    const checkedAt = this.now().toISOString();
    const base = { attestationUid: ref.attestationUid, checkedAt, disclaimer: EAS_DISCLAIMER, chainId: ref.chainId };
    const fail = (status: EasVerificationStatus, error: string, exists = false): EasVerificationResult => ({
      ...base,
      exists,
      revoked: false,
      attesterMatches: false,
      schemaMatches: false,
      status,
      mismatches: [],
      error,
    });

    if (!isAllowedEasChain(ref.chainId)) return fail("chain_not_allowed", chainNotAllowedMessage(ref.chainId));
    if (!UID_RE.test(ref.attestationUid)) return fail("invalid_uid", "attestation_uid is not a 32-byte hex string");
    const reader = this.readers.get(ref.chainId);
    if (!reader) return fail("reader_unavailable", "no reader configured for chainId " + ref.chainId);

    let data: OnChainAttestationData | null;
    try {
      data = await reader.getAttestation(ref.attestationUid);
    } catch (e) {
      return fail("read_error", String((e as Error)?.message ?? e).slice(0, 200));
    }
    if (data === null) return fail("not_found", "no attestation with this UID on chainId " + ref.chainId);

    const nowSec = Math.floor(this.now().getTime() / 1000);
    const notes: string[] = [];
    const mismatches: EasMismatch[] = [];

    const uidOk = same(data.uid, ref.attestationUid);
    const schemaOk = same(data.schemaUid, ref.schemaUid);
    const attesterOk = same(data.attester, ref.attester);
    if (!uidOk) mismatches.push("uid");
    if (!schemaOk) mismatches.push("schema");
    if (!attesterOk) mismatches.push("attester");
    if (ref.refUid !== undefined && !same(ref.refUid, data.refUid ?? ZERO32)) mismatches.push("ref_uid");

    let recipientMatches: boolean | undefined;
    if (options.expectedRecipient !== undefined) {
      recipientMatches = same(data.recipient, options.expectedRecipient);
      if (!recipientMatches) mismatches.push("recipient");
    }

    let recordHashMatches: boolean | undefined;
    if (expectedRecordHash !== undefined) {
      const onChainHash = data.decoded?.["recordHash"];
      if (typeof onChainHash === "string") {
        recordHashMatches = same(onChainHash, expectedRecordHash);
        if (!recordHashMatches) mismatches.push("record_hash");
      } else {
        notes.push("record hash not checked: reader returned no decoded data for this schema");
      }
    }

    const revoked = data.revokedAtSec > 0;
    if (revoked) mismatches.push("revoked");

    let expiresAt: IsoDateTime | null | undefined;
    if (data.expiresAtSec === undefined) {
      notes.push("expiry not checked: reader does not expose expirationTime");
    } else if (data.expiresAtSec === 0) {
      expiresAt = null;
    } else {
      expiresAt = iso(data.expiresAtSec);
      if (data.expiresAtSec <= nowSec) mismatches.push("expired");
    }

    const onChain: EasOnChainSnapshot = {
      uid: data.uid,
      schemaUid: data.schemaUid,
      attester: data.attester,
      recipient: data.recipient,
      ...(data.refUid !== undefined ? { refUid: data.refUid } : {}),
      issuedAt: iso(data.issuedAtSec),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      revoked,
      revokedAt: revoked ? iso(data.revokedAtSec) : null,
    };

    const result: EasVerificationResult = {
      ...base,
      exists: true,
      revoked,
      attesterMatches: attesterOk,
      schemaMatches: schemaOk,
      status: statusFrom(mismatches),
      mismatches,
      onChain,
      notes,
    };
    if (recordHashMatches !== undefined) result.recordHashMatches = recordHashMatches;
    if (recipientMatches !== undefined) result.recipientMatches = recipientMatches;
    return result;
  }

  /**
   * Verifies every in-scope attestation of the profile (required kinds on the required chain) and then applies the
   * requirement to the attestations that passed. Attestations that fail verification never qualify.
   */
  async qualify(
    profile: AgentCapabilityProfile,
    requirement: EasRequirement,
  ): Promise<{ satisfied: boolean; qualifying: EasAttestationRef[]; results: EasVerificationResult[] }> {
    if (!isAllowedEasChain(requirement.chainId)) {
      return { satisfied: false, qualifying: [], results: [] };
    }
    const inScope = profile.easAttestations.filter((a) => requirement.kinds.includes(a.kind) && a.chainId === requirement.chainId);
    const results: EasVerificationResult[] = [];
    const passed: EasAttestationRef[] = [];
    for (const a of inScope) {
      const r = await this.verify(a, a.recordHash);
      results.push(r);
      if (r.status === "verified" && r.onChain) passed.push(applyOnChain(a, r));
    }
    const ev = evaluateEasRequirement(passed, requirement, this.now());
    return { satisfied: ev.satisfied, qualifying: ev.qualifying, results };
  }
}

function statusFrom(m: readonly EasMismatch[]): EasVerificationStatus {
  if (m.includes("uid") || m.includes("ref_uid")) return "uid_mismatch";
  if (m.includes("attester")) return "attester_mismatch";
  if (m.includes("schema")) return "schema_mismatch";
  if (m.includes("recipient")) return "recipient_mismatch";
  if (m.includes("record_hash")) return "record_hash_mismatch";
  if (m.includes("revoked")) return "revoked";
  if (m.includes("expired")) return "expired";
  return "verified";
}

const IDENTITY_MISMATCHES: readonly EasMismatch[] = ["uid", "ref_uid", "attester", "schema"];

/** Copy of the claim with on-chain facts applied (only when the identity of the attestation matches the claim). */
function applyOnChain(a: EasAttestationRef, r: EasVerificationResult): EasAttestationRef {
  const out: EasAttestationRef = { ...a };
  const oc = r.onChain;
  if (oc && !(r.mismatches ?? []).some((m) => IDENTITY_MISMATCHES.includes(m))) {
    out.revoked = oc.revoked;
    out.revokedAt = oc.revokedAt;
    out.attestedAt = oc.issuedAt;
    if (oc.expiresAt !== undefined) out.expiresAt = oc.expiresAt;
  }
  out.verification = summarize(r);
  return out;
}

export function summarize(r: EasVerificationResult): EasVerificationSummary {
  return { status: r.status ?? "read_error", checkedAt: r.checkedAt, mismatches: [...(r.mismatches ?? [])] };
}

/* ----------------------- profile reconciliation helper ---------------------- */

export interface ReconcileChange {
  attestationUid: Bytes32;
  field: "revoked" | "revokedAt" | "attestedAt" | "expiresAt";
  from: unknown;
  to: unknown;
}

export interface ReconcileResult {
  /** A new profile; the input is not modified. */
  profile: AgentCapabilityProfile;
  results: EasVerificationResult[];
  /** Every field value that was changed because the chain says otherwise. */
  changes: ReconcileChange[];
}

/**
 * Enrich a profile with read-only on-chain facts, without inventing anything:
 *  - attestations are never added or removed; only the ones the profile already claims are checked;
 *  - for each, 'verification' (status, time, mismatches) is recorded;
 *  - revoked/revokedAt/attestedAt/expiresAt are overwritten with the chain's values ONLY when the on-chain
 *    attestation matches the claimed uid, schema, attester and ref_uid. If identity does not match, only
 *    'verification' is written and the claimed fields stay as they were (and the matcher will treat it as unverified);
 *  - not found / read errors / disallowed chains leave all claimed fields untouched and only record the status.
 * Attestations on disallowed chains are not sent to any reader.
 */
export async function reconcileProfileEas(
  profile: AgentCapabilityProfile,
  verifier: EasTrustVerifier,
  options: VerifyOptions = {},
): Promise<ReconcileResult> {
  const next = structuredClone(profile);
  const results: EasVerificationResult[] = [];
  const changes: ReconcileChange[] = [];
  for (let i = 0; i < next.easAttestations.length; i++) {
    const claimed = next.easAttestations[i] as EasAttestationRef;
    const r = await verifier.verify(claimed, claimed.recordHash, options);
    results.push(r);
    const updated = applyOnChain(claimed, r);
    const fields = ["revoked", "revokedAt", "attestedAt", "expiresAt"] as const;
    for (const f of fields) {
      if (updated[f] !== claimed[f] && !(updated[f] === undefined && claimed[f] === undefined)) {
        changes.push({ attestationUid: claimed.attestationUid, field: f, from: claimed[f], to: updated[f] });
      }
    }
    next.easAttestations[i] = updated;
  }
  return { profile: next, results, changes };
}
