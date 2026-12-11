import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  SemanticMatcher,
  TfIdfEmbedder,
  TFIDF_EMBEDDER_ID,
  cosineSimilarity,
  extractProfileText,
  tokenize,
} from "../src/semantic-matcher.js";
import { FunctionalMatcher } from "../src/functional-matcher.js";
import { PriceMatcher, TwoLayerMatchingEngine } from "../src/price-matcher.js";
import { fixedNow, loadExampleProfile, makeProfile, makeService, metrics, reqs } from "./helpers.js";
import type {
  ISemanticMatcher,
  ITextEmbedder,
  ScoringOptions,
  SemanticMatchRequest,
  SemanticMatchResult,
  TextVector,
} from "../interfaces/matching.js";

const cand = (id: string, text: string) => ({ id, text });

/* ---------------- fixtures: English and Chinese agent descriptions ---------------- */
const EN = {
  solAudit: "Solana smart contract security auditor. Audits Anchor programs and Rust smart contracts for vulnerabilities such as reentrancy and missing signer checks.",
  imageCaption: "Image captioning service. Generates captions and alt text for photos using a vision model.",
  translate: "Document translation. Translates English legal documents into Chinese with a human review step.",
};
const ZH = {
  audit: "智能合约安全审计：对 Solana 合约进行漏洞扫描与代码审计，输出审计报告",
  image: "图像识别服务：为照片生成中文描述和标签",
  translate: "法律文书翻译服务，提供中英互译与人工校对",
};

describe("tokenize", () => {
  it("lowercases, splits punctuation and capability tags, drops English stopwords, de-pluralises lightly", () => {
    assert.deepEqual(tokenize("The Audits of Solana-contracts; code.audit.solana!"), ["audit", "solana", "contract", "code", "audit", "solana"]);
    assert.deepEqual(tokenize("Vulnerabilities, analysis, class, status"), ["vulnerability", "analysis", "class", "status"]);
  });
  it("emits CJK characters plus overlapping bigrams and treats function characters as separators", () => {
    assert.deepEqual(tokenize("智能合约"), ["智", "智能", "能", "能合", "合", "合约", "约"]);
    assert.deepEqual(tokenize("审计的漏洞"), ["审", "审计", "计", "漏", "漏洞", "洞"]);
    assert.deepEqual(tokenize("合"), ["合"]);
  });
  it("handles mixed scripts, full-width forms and digits", () => {
    assert.deepEqual(tokenize("Solana合约v2"), ["solana", "合", "合约", "约", "v2"]);
    assert.deepEqual(tokenize("ＡＢＣ　审计"), ["abc", "审", "审计", "计"]);
  });
  it("returns nothing for empty, whitespace, punctuation-only and stopword-only input", () => {
    for (const t of ["", "   ", "!!! ... ---", "the of and", "的 了 和"]) assert.deepEqual(tokenize(t), [], JSON.stringify(t));
  });
});

describe("cosineSimilarity", () => {
  it("dense: identical = 1, orthogonal = 0, negative clamps to 0, zero vector = 0", () => {
    assert.equal(cosineSimilarity([1, 2, 3], [1, 2, 3]), 1);
    assert.equal(cosineSimilarity([1, 2, 3], [2, 4, 6]), 1);
    assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
    assert.equal(cosineSimilarity([1, 0], [-1, 0]), 0);
    assert.equal(cosineSimilarity([0, 0], [1, 1]), 0);
    assert.ok(Math.abs(cosineSimilarity([1, 1], [1, 0]) - Math.SQRT1_2) < 1e-9);
  });
  it("sparse maps behave the same way", () => {
    const a = new Map([["x", 1], ["y", 2]]);
    assert.equal(cosineSimilarity(a, new Map(a)), 1);
    assert.equal(cosineSimilarity(a, new Map([["z", 5]])), 0);
    assert.equal(cosineSimilarity(a, new Map()), 0);
  });
  it("rejects mixed kinds, length mismatches and non-finite values", () => {
    assert.throws(() => cosineSimilarity([1, 2], new Map([["a", 1]])), TypeError);
    assert.throws(() => cosineSimilarity([1, 2], [1, 2, 3]), RangeError);
    assert.throws(() => cosineSimilarity([1, Number.NaN], [1, 2]), RangeError);
    assert.throws(() => cosineSimilarity(new Map([["a", Infinity]]), new Map([["a", 1]])), RangeError);
  });
});

