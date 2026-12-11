/**
 * Layer 2 — PriceMatcher (implements IPriceMatcher) and TwoLayerMatchingEngine
 * (implements ITwoLayerMatchingEngine).
 *
 * Scoring (all components normalised to 0..1, higher is better; total = sum(weight_i * normalized_i)):
 *  - price:   min(effectivePrice) / effectivePrice over the candidate set (ratio form; a lone candidate scores 1).
 *             effective price = a still-valid quote for (agent, service) if supplied, else the static
 *             best-case price. A quote that has expired relative to the injected clock is ignored and the
 *             breakdown says so. NOTE: quotes and best-case prices are not like-for-like; the note records which was used.
 *  - latency: min(p95) / p95. p95 is the measured value when it has samples (sampleSize > 0), else the declared value
 *             (latencyBasis says which). Self-reported measured latency is used as-is; its source is not weighted here.
 *  - quality: q = completionRate * (1 - disputeRate), then shrunk towards a prior for thin history:
 *             w = min(1, jobCount / minVerifiedJobsForFullWeight); normalized = w*q + (1-w)*prior.
 *             qualitySource "verified_only" (default): only profile.historicalQuality.verified counts; with no
 *             verified jobs the score is the prior (qualityBasis "prior"). Self-reported data is NEVER used.
 *             qualitySource "verified_then_self_reported_discounted": if there are no verified jobs, self-reported
 *             metrics are used with their evidence weight halved (qualityBasis "self_reported_discounted").
 *             Verified metrics are taken from the profile as given; this module does not re-verify them.
 * Ties on total are broken by lower effective price, then agentId, then serviceId (deterministic).
 * Layer 3 (optional semantic similarity) is wired in TwoLayerMatchingEngine only; disabled unless semanticOptions.enabled === true.
 * Local-only: no I/O, no network, no keys.
 */
import type {
  AgentCapabilityProfile,
  EligibleCandidate,
  FunctionalMatchResult,
  IPriceMatcher,
  ISemanticMatcher,
  ITwoLayerMatchingEngine,
  PriceMatchResult,
  PriceQuoteInput,
  QualityMetrics,
  RankedCandidate,
  RejectedCandidate,
  ScoreBreakdown,
  ScoreComponent,
  ScoringOptions,
  ScoringWeights,
  SemanticLayerOptions,
  SemanticLayerResult,
  SemanticRankedCandidate,
  SemanticRejectedCandidate,
  SemanticRerankMode,
  TaskRequirements,
  TwoLayerMatchResult,
} from "../interfaces/matching.js";
import { cmpDecimal, toNumber } from "./decimal.js";
import { FunctionalMatcher, type FunctionalMatcherOptions } from "./functional-matcher.js";
import { SemanticMatcher, assertUnitInterval, extractProfileText } from "./semantic-matcher.js";

export const ALGORITHM_ID = "acr-price-matcher/v0.1: price=min/p, latency=min(p95)/p95, quality=shrunk(completion*(1-dispute))";
export const DEFAULT_MIN_VERIFIED_JOBS = 10;
export const DEFAULT_COLD_START_PRIOR = 0.5;
/** Evidence-weight multiplier applied to self-reported quality when it is allowed at all. */
export const SELF_REPORTED_DISCOUNT = 0.5;

export function normalizeWeights(w: ScoringWeights): ScoringWeights {
  const vals = [w.price, w.latency, w.historicalQuality];
  if (vals.some((v) => !Number.isFinite(v) || v < 0)) throw new RangeError("weights must be finite and non-negative");
  const sum = vals.reduce((a, b) => a + b, 0);
  if (sum <= 0) throw new RangeError("at least one weight must be positive");
  return { price: w.price / sum, latency: w.latency / sum, historicalQuality: w.historicalQuality / sum };
}

function key(agentId: string, serviceId: string): string {
  return agentId + "\u0000" + serviceId;
}

function ratio(best: number, v: number): number {
  if (v <= 0) return best <= 0 ? 1 : 0;
  return Math.min(1, Math.max(0, best / v));
}

function baseQuality(m: QualityMetrics): number {
  return Math.min(1, Math.max(0, m.completionRate * (1 - m.disputeRate)));
}

