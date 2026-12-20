import crypto from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createUserAccount } from "@/lib/auth";
import { loadConfig } from "@/lib/config/loader";
import { HARD_LIMITS } from "@/lib/config/schema";
import { getFeedPage } from "@/lib/feed/service";
import {
  claimNewBriefJob,
  planEditorialBriefs,
  reserveFirstPublicationSlotTx,
  runPipelineJob,
  type DiscoveryTopicCandidate,
} from "@/lib/pipeline";
import { MockAuthorProvider, MockReviewerProvider } from "@/lib/providers/mock";
import type {
  AuthorProvider,
  EditorialBrief,
  ReviewerProvider,
  ReviewVerdict,
  SourceEvidence,
} from "@/lib/providers/types";
import type { ArticleCategory, ArticlePayload } from "@/lib/schemas/article";
import { cleanupTestDb, resetTestDb } from "./helpers/db-reset";

const DAY_1 = "2026-12-19";
const DAY_1_NOW = new Date("2026-12-19T18:00:00Z"); // 10:00 America/Los_Angeles
const DAY_2 = "2026-12-20";
const DAY_2_NOW = new Date("2026-12-20T18:00:00Z");

const BENCHMARK_DISCOVERY_CANDIDATES: readonly DiscoveryTopicCandidate[] = [
  {
    id: "m6-disc-tokamak",
    domain: "energy_physics",
    title: "High-field HTS magnets in compact fusion tokamaks",
    objective: "Explain how higher toroidal magnetic fields scale confinement volume and stress limits",
    angle: "m6-bench-tokamak",
    sourceUrl: "https://arxiv.org/abs/2401.00001",
    sourceTitle: "arXiv Compact Tokamak Review",
  },
  {
    id: "m6-disc-jwst",
    domain: "astronomy",
    title: "Transmission spectroscopy of sub-Neptune atmospheres",
    objective: "Interpret how transit spectra separate water vapor from methane error bars",
    angle: "m6-bench-jwst",
    sourceUrl: "https://science.nasa.gov/mission/webb/",
    sourceTitle: "NASA Science JWST Overview",
  },
  {
    id: "m6-disc-crispr",
    domain: "biology",
    title: "Prime editing versus base editing precision trade-offs",
    objective: "Compare bystander edit risk and delivery payloads between base and prime editors",
    angle: "m6-bench-crispr",
    sourceUrl: "https://pubmed.ncbi.nlm.nih.gov/",
    sourceTitle: "PubMed Genome Editing Review",
  },
  {
    id: "m6-disc-solid-state",
    domain: "materials_science",
    title: "Dendrite suppression in solid-state lithium electrolytes",
    objective: "Analyze grain-boundary fracture mechanics in ceramic solid electrolytes",
    angle: "m6-bench-solid-state",
    sourceUrl: "https://arxiv.org/abs/2402.00002",
    sourceTitle: "arXiv Solid-State Battery Mechanics",
  },
  {
    id: "m6-disc-protein-design",
    domain: "biology",
    title: "Diffusion backbones for de novo enzyme catalysis",
    objective: "Explain how active-site scaffolding constrains generative protein folding models",
    angle: "m6-bench-protein",
    sourceUrl: "https://pubmed.ncbi.nlm.nih.gov/",
    sourceTitle: "PubMed De Novo Enzyme Design",
  },
];

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx] ?? 0;
}

/**
 * Deterministic mock author that delegates to `MockAuthorProvider` for normal
 * briefs, and injects controlled deterministic gate failures on specific brief
 * indices so the M6 benchmark measures real gate pass/reject rates.
 */
class BenchmarkMockAuthor implements AuthorProvider {
  public readonly id = "m6_benchmark_mock_author";
  public readonly isMock = true;
  private readonly base = new MockAuthorProvider();
  private readonly gateFailBriefIds: ReadonlySet<string>;

  constructor(gateFailBriefIds: Iterable<string>) {
    this.gateFailBriefIds = new Set(gateFailBriefIds);
  }

