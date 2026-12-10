import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

/** Static guard for the hard rules: src/ must stay pure (no I/O, network, env, keys, signing). */
describe("src/ purity guard", () => {
  const dir = new URL("../../src/", import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith(".ts"));

  it("finds the implementation files", () => {
    for (const f of ["decimal.ts", "profile-mapper.ts", "functional-matcher.ts", "price-matcher.ts", "wallet-policy.ts"]) {
      assert.ok(files.includes(f), "missing " + f);
    }
  });

  const forbidden: [string, RegExp][] = [
    ["node: imports", /from\s+["']node:/],
    ["require()", /\brequire\s*\(/],
    ["fetch()", /\bfetch\s*\(/],
    ["process.env", /process\.env/],
    ["XMLHttpRequest/WebSocket", /XMLHttpRequest|WebSocket/],
    ["key material identifiers", /secretKey|privateKey|mnemonic|passphrase|Keypair|keystore/i],
    ["signing", /\.sign\s*\(|signTransaction|signMessage/],
  ];
  for (const f of files) {
    it(f + " has no I/O, network, env or key handling", () => {
      const text = readFileSync(new URL(f, dir), "utf8");
      // strip comments so documentation about keys does not trigger the guard
      const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
      for (const [name, re] of forbidden) assert.ok(!re.test(code), f + " contains forbidden pattern: " + name);
    });
  }
});