describe("extractProfileText", () => {
  it("includes display name, title, description, capability tags and formats; excludes ids, prices and wallet data", () => {
    const svc = { ...makeService({ serviceId: "svc-secret-id", price: "7.77", capabilities: ["code.audit.solana", "report.markdown"], outMime: ["text/markdown"] }), title: "Contract Audit", description: "Finds bugs" };
    const p = { ...makeProfile({ agentId: "agent-secret-id", services: [svc] }), displayName: "Auditor Bot" };
    const t = extractProfileText(p, svc);
    for (const s of ["Auditor Bot", "Contract Audit", "Finds bugs", "code.audit.solana", "report.markdown", "application/json", "text/markdown", "http-json"]) assert.ok(t.includes(s), "missing " + s);
    for (const s of ["agent-secret-id", "svc-secret-id", "7.77", "USDC"]) assert.ok(!t.includes(s), "must not include " + s);
  });
  it("omits missing optional fields without leaving 'undefined' behind", () => {
    const svc = makeService();
    const t = extractProfileText(makeProfile({ agentId: "a", services: [svc] }), svc);
    assert.ok(!t.includes("undefined"));
    assert.ok(t.includes("code.audit.solana"));
  });
  it("works on the shipped example profile", () => {
    const p = loadExampleProfile();
    const t = extractProfileText(p, p.services[0]!);
    assert.ok(t.length > 20);
  });
});

describe("SemanticMatcher (TF-IDF + cosine): ranking", () => {
  const m = new SemanticMatcher();
  it("English: the relevant description ranks first, unrelated ones score 0", async () => {
    const r = await m.match({ queryText: "audit my Solana smart contract for security vulnerabilities", candidates: [cand("img", EN.imageCaption), cand("tr", EN.translate), cand("sol", EN.solAudit)] });
    assert.equal(r.matches[0]?.id, "sol");
    assert.ok((r.matches[0]?.similarity ?? 0) > 0.3);
    assert.deepEqual(r.matches.map((x) => x.rank), [1, 2, 3]);
    assert.deepEqual(r.matches.slice(1).map((x) => x.similarity), [0, 0]);
    assert.equal(r.embedderId, TFIDF_EMBEDDER_ID);
  });
  it("Chinese: the relevant description ranks first, unrelated ones score 0", async () => {
    const r = await m.match({ queryText: "帮我审计智能合约的漏洞", candidates: [cand("img", ZH.image), cand("tr", ZH.translate), cand("audit", ZH.audit)] });
    assert.equal(r.matches[0]?.id, "audit");
    assert.ok((r.matches[0]?.similarity ?? 0) > 0.2);
    assert.deepEqual(r.matches.slice(1).map((x) => x.similarity), [0, 0]);
  });
  it("Chinese: translation query picks the translation service", async () => {
    const r = await m.match({ queryText: "法律文书翻译", candidates: [cand("audit", ZH.audit), cand("tr", ZH.translate), cand("img", ZH.image)] });
    assert.equal(r.matches[0]?.id, "tr");
  });
  it("mixed English/Chinese text matches on both scripts", async () => {
    const r = await m.match({
      queryText: "Solana 合约审计 audit",
      candidates: [cand("img", EN.imageCaption + " " + ZH.image), cand("mixed", "Solana 智能合约审计 / smart contract audit service")],
    });
    assert.equal(r.matches[0]?.id, "mixed");
  });
  it("a more specific description beats a vaguer one that shares fewer terms", async () => {
    const r = await m.match({ queryText: "solana anchor reentrancy audit", candidates: [cand("vague", "general blockchain consulting and advice"), cand("specific", EN.solAudit), cand("partial", "audit of web applications")] });
    assert.deepEqual(r.matches.map((x) => x.id).slice(0, 2), ["specific", "partial"]);
  });
  it("idf: a rare shared term counts for more than a term that appears in every candidate", async () => {
    const r = await m.match({
      queryText: "common rare",
      candidates: [cand("x", "common"), cand("y", "rare"), cand("z", "common other"), cand("w", "common stuff")],
    });
    const sim = Object.fromEntries(r.matches.map((x) => [x.id, x.similarity]));
    assert.ok((sim["y"] as number) > (sim["x"] as number), JSON.stringify(sim));
    assert.equal(r.matches[0]?.id, "y");
  });
  it("is case, punctuation and plural insensitive", async () => {
    const r = await m.match({ queryText: "SMART-CONTRACTS!!", candidates: [cand("a", "smart contract")] });
    assert.equal(r.matches[0]?.similarity, 1);
  });
  it("is deterministic and independent of candidate input order except for ties", async () => {
    const cs = [cand("c", EN.translate), cand("a", EN.solAudit), cand("b", EN.imageCaption)];
    const req = { queryText: "solana contract audit", candidates: cs };
    const r1 = await m.match(req);
    const r2 = await m.match(req);
    assert.deepEqual(r1, r2);
    const r3 = await m.match({ ...req, candidates: [...cs].reverse() });
    assert.deepEqual(r3.matches.map((x) => x.id), r1.matches.map((x) => x.id));
  });
  it("ties are broken by id", async () => {
    const r = await m.match({ queryText: "audit", candidates: [cand("z", "audit"), cand("a", "audit"), cand("m", "audit")] });
    assert.deepEqual(r.matches.map((x) => x.id), ["a", "m", "z"]);
  });
  it("echoes agentId/serviceId on scores and rejections", async () => {
    const r = await m.match({ queryText: "audit", minSimilarity: 0.5, candidates: [{ id: "1", text: "audit", agentId: "ag1", serviceId: "s1" }, { id: "2", text: "cooking", agentId: "ag2", serviceId: "s2" }] });
    assert.equal(r.matches[0]?.agentId, "ag1");
    assert.equal(r.rejected[0]?.agentId, "ag2");
    assert.equal(r.rejected[0]?.serviceId, "s2");
  });
});