  async draftArticle(brief: EditorialBrief): Promise<ArticlePayload> {
    const draft = await this.base.draftArticle(brief);
    const conceptSlug = (brief.primary_concept ?? brief.domain).replace(/[^a-z0-9]+/gi, " ");
    const objective = brief.learning_objectives[0] ?? `Explore ${conceptSlug}`;
    const primarySource = brief.sources[0]!;
    // Deterministic per-brief unique vocabulary tokens so distinct concepts
    // remain well below the 0.75 near-duplicate Jaccard threshold.
    const digest = crypto.createHash("sha256").update(brief.brief_id, "utf8").digest("hex");
    const uniqueTokens = Array.from({ length: 12 }, (_, i) => `tok${digest.slice(i * 2, i * 2 + 4)}${i}`);

    const distinctDraft: ArticlePayload = {
      ...draft,
      title: `${conceptSlug} (${uniqueTokens[0]} ${uniqueTokens[1]}): ${objective.slice(0, 48)}`,
      slides: [
        {
          type: "hook",
          heading: `${conceptSlug} ${uniqueTokens[2]}`,
          body: `${objective}. ${brief.domain} scenario ${uniqueTokens[3]} ${uniqueTokens[4]} ${uniqueTokens[5]}.`,
          source_ids: [primarySource.id],
        },
        {
          type: "mechanism",
          heading: `${uniqueTokens[6]} ${conceptSlug}`,
          body: `${primarySource.excerpt} Analysis ${uniqueTokens[7]} ${uniqueTokens[8]} for ${conceptSlug}.`,
          source_ids: [primarySource.id],
        },
        {
          type: "example",
          heading: `${uniqueTokens[9]} ${brief.domain}`,
          body: `Worked case ${uniqueTokens[10]} ${brief.brief_id} illustrating ${conceptSlug} behavior.`,
          source_ids: [primarySource.id],
        },
        {
          type: "tradeoff",
          heading: `${uniqueTokens[11]} ${brief.angle}`,
          body: `Design envelope ${uniqueTokens[0]} ${uniqueTokens[11]} comparing ${conceptSlug} choices.`,
          source_ids: [primarySource.id],
        },
      ],
      takeaway: `${conceptSlug} ${uniqueTokens[5]} ${uniqueTokens[10]} summary for ${brief.domain}.`,
    };

    if (!this.gateFailBriefIds.has(brief.brief_id)) {
      return distinctDraft;
    }

    // Controlled deterministic gate failure: unverified/fabricated source citation
    // (consistently fails the deterministic gate across initial + repair attempts).
    return {
      ...distinctDraft,
      sources: [
        {
          id: "s1",
          url: "https://untrusted-fabricated.example.invalid/paper",
          title: "Fabricated Unverified Source",
          section: "Hallucinated Section",
          evidence_id: "ev-unverified-fabricated",
        },
      ],
    };
  }
}

/**
 * Deterministic independent mock reviewer that produces a reproducible score
 * distribution across the benchmark batch (approvals >= 85, borderline revision
 * band 80..84, and hard-fail reject) while strictly keeping `provider !== author`.
 */
class BenchmarkMockReviewer implements ReviewerProvider {
  public readonly id = "m6_benchmark_mock_reviewer";
  public readonly isMock = true;
  private readonly base = new MockReviewerProvider();
  private readonly observedScores: number[] = [];
  private readonly decisions: Array<ReviewVerdict["decision"]> = [];
  private callIndex = 0;

  // Deterministic score profile (mod 10) for valid drafts:
  // 8/10 approved (86..96), 1/10 borderline revise (82), 1/10 below threshold (78)
  private static readonly SCORE_DELTAS = [0, 3, -2, 5, 1, -4, 4, 2, -9, -13] as const;

  getMetrics() {
    const scores = [...this.observedScores];
    const sum = scores.reduce((acc, s) => acc + s, 0);
    return {
      count: scores.length,
      min: scores.length > 0 ? Math.min(...scores) : 0,
      median: percentile(scores, 50),
      mean: scores.length > 0 ? Number((sum / scores.length).toFixed(2)) : 0,
      p95: percentile(scores, 95),
      max: scores.length > 0 ? Math.max(...scores) : 0,
      scores,
      decisions: [...this.decisions],
    };
  }

  async reviewArticle(
    article: ArticlePayload,
    evidence: readonly SourceEvidence[],
  ): Promise<ReviewVerdict> {
    const baseVerdict = await this.base.reviewArticle(article, evidence);
    if (baseVerdict.hard_failures.length > 0) {
      this.observedScores.push(baseVerdict.total_score);
      this.decisions.push(baseVerdict.decision);
      return baseVerdict;
    }

    const delta =
      BenchmarkMockReviewer.SCORE_DELTAS[
        this.callIndex % BenchmarkMockReviewer.SCORE_DELTAS.length
      ] ?? 0;
    this.callIndex += 1;

    const total = Math.max(0, Math.min(100, baseVerdict.total_score + delta));
    const decision: ReviewVerdict["decision"] =
      total >= 85 ? "approve" : total >= 80 ? "revise" : "reject";

    const adjustedAccuracy = Math.max(0, Math.min(30, baseVerdict.scores.accuracy + delta));
    const remainder = total - (baseVerdict.total_score - baseVerdict.scores.accuracy + adjustedAccuracy);
    const adjustedClarity = Math.max(0, Math.min(15, baseVerdict.scores.clarity + remainder));

    const verdict: ReviewVerdict = {
      ...baseVerdict,
      provider: this.id,
      scores: {
        ...baseVerdict.scores,
        accuracy: adjustedAccuracy,
        clarity: adjustedClarity,
      },
      total_score: total,
      decision,
      issues:
        decision === "approve"
          ? []
          : [
              {
                slide_index: 1,
                claim: "Needs tighter quantitative grounding for benchmark calibration.",
                severity: decision === "reject" ? "high" : "medium",
                fix: "Cite explicit invariant bounds from verified evidence.",
              },
            ],
    };

    this.observedScores.push(verdict.total_score);
    this.decisions.push(verdict.decision);
    return verdict;
  }
}

