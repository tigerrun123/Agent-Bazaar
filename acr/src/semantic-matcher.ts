/**
 * Layer 3 — SemanticMatcher (implements ISemanticMatcher). OPTIONAL; the engine runs it only when explicitly enabled.
 *
 * Built-in default: TF-IDF + cosine similarity in pure TypeScript.
 *  - Zero dependencies, zero I/O, zero network, no randomness, no clock: same input -> same output.
 *  - Tokenizer: NFKC + lowercase. Latin/digit words are split on punctuation, lightly de-pluralised and stripped of
 *    common English stopwords. CJK (Han, Kana, Hangul) runs are emitted as characters plus overlapping bigrams, after
 *    removing a few high-frequency function characters. Traditional/Simplified Chinese are NOT unified.
 *  - Weighting: sublinear tf (1 + ln tf) times smoothed idf (ln((1 + N) / (1 + df)) + 1), N = query + candidate texts.
 *    The query takes part in the idf corpus, so terms that appear only in the query still count in its norm.
 *  - Similarity: cosine, clamped to [0, 1] and rounded to 12 decimals so identical texts give exactly 1 and texts with
 *    no shared term give exactly 0. Dense embedders may produce negative cosines; those are clamped to 0.
 *
 * Pluggable: pass any ITextEmbedder (e.g. a local sentence-transformers / ONNX model wrapper) to SemanticMatcher.
 * Lexical TF-IDF does not understand synonyms or translation (a Chinese query will not match an English description);
 * that is what a multilingual dense embedder is for.
 */
import type {
  AgentCapabilityProfile,
  AgentService,
  ISemanticMatcher,
  ITextEmbedder,
  SemanticMatchCandidate,
  SemanticMatchRequest,
  SemanticMatchResult,
  SemanticMatchScore,
  SemanticRejectedCandidate,
  TextVector,
} from "../interfaces/matching.js";

export const TFIDF_EMBEDDER_ID = "tfidf-cosine-v1";
export const SEMANTIC_ALGORITHM_ID = "acr-semantic-matcher/v0.1: embed -> cosine in [0,1] -> threshold (similarity >= minSimilarity)";

const STOPWORDS: ReadonlySet<string> = new Set(
  (
    "a an and are as at be been but by can could do does for from had has have he her his how i if in into is it its may me my " +
    "no not of on or our she should so than that the their them then there these they this those to us was we were what when " +
    "where which who will with would you your"
  ).split(" "),
);
/** High-frequency CJK function characters; they act as separators so they do not form bigrams. */
const CJK_STOP: ReadonlySet<string> = new Set("的了和是在与及或等把被将对向从于也都就而并且但让给为以之其这那有".split(""));

function isCjk(cp: number): boolean {
  return (
    (cp >= 0x3040 && cp <= 0x30ff) || // Hiragana, Katakana
    (cp >= 0x3400 && cp <= 0x4dbf) || // CJK Extension A
    (cp >= 0x4e00 && cp <= 0x9fff) || // CJK Unified Ideographs
    (cp >= 0xac00 && cp <= 0xd7af) || // Hangul syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
    (cp >= 0x20000 && cp <= 0x2fa1f) // CJK Extensions B..F, supplement
  );
}

const WORD_CHAR = /[\p{L}\p{N}]/u;

function stem(w: string): string {
  if (w.length > 4 && w.endsWith("ies")) return w.slice(0, -3) + "y";
  if (w.length > 5 && w.endsWith("sses")) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") && !w.endsWith("us") && !w.endsWith("is")) return w.slice(0, -1);
  return w;
}

/** Deterministic tokenizer for mixed English / CJK text. Exposed for tests and for custom embedders. */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  let word = "";
  let cjk: string[] = [];
  const flushWord = (): void => {
    if (word === "") return;
    const w = stem(word);
    word = "";
    if (STOPWORDS.has(w)) return;
    if (w.length < 2 && !/\p{N}/u.test(w)) return;
    out.push(w);
  };
  const flushCjk = (): void => {
    for (let i = 0; i < cjk.length; i++) {
      out.push(cjk[i] as string);
      if (i + 1 < cjk.length) out.push((cjk[i] as string) + (cjk[i + 1] as string));
    }
    cjk = [];
  };
  for (const ch of text.normalize("NFKC").toLowerCase()) {
    const cp = ch.codePointAt(0) as number;
    if (CJK_STOP.has(ch)) {
      flushWord();
      flushCjk();
    } else if (isCjk(cp)) {
      flushWord();
      cjk.push(ch);
    } else if (WORD_CHAR.test(ch)) {
      flushCjk();
      word += ch;
    } else {
      flushWord();
      flushCjk();
    }
  }
  flushWord();
  flushCjk();
  return out;
}

