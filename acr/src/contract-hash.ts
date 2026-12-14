/**
 * Micro-contract canonicalisation + hashing. Pure, deterministic, zero I/O (node:crypto hashing only; no keys, no signing).
 *
 * Canonicalisation: RFC 8785 (JSON Canonicalization Scheme, JCS). Hash: SHA-256, returned as 0x + 64 lowercase hex (bytes32),
 * the same representation ALP uses for evidenceHash/recordHash (ledger/alp/src/canonical.ts sha256Hex).
 *
 * Why not keccak256: node:crypto has no Ethereum keccak256 (its "sha3-256" uses different padding and gives a different digest),
 * so keccak would need a new dependency; ALP and Verification Staff both already use SHA-256; and a SHA-256 digest is exactly the
 * multihash digest of a CIDv1 raw/sha2-256 block, so the contract hash can double as an IPFS content address.
 */
import { createHash } from "node:crypto";
import type { Bytes32 } from "../interfaces/matching.js";
import type { ContractBody, ContractSpecId } from "../interfaces/contract.js";

export const CONTRACT_SPEC_V0_1: ContractSpecId = "acr-mc/0.1.0+jcs-sha256";

export interface CanonicalizeOptions {
  /** Contract bodies must not contain floats (use decimal strings). When true, any non-integer or unsafe integer throws. */
  integersOnly?: boolean;
}

function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = s.charCodeAt(i + 1);
      if (n >= 0xdc00 && n <= 0xdfff) {
        i++;
        continue;
      }
      return true;
    }
    if (c >= 0xdc00 && c <= 0xdfff) return true;
  }
  return false;
}

function str(s: string): string {
  if (hasLoneSurrogate(s)) throw new RangeError("canonicalizeJcs: string contains a lone surrogate (not I-JSON)");
  return JSON.stringify(s);
}

/** RFC 8785 JCS serialisation of an I-JSON value. Throws on anything that is not representable (undefined, NaN, bigint, Date, ...). */
export function canonicalizeJcs(value: unknown, options: CanonicalizeOptions = {}): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "string":
      return str(value);
    case "number": {
      if (!Number.isFinite(value)) throw new RangeError("canonicalizeJcs: NaN/Infinity are not JSON");
      if (options.integersOnly === true && !Number.isSafeInteger(value)) {
        throw new RangeError("canonicalizeJcs: only safe integers are allowed in contract bodies (use decimal strings for amounts)");
      }
      // ECMAScript Number-to-string is what RFC 8785 section 3.2.2.3 specifies; -0 serialises as "0".
      return JSON.stringify(value);
    }
    case "object": {
      if (Array.isArray(value)) return "[" + value.map((v) => canonicalizeJcs(v, options)).join(",") + "]";
      const proto = Object.getPrototypeOf(value) as unknown;
      if (proto !== Object.prototype && proto !== null) throw new TypeError("canonicalizeJcs: only plain objects and arrays are allowed");
      const obj = value as Record<string, unknown>;
      // Default string sort compares UTF-16 code units, which is exactly the order RFC 8785 section 3.2.3 requires.
      const keys = Object.keys(obj).sort();
      return "{" + keys.map((k) => str(k) + ":" + canonicalizeJcs(obj[k], options)).join(",") + "}";
    }
    default:
      throw new TypeError("canonicalizeJcs: unsupported value of type " + typeof value);
  }
}

export function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** SHA-256 as bytes32 (0x + lowercase hex). */
export function sha256Bytes32(data: string | Uint8Array): Bytes32 {
  return "0x" + createHash("sha256").update(data).digest("hex");
}

/** The exact bytes that are hashed and stored: JCS(body) in UTF-8. */
export function contractCanonicalBytes(body: ContractBody): Uint8Array {
  return utf8(canonicalizeJcs(body, { integersOnly: true }));
}

/** contractHash = sha256(JCS(body)). Signatures and lifecycle history are not part of the body. */
export function computeContractHash(body: ContractBody): Bytes32 {
  return sha256Bytes32(contractCanonicalBytes(body));
}

const B32_RE = /^0x[0-9a-f]{64}$/;
export function isBytes32(v: unknown): v is Bytes32 {
  return typeof v === "string" && B32_RE.test(v);
}
export const ZERO_BYTES32: Bytes32 = "0x" + "0".repeat(64);

const B32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/**
 * CIDv1 (raw codec 0x55, sha2-256 multihash 0x12 0x20), multibase base32 lower ("b" prefix), computed from a contractHash.
 * Equals the CID of the canonical bytes when they are stored as ONE raw block. (IPFS docs: the multihash equals the file hash only
 * for the raw codec and a single block: https://docs.ipfs.tech/concepts/content-addressing/ )
 */
export function cidV1RawFromHash(hash: Bytes32): string {
  if (!isBytes32(hash)) throw new RangeError("cidV1RawFromHash: not a bytes32 hex string");
  const bytes: number[] = [0x01, 0x55, 0x12, 0x20];
  for (let i = 0; i < 32; i++) bytes.push(parseInt(hash.slice(2 + i * 2, 4 + i * 2), 16));
  let bits = 0;
  let acc = 0;
  let out = "";
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32_ALPHABET[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out += B32_ALPHABET[(acc << (5 - bits)) & 31];
  return "b" + out;
}