describe("SemanticMatcher: threshold filtering with auditable reasons", () => {
  const m = new SemanticMatcher();
  const req = (min?: number): SemanticMatchRequest => ({
    queryText: "audit my Solana smart contract for security vulnerabilities",
    candidates: [cand("sol", EN.solAudit), cand("img", EN.imageCaption), cand("tr", EN.translate)],
    ...(min !== undefined ? { minSimilarity: min } : {}),
  });
  it("candidates below minSimilarity are rejected with reason, similarity and detail; the rest are ranked", async () => {
    const r = await m.match(req(0.2));
    assert.deepEqual(r.matches.map((x) => x.id), ["sol"]);
    assert.deepEqual(r.rejected.map((x) => x.id), ["img", "tr"]);
    for (const x of r.rejected) {
      assert.deepEqual(x.reasons, ["below_min_similarity"]);
      assert.equal(x.similarity, 0);
      assert.match(x.detail ?? "", /similarity=0\.0000 < minSimilarity=0\.2/);
    }
    assert.equal(r.minSimilarity, 0.2);
  });
  it("matches and rejections partition the input exactly", async () => {
    const r = await m.match(req(0.2));
    assert.deepEqual([...r.matches.map((x) => x.id), ...r.rejected.map((x) => x.id)].sort(), ["img", "sol", "tr"]);
  });
  it("the boundary is inclusive: similarity == minSimilarity passes", async () => {
    const same = await m.match({ queryText: "audit", candidates: [cand("a", "audit")], minSimilarity: 1 });
    assert.deepEqual(same.matches.map((x) => x.id), ["a"]);
    const sim = (await m.match(req())).matches[0]!.similarity;
    assert.equal((await m.match(req(sim))).matches.length, 1);
    assert.equal((await m.match(req(Math.min(1, sim + 1e-6)))).matches.length, 0);
  });
  it("minSimilarity 0 keeps everything scorable; 1 keeps only identical-direction texts", async () => {
    assert.equal((await m.match(req(0))).matches.length, 3);
    assert.equal((await m.match(req(1))).matches.length, 0);
  });
  it("uses the matcher's default threshold when the request has none; the request value overrides it", async () => {
    const strict = new SemanticMatcher({ defaultMinSimilarity: 0.2 });
    assert.equal((await strict.match(req())).matches.length, 1);
    assert.equal((await strict.match(req(0))).matches.length, 3);
    assert.equal((await strict.match(req())).minSimilarity, 0.2);
  });
  it("invalid thresholds throw RangeError (request and constructor)", async () => {
    for (const bad of [-0.1, 1.0001, Number.NaN, Infinity, "0.5" as unknown as number]) {
      await assert.rejects(() => m.match(req(bad)), RangeError, String(bad));
      assert.throws(() => new SemanticMatcher({ defaultMinSimilarity: bad }), RangeError);
    }
  });
});