/** Default embedder: sparse TF-IDF vectors fitted on the batch (query + candidate texts). */
export class TfIdfEmbedder implements ITextEmbedder {
  readonly id = TFIDF_EMBEDDER_ID;

  embed(texts: readonly string[]): TextVector[] {
    const docs = texts.map((t) => {
      const tf = new Map<string, number>();
      for (const tok of tokenize(t)) tf.set(tok, (tf.get(tok) ?? 0) + 1);
      return tf;
    });
    const df = new Map<string, number>();
    for (const tf of docs) for (const term of tf.keys()) df.set(term, (df.get(term) ?? 0) + 1);
    const n = docs.length;
    return docs.map((tf) => {
      const v = new Map<string, number>();
      for (const [term, count] of tf) {
        const idf = Math.log((1 + n) / (1 + (df.get(term) ?? 0))) + 1;
        v.set(term, (1 + Math.log(count)) * idf);
      }
      return v;
    });
  }
}

function assertFiniteValues(values: Iterable<number>, what: string): void {
  for (const x of values) if (!Number.isFinite(x)) throw new RangeError(what + " contains a non-finite value");
}

/** Cosine similarity in [0, 1] (negatives clamped to 0; zero vectors -> 0; identical -> exactly 1). Throws on mixed kinds or length mismatch. */
export function cosineSimilarity(a: TextVector, b: TextVector): number {
  const aMap = !Array.isArray(a);
  const bMap = !Array.isArray(b);
  if (aMap !== bMap) throw new TypeError("cannot compare a dense vector with a sparse vector");
  let dot = 0;
  let na = 0;
  let nb = 0;
  if (aMap && bMap) {
    const ma = a as ReadonlyMap<string, number>;
    const mb = b as ReadonlyMap<string, number>;
    assertFiniteValues(ma.values(), "vector");
    assertFiniteValues(mb.values(), "vector");
    for (const x of ma.values()) na += x * x;
    for (const x of mb.values()) nb += x * x;
    const [small, large] = ma.size <= mb.size ? [ma, mb] : [mb, ma];
    for (const [k, x] of small) {
      const y = large.get(k);
      if (y !== undefined) dot += x * y;
    }
  } else {
    const da = a as readonly number[];
    const db = b as readonly number[];
    if (da.length !== db.length) throw new RangeError("dense vectors have different lengths (" + da.length + " vs " + db.length + ")");
    assertFiniteValues(da, "vector");
    assertFiniteValues(db, "vector");
    for (let i = 0; i < da.length; i++) {
      const x = da[i] as number;
      const y = db[i] as number;
      dot += x * y;
      na += x * x;
      nb += y * y;
    }
  }
  if (na === 0 || nb === 0) return 0;
  const c = dot / (Math.sqrt(na) * Math.sqrt(nb));
  return Math.min(1, Math.max(0, Math.round(c * 1e12) / 1e12));
}

/** Throws RangeError unless v is a finite number in [0, 1]. */
export function assertUnitInterval(v: unknown, name: string): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) throw new RangeError(name + " must be a finite number in [0, 1], got " + String(v));
  return v;
}

function join(parts: Array<string | undefined>): string {
  return parts.filter((p): p is string => typeof p === "string" && p.trim() !== "").join("\n");
}

/**
 * Searchable text for one (profile, service): display name, service title and description, capability tags,
 * and input/output MIME types and protocols. Prices, ids, wallet data and quality numbers are deliberately excluded.
 */
