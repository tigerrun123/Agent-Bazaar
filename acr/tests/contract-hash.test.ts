import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { canonicalizeJcs, cidV1RawFromHash, computeContractHash, contractCanonicalBytes, isBytes32, sha256Bytes32, utf8 } from "../src/contract-hash.js";
import { sampleBody } from "./contract-fixtures.js";

const hex = (u: Uint8Array): string => [...u].map((b) => b.toString(16).padStart(2, "0")).join("");

describe("canonicalizeJcs (RFC 8785)", () => {
  it("reproduces the RFC 8785 section 3.2.4 byte sequence for the section 3.2.3 sample", () => {
    const sample = {
      numbers: JSON.parse("[333333333.33333329,1E30,4.50,2e-3,0.000000000000000000000000001]") as number[],
      string: "\u20ac$\u000f\nA'B\"\\\\\"/",
      literals: [null, true, false],
    };
    // Hex dump copied from RFC 8785 section 3.2.4 (https://www.rfc-editor.org/rfc/rfc8785).
    const rfcHex = [
      "7b 22 6c 69 74 65 72 61 6c 73 22 3a 5b 6e 75 6c 6c 2c 74 72",
      "75 65 2c 66 61 6c 73 65 5d 2c 22 6e 75 6d 62 65 72 73 22 3a",
      "5b 33 33 33 33 33 33 33 33 33 2e 33 33 33 33 33 33 33 2c 31",
      "65 2b 33 30 2c 34 2e 35 2c 30 2e 30 30 32 2c 31 65 2d 32 37",
      "5d 2c 22 73 74 72 69 6e 67 22 3a 22 e2 82 ac 24 5c 75 30 30",
      "30 66 5c 6e 41 27 42 5c 22 5c 5c 5c 5c 5c 22 2f 22 7d",
    ].join(" ").replace(/ /g, "");
    assert.equal(hex(utf8(canonicalizeJcs(sample))), rfcHex);
  });

  it("sorts keys by UTF-16 code units, not by locale and not by code point", () => {
    const keys = ["\u20ac", "\r", "\n", "1", "\u0080", "\ud83d\ude00", "\u00f6", "\ufb33", "<\/script>"];
    const o: Record<string, number> = {};
    keys.forEach((k, i) => (o[k] = i));
    const out = canonicalizeJcs(o);
    const expectedOrder = ["\n", "\r", "1", "<\/script>", "\u0080", "\u00f6", "\u20ac", "\ud83d\ude00", "\ufb33"];
    // compare the serialised text: JS objects iterate integer-like keys ("1") first, so Object.keys of a parsed copy is not evidence
    assert.equal(out, "{" + expectedOrder.map((k) => JSON.stringify(k) + ":" + String(o[k])).join(",") + "}");
  });

  it("serialises numbers with the ECMAScript rules of RFC 8785 appendix B", () => {
    const cases: Array<[string, string]> = [
      ["0", "0"],
      ["-0", "0"],
      ["5e-324", "5e-324"],
      ["1.7976931348623157e+308", "1.7976931348623157e+308"],
      ["9007199254740992", "9007199254740992"],
      ["295147905179352830000", "295147905179352830000"],
      ["9.999999999999997e+22", "9.999999999999997e+22"],
      ["1e+23", "1e+23"],
      ["999999999999999900000", "999999999999999900000"],
      ["1e+21", "1e+21"],
      ["9.999999999999997e-7", "9.999999999999997e-7"],
      ["0.000001", "0.000001"],
      ["333333333.3333333", "333333333.3333333"],
      ["-0.0000033333333333333333", "-0.0000033333333333333333"],
      ["1424953923781206.2", "1424953923781206.2"],
    ];
    for (const [input, expected] of cases) assert.equal(canonicalizeJcs(JSON.parse(input)), expected, input);
  });

  it("rejects values that are not I-JSON", () => {
    assert.throws(() => canonicalizeJcs(undefined));
    assert.throws(() => canonicalizeJcs({ a: undefined }));
    assert.throws(() => canonicalizeJcs(Number.NaN));
    assert.throws(() => canonicalizeJcs(Number.POSITIVE_INFINITY));
    assert.throws(() => canonicalizeJcs(10n));
    assert.throws(() => canonicalizeJcs(new Date(0)));
    assert.throws(() => canonicalizeJcs("\ud800"));
    assert.throws(() => canonicalizeJcs({ ["\udc00"]: 1 }));
    assert.throws(() => canonicalizeJcs(() => 1));
  });

  it("integersOnly rejects floats and unsafe integers (contract bodies use decimal strings)", () => {
    assert.equal(canonicalizeJcs({ a: 1 }, { integersOnly: true }), '{"a":1}');
    assert.throws(() => canonicalizeJcs({ a: 1.5 }, { integersOnly: true }));
    assert.throws(() => canonicalizeJcs({ a: 2 ** 60 }, { integersOnly: true }));
  });
});

describe("contract hash", () => {
  it("sha256 test vector", () => {
    assert.equal(sha256Bytes32("abc"), "0xba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("is deterministic, independent of key insertion order, and a bytes32 hex", () => {
    const a = sampleBody();
    const reordered = JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(a).reverse()))) as typeof a;
    assert.equal(computeContractHash(a), computeContractHash(reordered));
    assert.ok(isBytes32(computeContractHash(a)));
  });

  it("hash equals sha256 of the stored canonical bytes", () => {
    const b = sampleBody();
    assert.equal(computeContractHash(b), sha256Bytes32(contractCanonicalBytes(b)));
  });

  it("changes when any term changes (price, payee, window, party, text)", () => {
    const base = computeContractHash(sampleBody());
    const b1 = sampleBody();
    b1.terms.price.amount = "1.6";
    const b2 = sampleBody();
    delete b2.terms.price.payTo;
    const b3 = sampleBody({ text: "other text" });
    const b4 = sampleBody({ offerValidUntil: "2026-12-10T13:00:01Z" });
    const b5 = sampleBody();
    b5.parties.seller.agentId = "someone-else";
    const b6 = sampleBody();
    b6.terms.clauses = { ...b6.terms.clauses, delivery: { ...b6.terms.clauses.delivery, deliverWithin: 3601 } };
    for (const b of [b1, b2, b3, b4, b5, b6]) assert.notEqual(computeContractHash(b), base);
  });

  it("refuses bodies containing floats", () => {
    const b = sampleBody() as unknown as { terms: { extra?: number } };
    b.terms.extra = 0.5;
    assert.throws(() => computeContractHash(b as never));
  });
});

describe("CIDv1 raw/sha2-256 from a contract hash", () => {
  it("matches the known CID of the empty block", () => {
    const emptyHash = sha256Bytes32(new Uint8Array(0));
    assert.equal(emptyHash, "0xe3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    assert.equal(cidV1RawFromHash(emptyHash), "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku");
  });
  it("rejects non-bytes32 input", () => {
    assert.throws(() => cidV1RawFromHash("0x12"));
  });
});