describe("SemanticMatcher: edge cases", () => {
  const m = new SemanticMatcher();
  it("identical texts -> exactly 1 (English, Chinese, mixed)", async () => {
    for (const t of [EN.solAudit, ZH.audit, "Solana 合约 audit 审计"]) {
      const r = await m.match({ queryText: t, candidates: [cand("x", t), cand("y", "something else entirely")] });
      assert.equal(r.matches[0]?.id, "x");
      assert.equal(r.matches[0]?.similarity, 1);
    }
  });
  it("disjoint texts -> exactly 0 (English and Chinese)", async () => {
    const e = await m.match({ queryText: "quantum chemistry simulation", candidates: [cand("x", "pizza delivery downtown")] });
    assert.equal(e.matches[0]?.similarity, 0);
    const z = await m.match({ queryText: "量子化学模拟", candidates: [cand("x", "披萨外卖配送")] });
    assert.equal(z.matches[0]?.similarity, 0);
  });
  it("similarities are always within [0, 1]", async () => {
    const r = await m.match({ queryText: EN.solAudit + ZH.audit, candidates: [cand("a", EN.solAudit), cand("b", ZH.audit), cand("c", EN.translate), cand("d", ZH.image)] });
    for (const x of [...r.matches, ...r.rejected]) assert.ok(x.similarity >= 0 && x.similarity <= 1);
  });
  it("empty or blank query: nothing is scored, every candidate is rejected with 'empty_query', embedder not called", async () => {
    let calls = 0;
    const spy: ITextEmbedder = { id: "spy", embed: (t) => { calls++; return new TfIdfEmbedder().embed(t); } };
    const sm = new SemanticMatcher({ embedder: spy });
    for (const q of ["", "   ", "\n\t"]) {
      const r = await sm.match({ queryText: q, candidates: [cand("a", "audit"), cand("b", "image")] });
      assert.deepEqual(r.matches, []);
      assert.deepEqual(r.rejected.map((x) => [x.id, x.reasons]), [["a", ["empty_query"]], ["b", ["empty_query"]]]);
    }
    assert.equal(calls, 0);
  });
  it("empty candidate text is rejected with 'empty_candidate_text', even at threshold 0, and does not disturb the others", async () => {
    const r = await m.match({ queryText: "audit", minSimilarity: 0, candidates: [cand("blank", "  "), cand("a", "audit"), cand("empty", "")] });
    assert.deepEqual(r.matches.map((x) => x.id), ["a"]);
    assert.deepEqual(r.rejected.map((x) => [x.id, x.reasons]), [["blank", ["empty_candidate_text"]], ["empty", ["empty_candidate_text"]]]);
  });
  it("empty corpus: empty result, no error, embedder not called", async () => {
    let calls = 0;
    const sm = new SemanticMatcher({ embedder: { id: "spy", embed: (t) => { calls++; return new TfIdfEmbedder().embed(t); } } });
    const r = await sm.match({ queryText: "audit", candidates: [] });
    assert.deepEqual([r.matches, r.rejected], [[], []]);
    assert.equal(calls, 0);
  });
  it("a query made only of stopwords/punctuation scores 0 for everyone (no crash, no NaN)", async () => {
    const r = await m.match({ queryText: "the of !!!", candidates: [cand("a", "audit")] });
    assert.equal(r.matches[0]?.similarity, 0);
  });
  it("duplicate candidate ids are an error", async () => {
    await assert.rejects(() => m.match({ queryText: "x", candidates: [cand("a", "x"), cand("a", "y")] }), /duplicate candidate id: a/);
  });
  it("a long text does not break scoring", async () => {
    const long = "audit ".repeat(20000);
    const r = await m.match({ queryText: "audit", candidates: [cand("a", long)] });
    assert.equal(r.matches[0]?.similarity, 1);
  });
});

/* ---------------- pluggable embedder ---------------- */

/** A stand-in for a local dense model: concept axes, so synonyms land on the same axis (TF-IDF cannot do this). */
const CONCEPTS: string[][] = [
  ["audit", "security", "vulnerability", "bug", "bugs", "exploit", "review", "check"],
  ["image", "photo", "picture", "caption", "vision"],
  ["translate", "translation", "chinese", "english", "language"],
];
class FakeDenseEmbedder implements ITextEmbedder {
  readonly id = "fake-dense-v1";
  batches: number[] = [];
  embed(texts: readonly string[]): TextVector[] {
    this.batches.push(texts.length);
    return texts.map((t) => {
      const toks = t.toLowerCase().split(/[^a-z]+/);
      const v = CONCEPTS.map((words) => toks.filter((w) => words.includes(w)).length);
      return v.every((x) => x === 0) ? [0.01, 0.01, 0.01] : v;
    });
  }
}

