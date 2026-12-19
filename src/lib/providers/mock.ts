import { validateArticlePayload, type ArticlePayload } from "@/lib/schemas";

import type {
  AuthorProvider,
  EditorialBrief,
  PlannerProvider,
  PlannerRequest,
  ReviewerProvider,
  ReviewVerdict,
  SourceEvidence,
} from "./types";

export class MockAuthorProvider implements AuthorProvider {
  public readonly id = "mock_author";
  public readonly isMock = true;

  async draftArticle(brief: EditorialBrief): Promise<ArticlePayload> {
    const primarySource = brief.sources[0];
    if (!primarySource) {
      throw new Error("MockAuthorProvider requires at least one verified source evidence entry");
    }

    const article: ArticlePayload = {
      schema_version: 1,
      title: `How ${brief.primary_concept ?? brief.domain} works: ${brief.angle}`,
      category: brief.category,
      domain: brief.domain,
      primary_concept: brief.primary_concept,
      related_concepts: [...brief.related_concepts],
      format: brief.format,
      difficulty: brief.difficulty,
      depth_level: brief.depth_level,
      estimated_read_seconds: 90,
      evergreen: brief.category !== "discovery",
      learning_objectives: [...brief.learning_objectives],
      slides: [
        {
          type: "hook",
          heading: "Why this mechanism matters",
          body: `Understanding ${brief.primary_concept ?? brief.domain} starts with a concrete mental model before formal jargon.`,
          source_ids: [primarySource.id],
        },
        {
          type: "mechanism",
          heading: "Core mechanism",
          body: `The system coordinates state transitions predictably under load (${primarySource.excerpt}).`,
          source_ids: [primarySource.id],
        },
        {
          type: "example",
          heading: "Concrete example",
          body: `Illustrative example: with 2 concurrent workers and 1 shared resource, explicit coordination prevents lost updates.`,
          source_ids: [primarySource.id],
        },
        {
          type: "tradeoff",
          heading: "Engineering trade-off",
          body: "Stronger coordination guarantees improve correctness at the cost of extra latency or contention.",
          source_ids: [primarySource.id],
        },
      ],
      takeaway: `Apply ${brief.primary_concept ?? brief.domain} with explicit invariants and measure contention before optimizing.`,
      sources: brief.sources.map((s) => ({
        id: s.id,
        url: s.url,
        title: s.title,
        section: s.section,
        evidence_id: s.evidence_id,
      })),
      evidence_status: "established",
      assessment: {
        question: `What is the primary trade-off when applying ${brief.primary_concept ?? brief.domain}?`,
        options: [
          "Coordination guarantees versus latency and contention",
          "Eliminating all memory usage at runtime",
          "Disabling deterministic validation",
        ],
        correct_option: 0,
        explanation:
          "Explicit coordination preserves invariants while introducing synchronization overhead.",
      },
    };

    const validation = validateArticlePayload(article);
    if (!validation.valid) {
      throw new Error(`MockAuthorProvider generated invalid article: ${validation.errors.join("; ")}`);
    }

    return validation.data;
  }
}

export class MockReviewerProvider implements ReviewerProvider {
  public readonly id = "mock_reviewer";
  public readonly isMock = true;

  async reviewArticle(
    article: ArticlePayload,
    evidence: readonly SourceEvidence[],
  ): Promise<ReviewVerdict> {
    const validation = validateArticlePayload(article);
    const hardFailures: string[] = [];

    if (!validation.valid) {
      hardFailures.push(...validation.errors);
    }

    const evidenceIdSet = new Set(evidence.map((e) => e.evidence_id));
    for (const src of article.sources) {
      if (!evidenceIdSet.has(src.evidence_id)) {
        hardFailures.push(`Unverified evidence_id cited: ${src.evidence_id}`);
      }
    }

    if (hardFailures.length > 0) {
      return {
        provider: this.id,
        scores: {
          accuracy: 0,
          grounding: 0,
          educational_value: 0,
          clarity: 0,
          visuals: 0,
          originality: 0,
        },
        total_score: 0,
        hard_failures: hardFailures,
        evidence_ids: [...evidenceIdSet],
        issues: hardFailures.map((failure) => ({
          slide_index: 0,
          claim: failure,
          severity: "high",
          fix: "Resolve schema or source evidence mismatch before publishing.",
        })),
        decision: "reject",
      };
    }

    const scores = {
      accuracy: 28,
      grounding: 19,
      educational_value: 18,
      clarity: 14,
      visuals: 8,
      originality: 4,
    };
    const totalScore =
      scores.accuracy +
      scores.grounding +
      scores.educational_value +
      scores.clarity +
      scores.visuals +
      scores.originality;

    return {
      provider: this.id,
      scores,
      total_score: totalScore,
      hard_failures: [],
      evidence_ids: article.sources.map((s) => s.evidence_id),
      issues: [],
      decision: totalScore >= 85 ? "approve" : "revise",
    };
  }
}

export class MockPlannerProvider implements PlannerProvider {
  public readonly id = "mock_planner";
  public readonly isMock = true;

  async planBriefs(request: PlannerRequest): Promise<EditorialBrief[]> {
    const deficit = Math.max(0, request.unseen_reserve_target - request.unseen_reserve_count);
    const count = Math.min(request.available_brief_slots, deficit, request.candidate_concepts.length);
    const briefs: EditorialBrief[] = [];

    for (let i = 0; i < count; i += 1) {
      const concept = request.candidate_concepts[i];
      if (!concept) continue;

      briefs.push({
        brief_id: `mock-brief-${concept.id}-d2`,
        category: concept.classification === "fundamental" ? "cs_fundamentals" : "cs_applied",
        domain: concept.domain,
        primary_concept: concept.id,
        related_concepts: [],
        format: "visual_explainer",
        difficulty: 2,
        depth_level: 2,
        learning_objectives: [`Explain ${concept.title} in plain English with a concrete trade-off`],
        angle: "core-mechanism",
        sources: [
          {
            id: "s1",
            url: "https://pages.cs.wisc.edu/~remzi/OSTEP/",
            title: "Mock Verified Reference",
            section: "Deterministic Fixture Section",
            evidence_id: `mock-ev-${concept.id}`,
            excerpt: `Deterministic mock evidence for ${concept.title}`,
          },
        ],
      });
    }

    return briefs;
  }
}

export function createMockProviderSuite(): {
  author: AuthorProvider;
  reviewer: ReviewerProvider;
  planner: PlannerProvider;
} {
  return {
    author: new MockAuthorProvider(),
    reviewer: new MockReviewerProvider(),
    planner: new MockPlannerProvider(),
  };
}
