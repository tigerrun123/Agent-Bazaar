import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ALLOWED_EAS_CHAIN_IDS,
  AlpEasReader,
  EasChainNotAllowedError,
  EasTrustVerifier,
  EAS_DISCLAIMER,
  reconcileProfileEas,
  type AlpEasAdapterLike,
  type EasAttestationReader,
  type OnChainAttestationData,
} from "../src/eas-verifier.js";
import { FunctionalMatcher } from "../src/functional-matcher.js";
import { profileFromJson, profileToJson } from "../src/profile-mapper.js";
import { attestation, fixedNow, loadExampleJson, makeProfile, NOW, reqs, SCHEMA_CAP } from "./helpers.js";
import type { EasAttestationRef } from "../interfaces/matching.js";

const NOW_SEC = Math.floor(NOW.getTime() / 1000);
const UID = "0x" + "22".repeat(32);
const ATTESTER = "0x" + "ab".repeat(20);
const OTHER_ADDR = "0x" + "cd".repeat(20);
const ZERO_ADDR = "0x" + "00".repeat(20);
const ISSUED_SEC = NOW_SEC - 86_400; // 2026-12-09T12:00:00Z

function onChain(over: Partial<OnChainAttestationData> = {}): OnChainAttestationData {
  return {
    uid: UID,
    schemaUid: SCHEMA_CAP,
    attester: ATTESTER,
    recipient: ZERO_ADDR,
    issuedAtSec: ISSUED_SEC,
    expiresAtSec: 0,
    revokedAtSec: 0,
    ...over,
  };
}

class MockReader implements EasAttestationReader {
  calls: string[] = [];
  constructor(readonly chainId: number, private readonly store: Record<string, OnChainAttestationData | Error | null>) {}
  async getAttestation(uid: string): Promise<OnChainAttestationData | null> {
    this.calls.push(uid);
    const v = this.store[uid.toLowerCase()];
    if (v instanceof Error) throw v;
    return v ?? null;
  }
}
const verifierWith = (reader: EasAttestationReader, extra: EasAttestationReader[] = []) =>
  new EasTrustVerifier({ readers: [reader, ...extra], now: fixedNow });
const sepolia = (store: Record<string, OnChainAttestationData | Error | null>) => new MockReader(84532, store);

describe("EasTrustVerifier: chain guard (testnet / local fork only)", () => {
  it("the allowlist is exactly Base Sepolia and the local fork", () => {
    assert.deepEqual([...ALLOWED_EAS_CHAIN_IDS].sort(), [31337, 84532]);
    assert.ok(!ALLOWED_EAS_CHAIN_IDS.has(8453));
  });

  it("refuses to register a reader for Base mainnet (8453) or any unknown chain", () => {
    for (const id of [8453, 1, 10, 0, 84531]) {
      assert.throws(() => new EasTrustVerifier({ readers: [new MockReader(id, {})] }), EasChainNotAllowedError, "chain " + id);
    }
    assert.throws(() => new EasTrustVerifier({ readers: [new MockReader(8453, {})] }), /Base mainnet \(8453\) is not allowed/);
  });

  it("rejects duplicate readers for the same chain", () => {
    assert.throws(() => new EasTrustVerifier({ readers: [sepolia({}), sepolia({})] }), RangeError);
  });

  it("verify() on a mainnet (8453) or unknown-chain reference returns chain_not_allowed and never calls a reader", async () => {
    const reader = sepolia({ [UID]: onChain() });
    const v = verifierWith(reader);
    for (const chainId of [8453, 1, 99999]) {
      const r = await v.verify({ ...attestation(), chainId: chainId as never });
      assert.equal(r.status, "chain_not_allowed");
      assert.equal(r.exists, false);
      assert.match(r.error ?? "", chainId === 8453 ? /Base mainnet \(8453\) is not allowed/ : /not allowed/);
    }
    assert.deepEqual(reader.calls, []);
  });

  it("qualify() with a disallowed requirement chain is unsatisfied and reads nothing", async () => {
    const reader = sepolia({ [UID]: onChain() });
    const out = await verifierWith(reader).qualify(makeProfile({ agentId: "a" }), { kinds: ["capability"], chainId: 8453 as never });
    assert.equal(out.satisfied, false);
    assert.deepEqual(out.results, []);
    assert.deepEqual(reader.calls, []);
  });

  it("reports reader_unavailable when a chain has no reader, and works on the local fork (31337)", async () => {
    const v = verifierWith(sepolia({}));
    assert.equal((await v.verify({ ...attestation(), chainId: 31337 })).status, "reader_unavailable");
    const fork = new MockReader(31337, { [UID]: onChain() });
    const r = await verifierWith(sepolia({}), [fork]).verify({ ...attestation(), chainId: 31337 });
    assert.equal(r.status, "verified");
    assert.equal(r.chainId, 31337);
  });
});

