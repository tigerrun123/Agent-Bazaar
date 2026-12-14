import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/**
 * Static guard for the micro-contract implementation files (additive; the existing no-io.test.ts is unchanged).
 * contract-hash.ts may import node:crypto for hashing only. settlement-gate.ts imports types and ./decimal.js only.
 * Neither may touch files, network, env, clocks (beyond Date.parse), randomness, or key/signing APIs.
 */
const dir = new URL("../../src/", import.meta.url);
function code(f: string): string {
  const text = readFileSync(new URL(f, dir), "utf8");
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}
function imports(c: string): string[] {
  return [...c.matchAll(/^\s*import\s[^;]*?from\s+["']([^"']+)["']/gms)].map((m) => m[1] as string);
}
const forbidden: [string, RegExp][] = [
  ["fs/net/http/child_process", /from\s+["'](node:)?(fs|net|http|https|child_process|dns|tls|dgram)["']/],
  ["require()", /\brequire\s*\(/],
  ["fetch()", /\bfetch\s*\(/],
  ["process.env", /process\.env/],
  ["XMLHttpRequest/WebSocket", /XMLHttpRequest|WebSocket/],
  ["Math.random / randomBytes / randomUUID", /Math\.random|randomBytes|randomUUID/],
  ["clock reads", /new Date\s*\(\s*\)|Date\.now|performance\.now/],
  ["timers", /setTimeout|setInterval/],
  ["key material identifiers", /secretKey|privateKey|mnemonic|passphrase|Keypair|keystore|seedPhrase/i],
  ["signing / key APIs", /\.sign\s*\(|createSign|createPrivateKey|generateKeyPair|signTransaction|signMessage|signTypedData/],
  ["dynamic import", /\bimport\s*\(/],
];

describe("src/contract-hash.ts and src/settlement-gate.ts: pure, no I/O, no keys", () => {
  it("contract-hash.ts imports only node:crypto (hashing) and type-only interfaces", () => {
    const c = code("contract-hash.ts");
    assert.deepEqual(imports(c).sort(), ["../interfaces/contract.js", "../interfaces/matching.js", "node:crypto"]);
    assert.match(c, /import \{ createHash \} from "node:crypto"/);
    assert.ok(!/createHmac|createSign|createCipher|publicEncrypt/.test(c));
    for (const [name, re] of forbidden) assert.ok(!re.test(c), "contract-hash.ts contains forbidden pattern: " + name);
  });
  it("settlement-gate.ts imports only type-only interfaces and ./decimal.js, and never reads the clock", () => {
    const c = code("settlement-gate.ts");
    assert.deepEqual(imports(c).sort(), ["../interfaces/contract.js", "../interfaces/matching.js", "./decimal.js"]);
    assert.ok(!/from\s+["']node:/.test(c));
    for (const [name, re] of forbidden) assert.ok(!re.test(c), "settlement-gate.ts contains forbidden pattern: " + name);
  });
  it("interfaces/contract.ts is types only (no runtime exports)", () => {
    const c = readFileSync(new URL("../../interfaces/contract.ts", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    assert.ok(!/^export\s+(const|let|var|function|class|enum)\b/m.test(c), "runtime export found in contract.ts");
  });
});
