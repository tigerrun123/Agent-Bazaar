import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { MicroContractTemplate } from "../interfaces/contract.js";
import { canonicalizeJcs, sha256Bytes32, utf8 } from "../src/contract-hash.js";

/**
 * Light structural checks on the example template (ajv is not an acr dependency; the strict ajv validation against
 * schemas/micro-contract-template.schema.json is a documented one-off command, see docs/micro-contract-layer.md).
 */
const load = (name: string): unknown => JSON.parse(readFileSync(new URL("../../schemas/" + name, import.meta.url), "utf8"));

describe("micro-contract template example", () => {
  const t = load("micro-contract-template.example.json") as MicroContractTemplate;
  const schema = load("micro-contract-template.schema.json") as { required: string[]; properties: Record<string, unknown> };

  it("has every top-level field the schema requires and nothing else", () => {
    for (const k of schema.required) assert.ok(k in t, "missing " + k);
    for (const k of Object.keys(t)) assert.ok(k in schema.properties, "unknown " + k);
  });
  it("is clearly labelled as placeholder, not approved, not legal advice", () => {
    assert.equal(t.approval.status, "placeholder");
    assert.equal(t.approval.parameters, undefined);
    assert.match(t.title, /EXAMPLE/);
    assert.match(t.legalNotice, /Not legal advice/);
    assert.equal(t.clauses.dispute.governingLaw.status, "UNDECIDED");
  });
  it("declares exactly the variables its text uses", () => {
    const used = new Set([...t.text.body.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]));
    const declared = new Set(t.text.variables.map((v) => v.name));
    assert.deepEqual([...used].sort(), [...declared].sort());
  });
  it("requires both signatures and a delivery-acceptance payment trigger", () => {
    assert.deepEqual([...t.clauses.signatures.required].sort(), ["buyer", "seller"]);
    assert.equal(t.clauses.paymentTrigger.event, "delivery_accepted");
  });
  it("template hash is stable under key reordering", () => {
    const reordered = JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(t).reverse()))) as unknown;
    assert.equal(sha256Bytes32(utf8(canonicalizeJcs(t, { integersOnly: true }))), sha256Bytes32(utf8(canonicalizeJcs(reordered, { integersOnly: true }))));
  });
});
