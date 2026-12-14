import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/** Static purity guard for the custody / responsibility pure functions and the types-only interfaces (additive; earlier guards unchanged). */
const read = (rel: string): string => readFileSync(new URL(rel, import.meta.url), "utf8");
const code = (rel: string): string => read(rel).replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
const imports = (c: string): string[] => [...c.matchAll(/^\s*import\s[^;]*?from\s+["']([^"']+)["']/gms)].map((m) => m[1] as string);

const forbidden: [string, RegExp][] = [
  ["node: imports", /from\s+["']node:/],
  ["require()", /\brequire\s*\(/],
  ["fetch()", /\bfetch\s*\(/],
  ["process.env", /process\.env/],
  ["network", /XMLHttpRequest|WebSocket/],
  ["randomness", /Math\.random|randomBytes|randomUUID/],
  ["clock reads", /new Date\s*\(|Date\.now|performance\.now/],
  ["timers", /setTimeout|setInterval/],
  ["key material", /secretKey|privateKey|mnemonic|passphrase|Keypair|keystore|seedPhrase/i],
  ["signing", /\.sign\s*\(|signTransaction|signMessage|signTypedData/],
  ["dynamic import", /\bimport\s*\(/],
];

describe("custody / responsibility code: pure, no I/O, no keys", () => {
  for (const f of ["water-level.ts", "liability-cap.ts", "liability-attribution.ts"]) {
    it(f + " has no I/O, network, env, clock, randomness or key handling", () => {
      const c = code("../../src/" + f);
      for (const [name, re] of forbidden) assert.ok(!re.test(c), f + " contains forbidden pattern: " + name);
      for (const i of imports(c)) assert.match(i, /^\.\.\/interfaces\/[a-z]+\.js$|^\.\/decimal\.js$/, f + " unexpected import " + i);
    });
  }
  for (const f of ["custody.ts", "responsibility.ts"]) {
    it("interfaces/" + f + " is types only (no runtime exports)", () => {
      const c = code("../../interfaces/" + f);
      assert.ok(!/^export\s+(const|let|var|function|class|enum)\b/m.test(c), "runtime export found in " + f);
    });
  }
});