describe("EasTrustVerifier.verify: results", () => {
  it("valid Base Sepolia attestation: verified, with on-chain facts mapped", async () => {
    const r = await verifierWith(sepolia({ [UID]: onChain() })).verify(attestation());
    assert.equal(r.status, "verified");
    assert.equal(r.exists, true);
    assert.equal(r.revoked, false);
    assert.equal(r.attesterMatches, true);
    assert.equal(r.schemaMatches, true);
    assert.deepEqual(r.mismatches, []);
    assert.equal(r.attestationUid, UID);
    assert.equal(r.chainId, 84532);
    assert.equal(r.checkedAt, "2026-12-10T12:00:00.000Z");
    assert.equal(r.disclaimer, EAS_DISCLAIMER);
    assert.match(r.disclaimer, /does not prove the content is true/);
    assert.deepEqual(r.onChain, {
      uid: UID,
      schemaUid: SCHEMA_CAP,
      attester: ATTESTER,
      recipient: ZERO_ADDR,
      issuedAt: "2026-12-09T12:00:00.000Z",
      expiresAt: null,
      revoked: false,
      revokedAt: null,
    });
    assert.equal(r.recipientMatches, undefined);
    assert.equal(r.recordHashMatches, undefined);
  });

  it("compares addresses and UIDs case-insensitively", async () => {
    const r = await verifierWith(sepolia({ [UID]: onChain({ attester: ATTESTER.toUpperCase().replace("0X", "0x") }) })).verify(attestation());
    assert.equal(r.status, "verified");
  });

  it("revoked attestation", async () => {
    const r = await verifierWith(sepolia({ [UID]: onChain({ revokedAtSec: NOW_SEC - 3600 }) })).verify(attestation());
    assert.equal(r.status, "revoked");
    assert.equal(r.revoked, true);
    assert.deepEqual(r.mismatches, ["revoked"]);
    assert.equal(r.onChain?.revoked, true);
    assert.equal(r.onChain?.revokedAt, "2026-12-10T11:00:00.000Z");
  });

  it("expired attestation vs one that has not expired yet", async () => {
    const expired = await verifierWith(sepolia({ [UID]: onChain({ expiresAtSec: NOW_SEC - 1 }) })).verify(attestation());
    assert.equal(expired.status, "expired");
    assert.deepEqual(expired.mismatches, ["expired"]);
    const live = await verifierWith(sepolia({ [UID]: onChain({ expiresAtSec: NOW_SEC + 86_400 }) })).verify(attestation());
    assert.equal(live.status, "verified");
    assert.equal(live.onChain?.expiresAt, "2026-12-11T12:00:00.000Z");
  });

  it("does not guess expiry when the reader cannot provide it (note instead)", async () => {
    const data = onChain();
    delete data.expiresAtSec;
    const r = await verifierWith(sepolia({ [UID]: data })).verify(attestation());
    assert.equal(r.status, "verified");
    assert.equal(r.onChain?.expiresAt, undefined);
    assert.ok(r.notes?.some((n) => /expiry not checked/.test(n)));
  });

  it("attester mismatch, schema mismatch, ref_uid mismatch, uid mismatch", async () => {
    const att = attestation({ refUid: "0x" + "77".repeat(32) });
    const v = (d: OnChainAttestationData) => verifierWith(sepolia({ [UID]: d }));
    const refOk = { refUid: "0x" + "77".repeat(32) };
    assert.equal((await v(onChain({ ...refOk, attester: OTHER_ADDR })).verify(att)).status, "attester_mismatch");
    const s = await v(onChain({ ...refOk, schemaUid: "0x" + "99".repeat(32) })).verify(att);
    assert.equal(s.status, "schema_mismatch");
    assert.equal(s.schemaMatches, false);
    assert.equal(s.attesterMatches, true);
    assert.equal((await v(onChain({ refUid: "0x" + "88".repeat(32) })).verify(att)).status, "uid_mismatch");
    const u = await v(onChain({ ...refOk, uid: "0x" + "33".repeat(32) })).verify(att);
    assert.equal(u.status, "uid_mismatch");
    assert.deepEqual(u.mismatches, ["uid"]);
  });

  it("recipient is checked only when an expectation is given", async () => {
    const v = verifierWith(sepolia({ [UID]: onChain({ recipient: OTHER_ADDR }) }));
    assert.equal((await v.verify(attestation())).status, "verified");
    const bad = await v.verify(attestation(), undefined, { expectedRecipient: ATTESTER });
    assert.equal(bad.status, "recipient_mismatch");
    assert.equal(bad.recipientMatches, false);
    const ok = await v.verify(attestation(), undefined, { expectedRecipient: OTHER_ADDR });
    assert.equal(ok.status, "verified");
    assert.equal(ok.recipientMatches, true);
  });

  it("collects every mismatch; status follows precedence (identity before revoked)", async () => {
    const r = await verifierWith(sepolia({ [UID]: onChain({ attester: OTHER_ADDR, revokedAtSec: NOW_SEC - 10, expiresAtSec: NOW_SEC - 5 }) })).verify(attestation());
    assert.deepEqual(r.mismatches, ["attester", "revoked", "expired"]);
    assert.equal(r.status, "attester_mismatch");
  });

  it("not found", async () => {
    const r = await verifierWith(sepolia({})).verify(attestation());
    assert.equal(r.status, "not_found");
    assert.equal(r.exists, false);
    assert.equal(r.onChain, undefined);
  });

  it("record hash: match, mismatch, and not-checkable", async () => {
    const hash = "0x" + "33".repeat(32);
    const v = (decoded: Record<string, unknown> | null | undefined) => {
      const d = onChain();
      if (decoded !== undefined) d.decoded = decoded;
      return verifierWith(sepolia({ [UID]: d }));
    };
    const ok = await v({ recordHash: hash.toUpperCase().replace("0X", "0x") }).verify(attestation(), hash);
    assert.equal(ok.status, "verified");
    assert.equal(ok.recordHashMatches, true);
    const bad = await v({ recordHash: "0x" + "44".repeat(32) }).verify(attestation(), hash);
    assert.equal(bad.status, "record_hash_mismatch");
    assert.equal(bad.recordHashMatches, false);
    const unknown = await v(undefined).verify(attestation(), hash);
    assert.equal(unknown.status, "verified");
    assert.equal(unknown.recordHashMatches, undefined);
    assert.ok(unknown.notes?.some((n) => /record hash not checked/.test(n)));
  });

  it("read errors and malformed UIDs are reported, not thrown", async () => {
    const err = await verifierWith(sepolia({ [UID]: new Error("rpc down ".repeat(100)) })).verify(attestation());
    assert.equal(err.status, "read_error");
    assert.ok((err.error ?? "").length <= 200);
    const reader = sepolia({});
    const bad = await verifierWith(reader).verify({ ...attestation(), attestationUid: "0x1234" });
    assert.equal(bad.status, "invalid_uid");
    assert.deepEqual(reader.calls, []);
  });
});