describe("pluggable ITextEmbedder", () => {
  it("a dense embedder replaces TF-IDF without changing the caller code (finds synonyms TF-IDF cannot)", async () => {
    const request: SemanticMatchRequest = {
      queryText: "check my program for bugs",
      candidates: [cand("img", "photo caption service"), cand("sec", "security vulnerability review"), cand("tr", "english to chinese translation")],
    };
    const lexical = await new SemanticMatcher().match(request);
    assert.deepEqual(lexical.matches.map((x) => x.similarity).filter((s) => s > 0), [], "no shared words, so TF-IDF sees nothing");
    const emb = new FakeDenseEmbedder();
    const dense = await new SemanticMatcher({ embedder: emb }).match(request);
    assert.equal(dense.embedderId, "fake-dense-v1");
    assert.equal(dense.matches[0]?.id, "sec");
    assert.ok((dense.matches[0]?.similarity ?? 0) > 0.9);
    assert.deepEqual(emb.batches, [4], "one batch: the query plus all candidates");
    assert.equal(dense.minSimilarity, 0);
  });
  it("thresholding and rejection auditing work identically with a dense embedder; async embedders are supported", async () => {
    const emb: ITextEmbedder = { id: "async-dense", embed: async (t) => new FakeDenseEmbedder().embed(t) };
    const r = await new SemanticMatcher({ embedder: emb }).match({
      queryText: "security audit",
      minSimilarity: 0.5,
      candidates: [cand("sec", "vulnerability review"), cand("img", "photo caption")],
    });
    assert.deepEqual(r.matches.map((x) => x.id), ["sec"]);
    assert.deepEqual(r.rejected.map((x) => [x.id, x.reasons]), [["img", ["below_min_similarity"]]]);
    assert.equal(r.embedderId, "async-dense");
  });
  it("a misbehaving embedder is detected (wrong vector count, mixed kinds, bad values)", async () => {
    const mk = (embed: ITextEmbedder["embed"]) => new SemanticMatcher({ embedder: { id: "bad", embed } });
    const req: SemanticMatchRequest = { queryText: "a", candidates: [cand("1", "b")] };
    await assert.rejects(() => mk(() => [[1]]).match(req), /returned 1 vectors for 2 texts/);
    await assert.rejects(() => mk(() => [[1], new Map([["a", 1]])]).match(req), TypeError);
    await assert.rejects(() => mk(() => [[1], [Number.NaN]]).match(req), RangeError);
    await assert.rejects(() => mk(() => [[1, 2], [1]]).match(req), RangeError);
  });
});

/* ---------------- TwoLayerMatchingEngine integration ---------------- */

const balanced: ScoringOptions = { weights: { price: 1, latency: 1, historicalQuality: 1 } };
const svcWith = (title: string, description: string, o: Parameters<typeof makeService>[0]) => ({ ...makeService(o), title, description });

const solAuditor = makeProfile({
  agentId: "sol-auditor",
  services: [svcWith("Solana contract auditor", "Audits Solana smart contracts and Anchor programs for security vulnerabilities", { price: "0.60", p95: 40_000 })],
  verified: metrics(60, 0.93, 0.03),
});
const evmAuditor = makeProfile({
  agentId: "evm-auditor",
  services: [svcWith("EVM auditor", "Security review of Ethereum Solidity contracts", { price: "0.35", p95: 25_000 })],
  verified: metrics(60, 0.93, 0.03),
});
const linter = makeProfile({
  agentId: "linter",
  services: [svcWith("Style linter", "Fast code style linter for JavaScript and Python projects", { price: "0.05", p95: 2_000 })],
  verified: metrics(60, 0.93, 0.03),
});
const wrongCap = makeProfile({ agentId: "wrongcap", services: [svcWith("Translator", "Solana smart contract security vulnerability audit translation", { capabilities: ["translate.en.zh"] })] });
const pool = [linter, evmAuditor, solAuditor, wrongCap];
const QUERY = "audit Solana smart contract security vulnerabilities";

function throwingMatcher(): ISemanticMatcher & { calls: number } {
  const o = { calls: 0, match: async (): Promise<SemanticMatchResult> => { o.calls++; throw new Error("Layer 3 must not run"); } };
  return o;
}