interface Prepared {
  c: EligibleCandidate;
  priceStr: string;
  priceNum: number;
  priceNote: string;
  latencyMs: number;
  latencyBasis: "measured" | "declared";
}

export interface PriceMatcherOptions extends FunctionalMatcherOptions {}

export class PriceMatcher implements IPriceMatcher {
  private readonly now: () => Date;

  constructor(options: PriceMatcherOptions = {}) {
    this.now = options.now ?? (() => new Date());
  }

  async rank(
    eligible: readonly EligibleCandidate[],
    quotes: readonly PriceQuoteInput[],
    options: ScoringOptions,
  ): Promise<PriceMatchResult> {
    return this.rankSync(eligible, quotes, options);
  }

  rankSync(eligible: readonly EligibleCandidate[], quotes: readonly PriceQuoteInput[], options: ScoringOptions): PriceMatchResult {
    const weights = normalizeWeights(options.weights);
    const nowMs = this.now().getTime();
    const quoteByKey = new Map<string, PriceQuoteInput>();
    for (const q of quotes) quoteByKey.set(key(q.agentId, q.serviceId), q);

    const prepared: Prepared[] = eligible.map((c) => {
      const q = quoteByKey.get(key(c.agentId, c.serviceId));
      let priceStr = c.bestCasePriceUsdc;
      let priceNote = "static best-case price";
      if (q?.quotedPriceUsdc !== undefined) {
        const expired = q.quoteExpiresAt !== undefined && Date.parse(q.quoteExpiresAt) <= nowMs;
        if (expired) {
          priceNote = "quote " + (q.quoteId ?? "?") + " expired at " + q.quoteExpiresAt + "; used static best-case price";
        } else {
          priceStr = q.quotedPriceUsdc;
          priceNote = "dynamic quote " + (q.quoteId ?? "(no id)");
        }
      }
      const m = c.service.latency.measured;
      const useMeasured = m !== undefined && m.sampleSize > 0;
      return {
        c,
        priceStr,
        priceNum: toNumber(priceStr),
        priceNote,
        latencyMs: useMeasured ? m.p95Ms : c.service.latency.declared.p95Ms,
        latencyBasis: useMeasured ? "measured" : "declared",
      };
    });

    const minPrice = prepared.length ? Math.min(...prepared.map((p) => p.priceNum)) : 0;
    const minLatency = prepared.length ? Math.min(...prepared.map((p) => p.latencyMs)) : 0;
    const minJobs = options.minVerifiedJobsForFullWeight ?? DEFAULT_MIN_VERIFIED_JOBS;
    const prior = options.coldStartQualityPrior ?? DEFAULT_COLD_START_PRIOR;
    if (minJobs <= 0 || prior < 0 || prior > 1) throw new RangeError("invalid minVerifiedJobsForFullWeight or coldStartQualityPrior");
    const source = options.qualitySource ?? "verified_only";

    const scored = prepared.map((p) => {
      const price = comp(p.priceNum, ratio(minPrice, p.priceNum), weights.price, p.priceNote + "; min/p");
      const latency = comp(p.latencyMs, ratio(minLatency, p.latencyMs), weights.latency, p.latencyBasis + " p95; min/p95");

      const hq = p.c.profile.historicalQuality;
      let qualityBasis: ScoreBreakdown["qualityBasis"] = "prior";
      let q = prior;
      let qNote = "no usable history; cold-start prior " + prior;
      let raw: number | null = null;
      if (hq.verified !== null && hq.verified.jobCount > 0) {
        const w = Math.min(1, hq.verified.jobCount / minJobs);
        raw = baseQuality(hq.verified);
        q = w * raw + (1 - w) * prior;
        qualityBasis = "verified";
        qNote = "verified: completion*(1-dispute)=" + raw.toFixed(4) + ", jobs=" + hq.verified.jobCount + ", evidence weight=" + w.toFixed(4);
      } else if (source === "verified_then_self_reported_discounted" && hq.selfReported.jobCount > 0) {
        const w = Math.min(1, hq.selfReported.jobCount / minJobs) * SELF_REPORTED_DISCOUNT;
        raw = baseQuality(hq.selfReported);
        q = w * raw + (1 - w) * prior;
        qualityBasis = "self_reported_discounted";
        qNote = "self-reported (discounted): completion*(1-dispute)=" + raw.toFixed(4) + ", jobs=" + hq.selfReported.jobCount + ", evidence weight=" + w.toFixed(4);
      }
      const quality = comp(raw, q, weights.historicalQuality, qNote);
      const total = price.contribution + latency.contribution + quality.contribution;
      const score: ScoreBreakdown = {
        price,
        latency,
        historicalQuality: quality,
        total,
        qualityBasis,
        latencyBasis: p.latencyBasis,
        effectivePriceUsdc: p.priceStr,
      };
      return { c: p.c, score };
    });

    scored.sort((a, b) => {
      if (b.score.total !== a.score.total) return b.score.total - a.score.total;
      const pc = cmpDecimal(a.score.effectivePriceUsdc, b.score.effectivePriceUsdc);
      if (pc !== 0) return pc;
      if (a.c.agentId !== b.c.agentId) return a.c.agentId < b.c.agentId ? -1 : 1;
      return a.c.serviceId < b.c.serviceId ? -1 : a.c.serviceId > b.c.serviceId ? 1 : 0;
    });

    const limited = options.limit !== undefined ? scored.slice(0, options.limit) : scored;
    const ranked: RankedCandidate[] = limited.map((s, i) => ({ rank: i + 1, candidate: s.c, score: s.score }));
    return { ranked, appliedWeights: weights, algorithm: ALGORITHM_ID, generatedAt: this.now().toISOString() };
  }
}