describe("EasTrustVerifier.qualify", () => {
  const U2 = "0x" + "23".repeat(32);
  const U3 = "0x" + "24".repeat(32);
  const req = { kinds: ["capability" as const], chainId: 84532 as const };

  it("only attestations that verify on-chain can qualify (on-chain revocation overrides the claim)", async () => {
    const reader = sepolia({ [UID]: onChain(), [U2]: onChain({ uid: U2, revokedAtSec: NOW_SEC - 60 }) });
    const profile = makeProfile({
      agentId: "agent",
      attestations: [attestation(), attestation({ attestationUid: U2 }), attestation({ attestationUid: U3 }), attestation({ kind: "identity", attestationUid: "0x" + "25".repeat(32) })],
    });
    const out = await verifierWith(reader).qualify(profile, req);
    assert.equal(out.satisfied, true);
    assert.deepEqual(out.qualifying.map((a) => a.attestationUid), [UID]);
    assert.deepEqual(out.results.map((r) => r.status), ["verified", "revoked", "not_found"]);
    assert.deepEqual(reader.calls, [UID, U2, U3]); // the 'identity' attestation is out of scope and never read
  });

  it("an attestation whose on-chain attester or schema differs from the claim never qualifies, even if not revoked", async () => {
    const U4 = "0x" + "26".repeat(32);
    const reader = sepolia({
      [UID]: onChain({ attester: "0x" + "cd".repeat(20) }),
      [U4]: onChain({ uid: U4, schemaUid: "0x" + "ee".repeat(32) }),
    });
    const profile = makeProfile({ agentId: "agent", attestations: [attestation(), attestation({ attestationUid: U4 })] });
    const out = await verifierWith(reader).qualify(profile, req);
    assert.deepEqual(out.results.map((r) => r.status), ["attester_mismatch", "schema_mismatch"]);
    assert.equal(out.satisfied, false);
    assert.deepEqual(out.qualifying, []);
  });

  it("is unsatisfied when nothing verifies, or when minCount is not reached", async () => {
    const profile = makeProfile({ agentId: "agent", attestations: [attestation()] });
    assert.equal((await verifierWith(sepolia({})).qualify(profile, req)).satisfied, false);
    assert.equal((await verifierWith(sepolia({ [UID]: onChain() })).qualify(profile, { ...req, minCountPerKind: 2 })).satisfied, false);
  });
});

