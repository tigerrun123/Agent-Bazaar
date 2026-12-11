import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

/**
 * Static guards for the hard rules.
 *  - Group A (core matching/policy files): zero I/O, zero network, zero env, zero key handling.
 *  - Group B (adapters eas-verifier.ts / ledger-publisher.ts): also no file or env access, no direct fetch, no key material,
 *    no signing and no write-capable EAS calls; plus chain/loopback guards must be present in code.
 */
const dir = new URL("../../src/", import.meta.url);
const files = readdirSync(dir).filter((f) => f.endsWith(".ts"));

function code(f: string): string {
  const text = readFileSync(new URL(f, dir), "utf8");
  // strip comments so documentation about keys/mainnet does not trigger the guards
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const common: [string, RegExp][] = [
  ["node: imports", /from\s+["']node:/],
  ["require()", /\brequire\s*\(/],
  ["direct fetch()", /\bfetch\s*\(/],
  ["process.env", /process\.env/],
  ["XMLHttpRequest/WebSocket", /XMLHttpRequest|WebSocket/],
  ["key material identifiers", /secretKey|privateKey|mnemonic|passphrase|Keypair|keystore|seedPhrase/i],
  ["signing", /\.sign\s*\(|signTransaction|signMessage|signTypedData/],
  ["ethers / pg / fs imports", /from\s+["'](ethers|pg|fs|http|https|net|child_process)["']/],
];

const CORE = ["decimal.ts", "profile-mapper.ts", "functional-matcher.ts", "price-matcher.ts", "wallet-policy.ts", "semantic-matcher.ts"];
const ADAPTERS = ["eas-verifier.ts", "ledger-publisher.ts"];

describe("src/ purity guard: core matching and policy files (zero I/O)", () => {
  it("finds every implementation file", () => {
    for (const f of [...CORE, ...ADAPTERS]) assert.ok(files.includes(f), "missing " + f);
  });
  for (const f of CORE) {
    it(f + " has no I/O, network, env or key handling", () => {
      const c = code(f);
      for (const [name, re] of common) assert.ok(!re.test(c), f + " contains forbidden pattern: " + name);
      assert.ok(!/globalThis/.test(c), f + " must not touch globalThis");
    });
  }
});

describe("src/semantic-matcher.ts: local, deterministic, dependency-free", () => {
  it("imports nothing except the type-only interfaces; no randomness, clock, timers, dynamic import or model/network libraries", () => {
    const c = code("semantic-matcher.ts");
    const imports = [...c.matchAll(/^\s*import\s[^;]*?from\s+["']([^"']+)["']/gms)].map((m) => m[1]);
    assert.deepEqual(imports, ["../interfaces/matching.js"]);
    assert.ok(/import type \{[^}]*\} from "\.\.\/interfaces\/matching\.js"/.test(c), "interfaces must be a type-only import");
    for (const [name, re] of [
      ["Math.random", /Math\.random/],
      ["Date", /\bDate\b/],
      ["performance.now", /performance\.now/],
      ["timers", /setTimeout|setInterval/],
      ["dynamic import", /\bimport\s*\(/],
      ["model/network libs", /onnx|transformers|openai|tensorflow|axios|http/i],
    ] as const) assert.ok(!re.test(c), "semantic-matcher.ts contains forbidden pattern: " + name);
  });
  it("price-matcher.ts reaches Layer 3 only through the local module and does not enable it implicitly", () => {
    const c = code("price-matcher.ts");
    assert.match(c, /semanticOptions\?\.enabled === true/);
    assert.match(c, /from "\.\/semantic-matcher\.js"/);
  });
});

describe("src/ guard: adapters (no key-file I/O, no env, mainnet blocked)", () => {
  for (const f of ADAPTERS) {
    it(f + " has no file/env access, no direct fetch, no key material, no signing", () => {
      const c = code(f);
      for (const [name, re] of common) assert.ok(!re.test(c), f + " contains forbidden pattern: " + name);
    });
  }

  it("eas-verifier.ts: Base mainnet (8453) is outside the allowlist and is rejected explicitly", () => {
    const c = code("eas-verifier.ts");
    const set = /ALLOWED_EAS_CHAIN_IDS[^=]*=\s*new Set\(\[([^\]]*)\]\)/.exec(c);
    assert.ok(set, "allowlist declaration not found");
    const members = (set[1] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    assert.deepEqual(members.sort(), ["BASE_SEPOLIA_CHAIN_ID", "LOCAL_FORK_CHAIN_ID"]);
    assert.match(c, /BASE_SEPOLIA_CHAIN_ID\s*=\s*84532/);
    assert.match(c, /LOCAL_FORK_CHAIN_ID\s*=\s*31337/);
    assert.match(c, /BASE_MAINNET_CHAIN_ID\s*=\s*8453/);
    assert.match(c, /Base mainnet \(8453\) is not allowed/);
    assert.match(c, /assertAllowedEasChain\(r\.chainId\)/, "readers are checked at registration");
    assert.match(c, /assertAllowedEasChain\(this\.chainId\)/, "ALP wrapper checks its adapter's chain");
  });

  it("eas-verifier.ts: read-only (no write-capable EAS/adapter calls)", () => {
    const c = code("eas-verifier.ts");
    for (const re of [/\.attest\s*\(/, /\.revoke\s*\(/, /\.register\s*\(/, /guardedSend/, /ensureSchemas/, /sendTransaction/, /\.multiAttest/, /\.connect\s*\(/]) {
      assert.ok(!re.test(c), "write-capable call found: " + re);
    }
  });

  it("ledger-publisher.ts: loopback guard present, no hardcoded token, no non-loopback URL literal", () => {
    const c = code("ledger-publisher.ts");
    assert.match(c, /new Set\(\["127\.0\.0\.1", "localhost", "\[::1\]"\]\)/);
    assert.match(c, /is not loopback and not in allowedExternalHosts/);
    assert.ok(!/alp_[A-Za-z0-9_-]{20,}/.test(c), "hardcoded ALP token-like literal");
    const urls = c.match(/https?:\/\/[^\s"'`)]+/g) ?? [];
    for (const u of urls) assert.match(u, /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/, "non-loopback URL literal: " + u);
    assert.match(c, /redirect:\s*"error"/);
    assert.ok(!/attest\s*:/.test(c), "publisher must never request on-chain attestation");
  });
});