function comp(raw: number | null, normalized: number, weight: number, note: string): ScoreComponent {
  return { raw, normalized, weight, contribution: normalized * weight, note };
}

export interface TwoLayerEngineOptions extends FunctionalMatcherOptions {
  /** Layer 3 implementation. Only used when a call enables it; defaults to the built-in TF-IDF + cosine SemanticMatcher. */
  semanticMatcher?: ISemanticMatcher;
}

export const DEFAULT_SEMANTIC_WEIGHT = 0.3;

export class TwoLayerMatchingEngine implements ITwoLayerMatchingEngine {
  private readonly functional: FunctionalMatcher;
  private readonly price: PriceMatcher;
  private readonly now: () => Date;
  private readonly semantic: ISemanticMatcher;

  constructor(options: TwoLayerEngineOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.functional = new FunctionalMatcher({ now: this.now });
    this.price = new PriceMatcher({ now: this.now });
    this.semantic = options.semanticMatcher ?? new SemanticMatcher();
  }

  /**
   * filter (Layer 1) -> budget re-check against live quotes -> rank (Layer 2) -> [optional] semantic filter/re-rank (Layer 3).
   * 'quotes' is an optional 4th parameter (compatible with ITwoLayerMatchingEngine): a still-valid quote
   * above the buyer's budget cap eliminates the candidate (over_budget), because Layer 1 can only see static prices.
   *
   * Layer 3 runs only when semanticOptions.enabled === true. Otherwise it is skipped completely: the semantic matcher is
   * never called and the returned object has no 'semantic' key, i.e. it is identical to the two-layer result.
   * When enabled, ScoringOptions.limit is applied AFTER Layer 3 (so Layer 2 cannot cut off a semantically good candidate);
   * result.price then lists every Layer-2 survivor and result.semantic.ranked is the final, limited ordering.
   */
  async match(
    requirements: TaskRequirements,
    candidates: readonly AgentCapabilityProfile[],
    options: ScoringOptions,
    quotes: readonly PriceQuoteInput[] = [],
    semanticOptions?: SemanticLayerOptions,
  ): Promise<TwoLayerMatchResult> {
    const semanticOn = semanticOptions?.enabled === true;
    const layer3 = semanticOn ? validateSemanticOptions(semanticOptions as SemanticLayerOptions) : undefined;

    const layer1 = this.functional.matchSync(requirements, candidates);
    const nowMs = this.now().getTime();
    const quoteByKey = new Map<string, PriceQuoteInput>();
    for (const q of quotes) quoteByKey.set(key(q.agentId, q.serviceId), q);

    const eligible: EligibleCandidate[] = [];
    const rejected: RejectedCandidate[] = [...layer1.rejected];
    for (const c of layer1.eligible) {
      const q = quoteByKey.get(key(c.agentId, c.serviceId));
      const live = q?.quotedPriceUsdc !== undefined && (q.quoteExpiresAt === undefined || Date.parse(q.quoteExpiresAt) > nowMs);
      if (live && q?.quotedPriceUsdc !== undefined && cmpDecimal(q.quotedPriceUsdc, requirements.budgetCapUsdc) > 0) {
        rejected.push({
          agentId: c.agentId,
          serviceId: c.serviceId,
          reasons: ["over_budget"],
          detail: "quote " + (q.quoteId ?? "(no id)") + " price=" + q.quotedPriceUsdc + " budget_cap=" + requirements.budgetCapUsdc,
        });
      } else {
        eligible.push(c);
      }
    }
    const functional: FunctionalMatchResult = { eligible, rejected };
    if (layer3 === undefined) {
      const price = await this.price.rank(eligible, quotes, options);
      return { functional, price };
    }

    const price = await this.price.rank(eligible, quotes, { ...options, limit: undefined });
    const sem = await this.semantic.match({
      queryText: layer3.queryText,
      minSimilarity: layer3.minSimilarity,
      candidates: price.ranked.map((r, i) => ({
        id: String(i),
        text: extractProfileText(r.candidate.profile, r.candidate.service),
        agentId: r.candidate.agentId,
        serviceId: r.candidate.serviceId,
      })),
    });

    const entries = sem.matches.map((m) => {
      const l2 = price.ranked[Number(m.id)] as RankedCandidate;
      const finalScore =
        layer3.rerank === "none"
          ? l2.score.total
          : layer3.rerank === "semantic_only"
            ? m.similarity
            : (1 - layer3.semanticWeight) * l2.score.total + layer3.semanticWeight * m.similarity;
      return { l2, m, finalScore };
    });
    entries.sort((a, b) => {
      if (layer3.rerank === "none") return a.l2.rank - b.l2.rank;
      if (b.finalScore !== a.finalScore) return b.finalScore - a.finalScore;
      if (b.l2.score.total !== a.l2.score.total) return b.l2.score.total - a.l2.score.total;
      const pc = cmpDecimal(a.l2.score.effectivePriceUsdc, b.l2.score.effectivePriceUsdc);
      if (pc !== 0) return pc;
      if (a.l2.candidate.agentId !== b.l2.candidate.agentId) return a.l2.candidate.agentId < b.l2.candidate.agentId ? -1 : 1;
      return a.l2.candidate.serviceId < b.l2.candidate.serviceId ? -1 : a.l2.candidate.serviceId > b.l2.candidate.serviceId ? 1 : 0;
    });
    const limited = options.limit !== undefined ? entries.slice(0, options.limit) : entries;
    const ranked: SemanticRankedCandidate[] = limited.map((e, i) => ({
      rank: i + 1,
      candidate: e.l2.candidate,
      layer2Rank: e.l2.rank,
      price: e.l2.score,
      semantic: e.m,
      finalScore: e.finalScore,
    }));
    const semantic: SemanticLayerResult = {
      ranked,
      rejected: sem.rejected as SemanticRejectedCandidate[],
      applied: {
        minSimilarity: sem.minSimilarity,
        rerank: layer3.rerank,
        semanticWeight: layer3.semanticWeight,
        embedderId: sem.embedderId,
        algorithm: sem.algorithm,
      },
    };
    return { functional, price, semantic };
  }
}

interface ValidatedSemanticOptions {
  queryText: string;
  minSimilarity: number;
  rerank: SemanticRerankMode;
  semanticWeight: number;
}

function validateSemanticOptions(o: SemanticLayerOptions): ValidatedSemanticOptions {
  if (typeof o.queryText !== "string" || o.queryText.trim() === "") {
    throw new RangeError("semantic layer is enabled but queryText is missing or blank");
  }
  const rerank = o.rerank ?? "blend";
  if (rerank !== "none" && rerank !== "blend" && rerank !== "semantic_only") throw new RangeError("unknown semantic rerank mode: " + String(rerank));
  return {
    queryText: o.queryText,
    minSimilarity: assertUnitInterval(o.minSimilarity ?? 0, "minSimilarity"),
    rerank,
    semanticWeight: assertUnitInterval(o.semanticWeight ?? DEFAULT_SEMANTIC_WEIGHT, "semanticWeight"),
  };
}
