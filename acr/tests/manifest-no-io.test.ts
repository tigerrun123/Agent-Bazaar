import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/** Static purity guard for src/manifest-validator.ts and the types-only interfaces/manifest.ts (additive). */
const read = (rel: string): string => readFileSync(new URL(rel, import.meta.url), "utf8");
const code = (rel: string): string => read(rel).replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
const imports = (c: string): string[] => [...c.matchAll(/^\s*import\s[^;]*?from\s+["']([^"']+)["']/gms)].map((m) => m[1] as string);

describe("src/manifest-validator.ts: pure, no I/O, no keys, no ajv dependency", () => {
  it("imports only ./contract-hash.js, ./decimal.js and type-only interfaces", () => {
    const c = code("../../src/manifest-validator.ts");
    assert.deepEqual(imports(c).sort(), ["../interfaces/manifest.js", "../interfaces/matching.js", "./contract-hash.js", "./decimal.js"]);
  });
  it("has no I/O, network, env, clock, randomness, ajv, key or signing usage", () => {
    const c = code("../../src/manifest-validator.ts");
    for (const [name, re] of [
      ["node: imports", /from\s+["']node:/],
      ["require()", /\brequire\s*\(|createRequire/],
      ["fetch()", /\bfetch\s*\(/],
      ["process.env", /process\.env/],
      ["network", /XMLHttpRequest|WebSocket/],
      ["randomness", /Math\.random|randomBytes|randomUUID/],
      ["clock reads", /new Date\s*\(|Date\.now|performance\.now/],
      ["timers", /setTimeout|setInterval/],
      ["ajv", /ajv/i],
      ["key material", /secretKey|privateKey|mnemonic|passphrase|Keypair|keystore|seedPhrase/i],
      ["signing", /\.sign\s*\(|signTransaction|signMessage|signTypedData/],
      ["dynamic import", /\bimport\s*\(/],
    ] as const) assert.ok(!re.test(c), "manifest-validator.ts contains forbidden pattern: " + name);
  });
  it("interfaces/manifest.ts is types only", () => {
    const c = code("../../interfaces/manifest.ts");
    assert.ok(!/^export\s+(const|let|var|function|class|enum)\b/m.test(c));
  });
});