describe("TwoLayerMatchingEngine: Layer 3 is disabled by default", () => {
  const spy = throwingMatcher();
  const engine = new TwoLayerMatchingEngine({ now: fixedNow, semanticMatcher: spy });

  it("omitting semantic options, or enabled false/undefined/non-true, never calls the semantic matcher and returns the exact Layer 1 + 2 result", async () => {
    const baseline = await engine.match(reqs(), pool, balanced);
    assert.equal("semantic" in baseline, false);
    assert.deepEqual(Object.keys(baseline).sort(), ["functional", "price"]);
    for (const so of [undefined, {}, { enabled: false, queryText: QUERY }, { enabled: undefined, queryText: QUERY }, { queryText: QUERY }, { enabled: "true" as unknown as boolean, queryText: QUERY }, { enabled: 1 as unknown as boolean, queryText: QUERY }]) {
      const res = await engine.match(reqs(), pool, balanced, [], so);
      assert.deepEqual(res, baseline, JSON.stringify(so));
    }
    assert.equal(spy.calls, 0);
  });

  it("the disabled result equals composing Layer 1 and Layer 2 directly (no semantic influence, limit still applies in Layer 2)", async () => {
    const lim: ScoringOptions = { ...balanced, limit: 2 };
    const res = await engine.match(reqs(), pool, lim, [], { enabled: false, queryText: QUERY, minSimilarity: 0.99 });
    const l1 = new FunctionalMatcher({ now: fixedNow }).matchSync(reqs(), pool);
    const l2 = new PriceMatcher({ now: fixedNow }).rankSync(l1.eligible, [], lim);
    assert.deepEqual(res.functional, l1);
    assert.deepEqual(res.price, l2);
    assert.equal(res.price.ranked.length, 2);
    assert.equal(spy.calls, 0);
  });

  it("invalid semantic settings are ignored (not validated) while Layer 3 is off", async () => {
    const res = await engine.match(reqs(), pool, balanced, [], { enabled: false, queryText: "", minSimilarity: 7, semanticWeight: -1, rerank: "bogus" as never });
    assert.equal(res.price.ranked.length, 3);
  });
});