export function extractProfileText(profile: AgentCapabilityProfile, service: AgentService): string {
  return join([
    profile.displayName,
    service.title,
    service.description,
    service.capabilityTypes.join(" "),
    "input " + service.inputFormat.mimeTypes.join(" ") + (service.inputFormat.protocol ? " " + service.inputFormat.protocol : ""),
    "output " + service.outputFormat.mimeTypes.join(" ") + (service.outputFormat.protocol ? " " + service.outputFormat.protocol : ""),
  ]);
}

export interface SemanticMatcherOptions {
  /** Defaults to the built-in TfIdfEmbedder. */
  embedder?: ITextEmbedder;
  /** Default threshold when a request does not give one. Default 0. */
  defaultMinSimilarity?: number;
}

export class SemanticMatcher implements ISemanticMatcher {
  private readonly embedder: ITextEmbedder;
  private readonly defaultMin: number;

  constructor(options: SemanticMatcherOptions = {}) {
    this.embedder = options.embedder ?? new TfIdfEmbedder();
    this.defaultMin = assertUnitInterval(options.defaultMinSimilarity ?? 0, "defaultMinSimilarity");
  }

  get embedderId(): string {
    return this.embedder.id;
  }

  async match(request: SemanticMatchRequest): Promise<SemanticMatchResult> {
    const minSimilarity = assertUnitInterval(request.minSimilarity ?? this.defaultMin, "minSimilarity");
    const seen = new Set<string>();
    for (const c of request.candidates) {
      if (seen.has(c.id)) throw new RangeError("duplicate candidate id: " + c.id);
      seen.add(c.id);
    }
    const base = (c: SemanticMatchCandidate) => ({
      id: c.id,
      ...(c.agentId !== undefined ? { agentId: c.agentId } : {}),
      ...(c.serviceId !== undefined ? { serviceId: c.serviceId } : {}),
    });
    const result = (matches: SemanticMatchScore[], rejected: SemanticRejectedCandidate[]): SemanticMatchResult => ({
      matches,
      rejected,
      minSimilarity,
      embedderId: this.embedder.id,
      algorithm: SEMANTIC_ALGORITHM_ID,
    });

    if (request.queryText.trim() === "") {
      return result(
        [],
        request.candidates.map((c) => ({ ...base(c), similarity: 0, reasons: ["empty_query"], detail: "query text is empty; nothing to compare" })),
      );
    }

    const rejected: SemanticRejectedCandidate[] = [];
    const scorable: SemanticMatchCandidate[] = [];
    for (const c of request.candidates) {
      if (c.text.trim() === "") {
        rejected.push({ ...base(c), similarity: 0, reasons: ["empty_candidate_text"], detail: "candidate text is empty" });
      } else {
        scorable.push(c);
      }
    }
    if (scorable.length === 0) return result([], rejected);

    const vectors = await this.embedder.embed([request.queryText, ...scorable.map((c) => c.text)]);
    if (vectors.length !== scorable.length + 1) {
      throw new RangeError("embedder " + this.embedder.id + " returned " + vectors.length + " vectors for " + (scorable.length + 1) + " texts");
    }
    const q = vectors[0] as TextVector;
    const scored = scorable.map((c, i) => ({ c, similarity: cosineSimilarity(q, vectors[i + 1] as TextVector) }));
    const passed: Array<{ c: SemanticMatchCandidate; similarity: number }> = [];
    for (const s of scored) {
      if (s.similarity >= minSimilarity) {
        passed.push(s);
      } else {
        rejected.push({
          ...base(s.c),
          similarity: s.similarity,
          reasons: ["below_min_similarity"],
          detail: "similarity=" + s.similarity.toFixed(4) + " < minSimilarity=" + minSimilarity,
        });
      }
    }
    passed.sort((a, b) => (b.similarity !== a.similarity ? b.similarity - a.similarity : a.c.id < b.c.id ? -1 : a.c.id > b.c.id ? 1 : 0));
    const matches: SemanticMatchScore[] = passed.map((s, i) => ({ ...base(s.c), similarity: s.similarity, rank: i + 1 }));
    // keep rejections in input order for a stable audit trail
    const order = new Map(request.candidates.map((c, i) => [c.id, i] as const));
    rejected.sort((a, b) => (order.get(a.id) as number) - (order.get(b.id) as number));
    return result(matches, rejected);
  }
}