describe("M6 Bounded Batch Benchmark & Cap Enforcement ($0 Paid Inference)", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupTestDb();
  });

  it("executes a bounded <=25/day simulated batch, measures reserve/gate/reviewer distributions, enforces caps, and verifies <500ms feed p95", async () => {
    // Hard constraint: zero live outbound network calls during mock benchmark
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("Outbound network call forbidden in M6 mock benchmark");
    });

    const config = loadConfig({
      XCURA_PAID_INFERENCE_BUDGET_USD: "0",
      XCURA_PAID_FALLBACK: "false",
    });
    expect(config.paid_inference_budget_usd).toBe(0);
    expect(config.paid_fallback).toBe(false);
    expect(config.daily_new_briefs_max).toBeLessThanOrEqual(HARD_LIMITS.MAX_DAILY_NEW_BRIEFS);
    expect(config.daily_first_publications_max).toBeLessThanOrEqual(
      HARD_LIMITS.MAX_DAILY_FIRST_PUBLICATIONS,
    );

    const db = await resetTestDb({ seedIfEmpty: true });

    // Record initial seeded reserve before batch
    const initialCountRes = await db.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM articles WHERE status = 'published'`,
    );
    const initialPublishedCount = Number(initialCountRes.rows[0]!.cnt);

    // 1. Plan Day 1 briefs (requesting 30 candidates to test 25/day cap enforcement)
    const day1Plan = await planEditorialBriefs(db, config, {
      now: DAY_1_NOW,
      maxBatchSize: 25,
      discoveryCandidates: BENCHMARK_DISCOVERY_CANDIDATES,
    });
    expect(day1Plan.generationDay).toBe(DAY_1);
    expect(day1Plan.planned.length).toBe(25);
    expect(day1Plan.remainingDailyCap).toBe(25);

    // Add 5 extra overflow candidates beyond the 25/day cap
    const extraConceptsRes = await db.query<{ id: string; domain: string; title: string }>(
      `SELECT id, domain, title FROM concepts ORDER BY id DESC LIMIT 5`,
    );
    const overflowBriefs = extraConceptsRes.rows.map((c, idx) => ({
      briefKey: `m6-overflow-day1-${idx}`,
      brief: {
        brief_id: `m6-overflow-day1-${idx}`,
        category: "cs_fundamentals" as ArticleCategory,
        domain: c.domain,
        primary_concept: c.id,
        related_concepts: [],
        format: "visual_explainer" as const,
        difficulty: 2,
        depth_level: 2,
        learning_objectives: [`Explain overflow invariant #${idx} for ${c.title}`],
        angle: `m6-overflow-angle-${idx}`,
        sources: [
          {
            id: "s1",
            url: "https://pages.cs.wisc.edu/~remzi/OSTEP/",
            title: "OSTEP",
            section: c.title,
            evidence_id: `ev-m6-overflow-${idx}`,
            excerpt: `Verified OSTEP invariant for ${c.title}.`,
          },
        ],
      } satisfies EditorialBrief,
    }));

    const day1Candidates = [
      ...day1Plan.planned.map((p) => ({ briefKey: p.briefKey, brief: p.brief })),
      ...overflowBriefs,
    ];
    expect(day1Candidates.length).toBe(30);

    // Attempt to claim all 30 on Day 1 -> exactly 25 granted, 5 rejected by daily brief cap
    const day1GrantedJobIds: string[] = [];
    const day1RejectedReasons: string[] = [];
    const day1BriefIdByJobId = new Map<string, string>();

    for (const candidate of day1Candidates) {
      const claim = await claimNewBriefJob(db, {
        briefKey: candidate.briefKey,
        brief: candidate.brief,
        generationDay: DAY_1,
        timezone: config.timezone,
        dailyCap: config.daily_new_briefs_max,
      });
      if (claim.granted && claim.jobId) {
        day1GrantedJobIds.push(claim.jobId);
        day1BriefIdByJobId.set(claim.jobId, candidate.brief.brief_id);
      } else {
        day1RejectedReasons.push(claim.reason ?? "unknown");
      }
    }

    expect(day1GrantedJobIds.length).toBe(25);
    expect(day1RejectedReasons.length).toBe(5);
    expect(day1RejectedReasons.every((r) => r === "daily_brief_cap_reached")).toBe(true);

    // 2. Run all 25 Day-1 jobs through the real deterministic gate + independent reviewer
    // Inject 3 controlled deterministic gate failures (indices 4, 12, 20 -> 12% gate reject rate)
    const gateFailBriefIds = new Set<string>([
      day1Candidates[4]!.brief.brief_id,
      day1Candidates[12]!.brief.brief_id,
      day1Candidates[20]!.brief.brief_id,
    ]);
    const author = new BenchmarkMockAuthor(gateFailBriefIds);
    const reviewer = new BenchmarkMockReviewer();

    let gatePassedCount = 0;
    let gateRejectedCount = 0;
    let publishedDay1Count = 0;
    let reviewerRejectedDay1Count = 0;

    for (const jobId of day1GrantedJobIds) {
      const result = await runPipelineJob(db, jobId, {
        author,
        reviewer,
        timezone: config.timezone,
        dailyFirstPublicationsCap: config.daily_first_publications_max,
        now: DAY_1_NOW,
      });

      const briefId = day1BriefIdByJobId.get(jobId)!;
      if (gateFailBriefIds.has(briefId)) {
        gateRejectedCount += 1;
        expect(result.status).toBe("rejected");
        expect(result.errors.some((e) => e.includes("Unverified") || e.includes("source"))).toBe(
          true,
        );
      } else {
        // Verify deterministic gate actually passed (any rejection here must be from reviewer)
        const jobRowRes = await db.query<{ artifact: { gate?: { passed?: boolean; errors?: string[] } } | null }>(
          `SELECT artifact FROM jobs WHERE id = $1`,
          [jobId],
        );
        const gateInfo = jobRowRes.rows[0]?.artifact?.gate;
        expect(gateInfo?.passed, `Gate failed for ${briefId}: ${JSON.stringify(result.errors)}`).toBe(
          true,
        );
        gatePassedCount += 1;
        if (result.status === "published") {
          publishedDay1Count += 1;
        } else {
          reviewerRejectedDay1Count += 1;
        }
      }
    }

    // Gate pass / reject rate assertions
    const gateTotal = gatePassedCount + gateRejectedCount;
    const gatePassRate = gatePassedCount / gateTotal;
    const gateRejectRate = gateRejectedCount / gateTotal;
    expect(gateTotal).toBe(25);
    expect(gatePassedCount).toBe(22);
    expect(gateRejectedCount).toBe(3);
    expect(gatePassRate).toBeCloseTo(0.88, 2);
    expect(gateRejectRate).toBeCloseTo(0.12, 2);

    // Verify independent reviewer score distribution
    const reviewMetrics = reviewer.getMetrics();
    expect(reviewMetrics.count).toBeGreaterThanOrEqual(22);
    expect(reviewMetrics.min).toBeLessThan(85); // includes borderline/rejected scores
    expect(reviewMetrics.max).toBeGreaterThanOrEqual(90);
    expect(reviewMetrics.median).toBeGreaterThanOrEqual(85);
    expect(reviewMetrics.p95).toBeGreaterThanOrEqual(reviewMetrics.median);
    expect(publishedDay1Count).toBeGreaterThan(0);
    expect(publishedDay1Count).toBeLessThanOrEqual(HARD_LIMITS.MAX_DAILY_FIRST_PUBLICATIONS);
    expect(reviewerRejectedDay1Count).toBeGreaterThan(0);

    // Verify every published revision was authored & reviewed by distinct providers with score >= 85
    const publishedRevsRes = await db.query<{
      author_provider: string;
      quality_score: number;
      review_provider: string | null;
    }>(
      `SELECT r.author_provider,
              r.quality_score,
              r.review->>'provider' AS review_provider
       FROM revisions r
       WHERE r.author_provider = $1`,
      [author.id],
    );
    expect(publishedRevsRes.rows.length).toBe(publishedDay1Count);
    for (const row of publishedRevsRes.rows) {
      expect(Number(row.quality_score)).toBeGreaterThanOrEqual(85);
      expect(row.review_provider).toBe(reviewer.id);
      expect(row.review_provider).not.toBe(row.author_provider);
    }

    // Verify Day 1 generation_days counters (failed gate + reviewer rejects still count toward 25 briefs)
    const day1CounterRes = await db.query<{
      briefs_started: number;
      first_publications: number;
    }>(`SELECT briefs_started, first_publications FROM generation_days WHERE day = $1`, [DAY_1]);
    expect(Number(day1CounterRes.rows[0]!.briefs_started)).toBe(25);
    expect(Number(day1CounterRes.rows[0]!.first_publications)).toBe(publishedDay1Count);
    expect(Number(day1CounterRes.rows[0]!.first_publications)).toBeLessThanOrEqual(25);

    // 3. Explicitly verify 25/day first-publication hard cap on Day 2 (25 granted, 26th blocked)
    const day2CapResults = await db.transaction(async (tx) => {
      const granted: boolean[] = [];
      for (let i = 0; i < 26; i += 1) {
        const slot = await reserveFirstPublicationSlotTx(tx, {
          generationDay: DAY_2,
          timezone: config.timezone,
          dailyCap: config.daily_first_publications_max,
        });
        granted.push(slot.granted);
        if (i === 25) {
          expect(slot.reason).toBe("daily_publication_cap_reached");
        }
      }
      return granted;
    });
    expect(day2CapResults.filter(Boolean).length).toBe(25);
    expect(day2CapResults.filter((g) => !g).length).toBe(1);

    // 4. Measure reserve accumulation by category bucket & domain
    const reserveByCategoryRes = await db.query<{ category: ArticleCategory; cnt: string }>(
      `SELECT category, COUNT(*)::text AS cnt
       FROM articles
       WHERE status = 'published'
       GROUP BY category`,
    );
    const reserveByCategory: Record<string, number> = {};
    for (const row of reserveByCategoryRes.rows) {
      reserveByCategory[row.category] = Number(row.cnt);
    }

    const reserveByDomainRes = await db.query<{ domain: string; cnt: string }>(
      `SELECT domain, COUNT(*)::text AS cnt
       FROM articles
       WHERE status = 'published'
       GROUP BY domain
       ORDER BY COUNT(*) DESC, domain ASC`,
    );
    const reserveByDomain: Record<string, number> = {};
    for (const row of reserveByDomainRes.rows) {
      reserveByDomain[row.domain] = Number(row.cnt);
    }

    const totalPublishedAfterDay1 = Object.values(reserveByCategory).reduce((a, b) => a + b, 0);
    expect(totalPublishedAfterDay1).toBe(initialPublishedCount + publishedDay1Count);
    expect(reserveByCategory.cs_fundamentals ?? 0).toBeGreaterThan(0);
    expect(reserveByCategory.cs_applied ?? 0).toBeGreaterThan(0);
    expect(reserveByCategory.discovery ?? 0).toBeGreaterThan(0);
    expect(Object.keys(reserveByDomain).length).toBeGreaterThanOrEqual(5);

    // 5. Feed p95 latency benchmark on the accumulated corpus (references tests/m5-feed-latency.test.ts < 500ms p95)
    const reader = await createUserAccount(db, {
      email: "m6-bench-reader@example.com",
      password: "M6BenchPassword123!",
      role: "reader",
    });
    const session = {
      sessionId: crypto.randomUUID(),
      userId: reader.id,
      role: reader.role,
      timezone: reader.timezone,
    };

    const feedLatenciesMs: number[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 10; i += 1) {
      const start = performance.now();
      const page = await getFeedPage(db, session, { limit: 10, cursor });
      feedLatenciesMs.push(performance.now() - start);
      expect(page.items.length).toBeGreaterThan(0);
      cursor = i % 2 === 0 ? (page.next_cursor ?? undefined) : undefined;
    }

    const feedP95Ms = percentile(feedLatenciesMs, 95);
    expect(feedP95Ms).toBeLessThan(500);

    // Verify zero outbound network calls throughout entire benchmark
    expect(fetchSpy).not.toHaveBeenCalled();

    // Verify planner on Day 2 (fresh day with new remainingDailyCap) sees updated reserve
    const day2PlanCheck = await planEditorialBriefs(db, config, {
      now: DAY_2_NOW,
      maxBatchSize: 10,
      discoveryCandidates: BENCHMARK_DISCOVERY_CANDIDATES,
    });
    expect(day2PlanCheck.unseenReserveCount).toBe(totalPublishedAfterDay1);
    expect(day2PlanCheck.remainingDailyCap).toBe(25);
  });
});