describe("TwoLayerMatchingEngine: Layer 3 explicitly enabled", () => {
  const engine = new TwoLayerMatchingEngine({ now: fixedNow });
  const on = (extra = {}) => ({ enabled: true, queryText: QUERY, ...extra });

  it("runs after Layers 1 and 2: Layer-1 rejects never reappear, and Layer 1/2 outputs are unchanged by Layer 3", async () => {
    const off = await engine.match(reqs(), pool, balanced);
    const res = await engine.match(reqs(), pool, balanced, [], on());
    assert.deepEqual(res.functional, off.functional);
    assert.deepEqual(res.price, off.price);
    assert.ok(res.semantic);
    const all = [...res.semantic.ranked.map((r) => r.candidate.agentId), ...res.semantic.rejected.map((r) => r.agentId ?? "")].sort();
    assert.deepEqual(all, ["evm-auditor", "linter", "sol-auditor"]);
    assert.ok(!all.includes("wrongcap"), "wrongcap was rejected in Layer 1 and must not be rescued by text similarity");
    assert.ok(res.functional.rejected.some((r) => r.agentId === "wrongcap"));
  });

  it("Layer 2 alone prefers the cheap, fast, unrelated linter; the default blend promotes the relevant auditor", async () => {
    const off = await engine.match(reqs(), pool, balanced);
    assert.equal(off.price.ranked[0]?.candidate.agentId, "linter");
    const res = await engine.match(reqs(), pool, balanced, [], on({ semanticWeight: 0.7 }));
    const s = res.semantic!;
    assert.equal(s.ranked[0]?.candidate.agentId, "sol-auditor");
    assert.deepEqual(s.ranked.map((r) => r.rank), [1, 2, 3]);
    assert.equal(s.applied.rerank, "blend");
    assert.equal(s.applied.semanticWeight, 0.7);
  });

  it("attaches the semantic score, the untouched Layer-2 breakdown, the Layer-2 rank and the blended final score to every candidate", async () => {
    const w = 0.4;
    const res = await engine.match(reqs(), pool, balanced, [], on({ semanticWeight: w }));
    for (const r of res.semantic!.ranked) {
      const l2 = res.price.ranked.find((x) => x.candidate.agentId === r.candidate.agentId)!;
      assert.equal(r.layer2Rank, l2.rank);
      assert.deepEqual(r.price, l2.score);
      assert.ok(r.semantic.similarity >= 0 && r.semantic.similarity <= 1);
      assert.ok(Math.abs(r.finalScore - ((1 - w) * l2.score.total + w * r.semantic.similarity)) < 1e-12);
      assert.equal(r.semantic.agentId, r.candidate.agentId);
    }
    const scores = res.semantic!.ranked.map((r) => r.finalScore);
    assert.deepEqual([...scores].sort((a, b) => b - a), scores);
  });

  it("semantic_only orders purely by similarity", async () => {
    const res = await engine.match(reqs(), pool, balanced, [], on({ rerank: "semantic_only" }));
    const sims = res.semantic!.ranked.map((r) => r.semantic.similarity);
    assert.deepEqual([...sims].sort((a, b) => b - a), sims);
    assert.equal(res.semantic!.ranked[0]?.candidate.agentId, "sol-auditor");
    for (const r of res.semantic!.ranked) assert.equal(r.finalScore, r.semantic.similarity);
  });

  it("rerank none keeps Layer-2 order and only applies the threshold", async () => {
    const off = await engine.match(reqs(), pool, balanced);
    const all = await engine.match(reqs(), pool, balanced, [], on({ rerank: "none" }));
    assert.deepEqual(all.semantic!.ranked.map((r) => r.candidate.agentId), off.price.ranked.map((r) => r.candidate.agentId));
    for (const r of all.semantic!.ranked) assert.equal(r.finalScore, r.price.total);
  });

  it("semanticWeight 0 reproduces the Layer-2 order; weight 1 equals semantic_only order", async () => {
    const off = await engine.match(reqs(), pool, balanced);
    const w0 = await engine.match(reqs(), pool, balanced, [], on({ semanticWeight: 0 }));
    assert.deepEqual(w0.semantic!.ranked.map((r) => r.candidate.agentId), off.price.ranked.map((r) => r.candidate.agentId));
    const w1 = await engine.match(reqs(), pool, balanced, [], on({ semanticWeight: 1 }));
    const so = await engine.match(reqs(), pool, balanced, [], on({ rerank: "semantic_only" }));
    assert.deepEqual(w1.semantic!.ranked.map((r) => r.candidate.agentId), so.semantic!.ranked.map((r) => r.candidate.agentId));
  });

  it("minSimilarity removes weak matches from the final ranking and records auditable semantic rejections", async () => {
    const probe = await engine.match(reqs(), pool, balanced, [], on());
    const sim = (id: string) => probe.semantic!.ranked.find((r) => r.candidate.agentId === id)!.semantic.similarity;
    assert.ok(sim("sol-auditor") > sim("evm-auditor") && sim("evm-auditor") > sim("linter"), "fixture sanity: sol > evm > linter");
    const cut = (sim("evm-auditor") + sim("linter")) / 2;
    const res = await engine.match(reqs(), pool, balanced, [], on({ minSimilarity: cut }));
    const s = res.semantic!;
    assert.deepEqual(s.ranked.map((r) => r.candidate.agentId).sort(), ["evm-auditor", "sol-auditor"]);
    assert.equal(s.rejected.length, 1);
    const rej = s.rejected[0]!;
    assert.equal(rej.agentId, "linter");
    assert.equal(rej.serviceId, "audit");
    assert.deepEqual(rej.reasons, ["below_min_similarity"]);
    assert.equal(rej.similarity, sim("linter"));
    assert.match(rej.detail ?? "", /< minSimilarity=/);
    assert.equal(s.applied.minSimilarity, cut);
    // Layer 2 still lists all three (it is not rewritten); Layer 1 rejections are untouched
    assert.equal(res.price.ranked.length, 3);
    assert.ok(!res.functional.rejected.some((r) => r.agentId === "linter"));
  });

  it("a threshold above every similarity empties the final ranking but keeps the audit trail", async () => {
    const res = await engine.match(reqs(), pool, balanced, [], on({ minSimilarity: 1 }));
    assert.deepEqual(res.semantic!.ranked, []);
    assert.equal(res.semantic!.rejected.length, 3);
  });

  it("ScoringOptions.limit is applied after Layer 3, so Layer 2 cannot cut off the best semantic match", async () => {
    const lim: ScoringOptions = { ...balanced, limit: 1 };
    const off = await engine.match(reqs(), pool, lim);
    assert.equal(off.price.ranked.length, 1);
    assert.equal(off.price.ranked[0]?.candidate.agentId, "linter");
    const res = await engine.match(reqs(), pool, lim, [], on({ rerank: "semantic_only" }));
    assert.equal(res.price.ranked.length, 3, "Layer 2 is not truncated when Layer 3 is on");
    assert.deepEqual(res.semantic!.ranked.map((r) => r.candidate.agentId), ["sol-auditor"]);
  });

  it("live-quote budget elimination still happens before Layer 3", async () => {
    const quotes = [{ agentId: "sol-auditor", serviceId: "audit", quotedPriceUsdc: "5.00" }];
    const res = await engine.match(reqs(), pool, balanced, quotes, on({ rerank: "semantic_only" }));
    assert.ok(res.semantic!.ranked.every((r) => r.candidate.agentId !== "sol-auditor"));
    assert.ok(res.semantic!.rejected.every((r) => r.agentId !== "sol-auditor"));
    assert.ok(res.functional.rejected.some((r) => r.agentId === "sol-auditor" && r.reasons.includes("over_budget")));
  });

  it("works with a Chinese demand text against Chinese service descriptions", async () => {
    const zhAudit = makeProfile({ agentId: "zh-audit", services: [svcWith("合约审计", "智能合约安全审计，漏洞扫描", { price: "0.50" })] });
    const zhImage = makeProfile({ agentId: "zh-image", services: [svcWith("图像标注", "为照片生成中文描述", { price: "0.10", p95: 3_000 })] });
    const res = await engine.match(reqs(), [zhImage, zhAudit], balanced, [], { enabled: true, queryText: "智能合约漏洞审计", rerank: "semantic_only" });
    assert.equal(res.semantic!.ranked[0]?.candidate.agentId, "zh-audit");
    assert.ok(res.semantic!.ranked[0]!.semantic.similarity > res.semantic!.ranked[1]!.semantic.similarity);
  });

  it("is deterministic", async () => {
    const a = await engine.match(reqs(), pool, balanced, [], on({ minSimilarity: 0.05 }));
    const b = await engine.match(reqs(), pool, balanced, [], on({ minSimilarity: 0.05 }));
    assert.deepEqual(a, b);
  });

  it("enabled with invalid settings fails loudly with RangeError before anything is ranked", async () => {
    const bad: Array<Record<string, unknown>> = [
      { queryText: "" },
      { queryText: "   " },
      { queryText: undefined },
      { minSimilarity: -0.01 },
      { minSimilarity: 1.5 },
      { minSimilarity: Number.NaN },
      { semanticWeight: 1.01 },
      { semanticWeight: -0.1 },
      { rerank: "bogus" },
    ];
    for (const b of bad) {
      await assert.rejects(() => engine.match(reqs(), pool, balanced, [], { enabled: true, queryText: QUERY, ...b } as never), RangeError, JSON.stringify(b));
    }
  });

  it("passes the extracted service text (title, description, tags) and the demand text to the injected matcher", async () => {
    const seen: SemanticMatchRequest[] = [];
    const matcher: ISemanticMatcher = { match: async (r) => { seen.push(r); return new SemanticMatcher().match(r); } };
    const e = new TwoLayerMatchingEngine({ now: fixedNow, semanticMatcher: matcher });
    await e.match(reqs(), pool, balanced, [], on({ minSimilarity: 0.1 }));
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.queryText, QUERY);
    assert.equal(seen[0]?.minSimilarity, 0.1);
    assert.equal(seen[0]?.candidates.length, 3);
    const t = seen[0]!.candidates.find((c) => c.agentId === "sol-auditor")!.text;
    assert.ok(t.includes("Audits Solana smart contracts") && t.includes("Solana contract auditor") && t.includes("code.audit.solana"));
  });

  it("a custom dense embedder plugs into the engine without any other change", async () => {
    const emb = new FakeDenseEmbedder();
    const e = new TwoLayerMatchingEngine({ now: fixedNow, semanticMatcher: new SemanticMatcher({ embedder: emb }) });
    const mk = (id: string, desc: string, price: string, p95: number) => makeProfile({ agentId: id, services: [svcWith("svc", desc, { price, p95 })], verified: metrics(60, 0.9, 0.03) });
    const cheapImage = mk("img", "photo caption vision", "0.05", 2_000);
    const reviewer = mk("rev", "security vulnerability review", "0.60", 40_000);
    // "check my program for bugs" shares no word with "security vulnerability review": only a dense model connects them
    const res = await e.match(reqs(), [cheapImage, reviewer], balanced, [], { enabled: true, queryText: "check my program for bugs", rerank: "semantic_only", minSimilarity: 0.5 });
    assert.equal(res.semantic!.applied.embedderId, "fake-dense-v1");
    assert.deepEqual(res.semantic!.ranked.map((r) => r.candidate.agentId), ["rev"]);
    assert.deepEqual(res.semantic!.rejected.map((r) => r.agentId), ["img"]);
    const lexical = await new TwoLayerMatchingEngine({ now: fixedNow }).match(reqs(), [cheapImage, reviewer], balanced, [], { enabled: true, queryText: "check my program for bugs", rerank: "semantic_only", minSimilarity: 0.5 });
    assert.deepEqual(lexical.semantic!.ranked, [], "TF-IDF cannot connect them");
    assert.equal(emb.batches.length, 1);
  });
});