describe("reconcileProfileEas: enrich a profile without fabricating", () => {
  it("overwrites revocation/issuance/expiry with chain facts when identity matches, and records the verification", async () => {
    const profile = makeProfile({ agentId: "agent", attestations: [attestation({ attestedAt: "2026-12-01T00:00:00Z" })] });
    const reader = sepolia({ [UID]: onChain({ revokedAtSec: NOW_SEC - 3600, expiresAtSec: NOW_SEC + 86_400 }) });
    const before = structuredClone(profile);
    const out = await reconcileProfileEas(profile, verifierWith(reader));
    assert.deepEqual(profile, before, "input must not be mutated");
    const a = out.profile.easAttestations[0] as EasAttestationRef;
    assert.equal(a.revoked, true);
    assert.equal(a.revokedAt, "2026-12-10T11:00:00.000Z");
    assert.equal(a.attestedAt, "2026-12-09T12:00:00.000Z");
    assert.equal(a.expiresAt, "2026-12-11T12:00:00.000Z");
    assert.deepEqual(a.verification, { status: "revoked", checkedAt: "2026-12-10T12:00:00.000Z", mismatches: ["revoked"] });
    assert.deepEqual(out.changes.map((c) => c.field).sort(), ["attestedAt", "expiresAt", "revoked", "revokedAt"]);
    assert.equal(out.profile.easAttestations.length, 1);
    assert.equal(a.attestationUid, UID);
    assert.equal(a.attester, ATTESTER);
  });

  it("not found / read error / disallowed chain: claimed fields untouched, only the status is recorded", async () => {
    const claims = [
      attestation({ attestationUid: "0x" + "31".repeat(32) }),
      attestation({ attestationUid: "0x" + "32".repeat(32) }),
      { ...attestation({ attestationUid: "0x" + "33".repeat(32) }), chainId: 8453 as never },
    ];
    const reader = sepolia({ ["0x" + "32".repeat(32)]: new Error("boom") });
    const out = await reconcileProfileEas(makeProfile({ agentId: "agent", attestations: claims }), verifierWith(reader));
    assert.deepEqual(out.profile.easAttestations.map((a) => a.verification?.status), ["not_found", "read_error", "chain_not_allowed"]);
    assert.deepEqual(out.changes, []);
    for (let i = 0; i < claims.length; i++) {
      const { verification: _v, ...rest } = out.profile.easAttestations[i] as EasAttestationRef;
      assert.deepEqual(rest, claims[i]);
    }
    assert.ok(!reader.calls.includes("0x" + "33".repeat(32)), "mainnet claim must not reach a reader");
  });

  it("identity mismatch (attester/schema) does not overwrite the claim with the other attestation's facts", async () => {
    const profile = makeProfile({ agentId: "agent", attestations: [attestation({ attestedAt: "2026-12-01T00:00:00Z" })] });
    const reader = sepolia({ [UID]: onChain({ attester: OTHER_ADDR, revokedAtSec: NOW_SEC - 1 }) });
    const out = await reconcileProfileEas(profile, verifierWith(reader));
    const a = out.profile.easAttestations[0] as EasAttestationRef;
    assert.equal(a.revoked, false);
    assert.equal(a.attestedAt, "2026-12-01T00:00:00Z");
    assert.equal(a.verification?.status, "attester_mismatch");
    assert.deepEqual(out.changes, []);
  });

  it("a clean attestation is marked verified with no changes other than the issue time", async () => {
    const profile = makeProfile({ agentId: "agent", attestations: [attestation({ attestedAt: "2026-12-09T12:00:00.000Z" })] });
    const out = await reconcileProfileEas(profile, verifierWith(sepolia({ [UID]: onChain() })));
    assert.equal(out.profile.easAttestations[0]!.verification?.status, "verified");
    assert.deepEqual(out.changes.map((c) => c.field), ["expiresAt"]); // undefined -> null ("no expiry") is now known
  });

  it("the enriched profile survives the JSON mapper round trip (new fields align with the schema mapping)", async () => {
    const profile = makeProfile({ agentId: "agent", attestations: [attestation()] });
    const out = await reconcileProfileEas(profile, verifierWith(sepolia({ [UID]: onChain({ expiresAtSec: NOW_SEC + 60 }) })));
    const json = profileToJson(out.profile) as any;
    assert.equal(json.eas_attestations[0].verification.status, "verified");
    assert.equal(json.eas_attestations[0].verification.checked_at, "2026-12-10T12:00:00.000Z");
    assert.equal(json.eas_attestations[0].expires_at, "2026-12-10T12:01:00.000Z");
    assert.deepEqual(profileToJson(profileFromJson(json)), json);
  });

  it("feeds the matcher: failed verification and on-chain revocation disqualify; verified qualifies", async () => {
    const good = makeProfile({ agentId: "good", attestations: [attestation()] });
    const revoked = makeProfile({ agentId: "revoked", attestations: [attestation({ attestationUid: "0x" + "23".repeat(32) })] });
    const missing = makeProfile({ agentId: "missing", attestations: [attestation({ attestationUid: "0x" + "24".repeat(32) })] });
    const v = verifierWith(sepolia({ [UID]: onChain(), ["0x" + "23".repeat(32)]: onChain({ uid: "0x" + "23".repeat(32), revokedAtSec: NOW_SEC - 1 }) }));
    const enriched = [];
    for (const p of [good, revoked, missing]) enriched.push((await reconcileProfileEas(p, v)).profile);
    const res = await new FunctionalMatcher({ now: fixedNow }).match(reqs({ minEas: { kinds: ["capability"], chainId: 84532 } }), enriched);
    assert.deepEqual(res.eligible.map((c) => c.agentId), ["good"]);
    const reasons = Object.fromEntries(res.rejected.map((r) => [r.agentId, r.reasons]));
    assert.deepEqual(reasons["revoked"], ["attestation_revoked_or_unverified"]);
    assert.deepEqual(reasons["missing"], ["attestation_revoked_or_unverified"]);
    assert.match(res.rejected.find((r) => r.agentId === "missing")?.detail ?? "", /unverified=1/);
  });

  it("the matcher also rejects an attestation whose recorded expiry has passed", async () => {
    const p = makeProfile({ agentId: "exp", attestations: [attestation({ expiresAt: "2026-12-10T11:00:00Z" })] });
    const res = await new FunctionalMatcher({ now: fixedNow }).match(reqs({ minEas: { kinds: ["capability"], chainId: 84532 } }), [p]);
    assert.deepEqual(res.rejected[0]?.reasons, ["eas_requirement_unmet"]);
    assert.match(res.rejected[0]?.detail ?? "", /expired=1/);
  });

  it("example profile JSON with new optional EAS fields round-trips", () => {
    const json = loadExampleJson() as any;
    json.eas_attestations[0].expires_at = null;
    json.eas_attestations[0].verification = { status: "verified", checked_at: "2026-12-10T12:00:00Z", mismatches: [] };
    assert.deepEqual(profileToJson(profileFromJson(json)), json);
  });
});

/** Mirrors the exact shape returned by ALP's BaseEasAdapter.readAttestation (src/eas-adapter.ts), without importing ALP. */
function fakeAlpAdapter(chainId: number, result: ReturnType<typeof alpShape> | null, onAssert?: () => void): AlpEasAdapterLike & { log: string[] } {
  const log: string[] = [];
  return {
    log,
    net: { chainId },
    async assertChain() {
      log.push("assertChain");
      onAssert?.();
    },
    async readAttestation(uid: string) {
      log.push("read:" + uid);
      return result;
    },
  };
}
function alpShape(over: Partial<{ refUID: string; revocationTime: number }> = {}) {
  return {
    uid: UID,
    schema: SCHEMA_CAP,
    refUID: "0x" + "00".repeat(32),
    attester: ATTESTER,
    recipient: ZERO_ADDR,
    time: ISSUED_SEC,
    revocationTime: 0,
    revocable: true,
    recordType: "action" as string | null,
    decoded: { recordHash: "0x" + "33".repeat(32), agentId: "agent" } as Record<string, unknown> | null,
    ...over,
  };
}

describe("AlpEasReader (wrapper around ALP's read-only EAS adapter)", () => {
  it("maps ALP's readAttestation fields and calls assertChain() before reading", async () => {
    const adapter = fakeAlpAdapter(84532, alpShape());
    const data = await new AlpEasReader(adapter).getAttestation(UID);
    assert.deepEqual(adapter.log, ["assertChain", "read:" + UID]);
    assert.equal(data?.schemaUid, SCHEMA_CAP);
    assert.equal(data?.issuedAtSec, ISSUED_SEC);
    assert.equal(data?.revokedAtSec, 0);
    assert.equal(data?.refUid, undefined, "zero refUID is dropped");
    assert.equal(data?.expiresAtSec, undefined, "ALP does not expose expirationTime");
    assert.equal(data?.decoded?.["recordHash"], "0x" + "33".repeat(32));
  });

  it("returns null when ALP finds nothing, and keeps a non-zero refUID", async () => {
    assert.equal(await new AlpEasReader(fakeAlpAdapter(84532, null)).getAttestation(UID), null);
    const d = await new AlpEasReader(fakeAlpAdapter(31337, alpShape({ refUID: "0x" + "77".repeat(32) }))).getAttestation(UID);
    assert.equal(d?.refUid, "0x" + "77".repeat(32));
  });

  it("refuses an ALP adapter configured for Base mainnet (8453) or an unknown chain", () => {
    for (const id of [8453, 1]) assert.throws(() => new AlpEasReader(fakeAlpAdapter(id, null)), EasChainNotAllowedError);
    assert.doesNotThrow(() => new AlpEasReader(fakeAlpAdapter(84532, null)));
    assert.doesNotThrow(() => new AlpEasReader(fakeAlpAdapter(31337, null)));
  });

  it("works through the verifier, including record hash from ALP's decoded data, and flags unknown expiry", async () => {
    const reader = new AlpEasReader(fakeAlpAdapter(84532, alpShape({ revocationTime: NOW_SEC - 100 })));
    const r = await verifierWith(reader).verify(attestation(), "0x" + "33".repeat(32));
    assert.equal(r.status, "revoked");
    assert.equal(r.recordHashMatches, true);
    assert.ok(r.notes?.some((n) => /expiry not checked/.test(n)));
  });

  it("an ALP chain-guard failure surfaces as read_error, not as an attestation result", async () => {
    const adapter = fakeAlpAdapter(84532, alpShape(), () => {
      throw new Error("CHAIN_NOT_ALLOWED: chainId 8453 not allowed for mode base-sepolia");
    });
    const r = await verifierWith(new AlpEasReader(adapter)).verify(attestation());
    assert.equal(r.status, "read_error");
    assert.match(r.error ?? "", /CHAIN_NOT_ALLOWED/);
  });
});
