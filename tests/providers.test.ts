import { describe, expect, it } from "vitest";

import { loadSeedCurriculum } from "@/lib/fixtures";
import {
  ProviderUnavailableError,
  assertRealProviderUnavailable,
  createMockProviderSuite,
  getRealProviderStatus,
} from "@/lib/providers";

describe("mock providers and fail-closed real providers", () => {
  it("runs planner -> author -> reviewer deterministically offline using mock providers", async () => {
    const curriculum = loadSeedCurriculum();
    const { planner, author, reviewer } = createMockProviderSuite();

    const briefs = await planner.planBriefs({
      available_brief_slots: 2,
      unseen_reserve_count: 0,
      unseen_reserve_target: 300,
      candidate_concepts: curriculum.slice(0, 2).map((c) => ({
        id: c.id,
        domain: c.domain,
        title: c.title,
        classification: c.classification,
      })),
    });

    expect(briefs).toHaveLength(2);
    const brief = briefs[0]!;

    const article = await author.draftArticle(brief);
    expect(article.primary_concept).toBe(brief.primary_concept);

    const verdict = await reviewer.reviewArticle(article, brief.sources);
    expect(verdict.decision).toBe("approve");
    expect(verdict.total_score).toBeGreaterThanOrEqual(85);
    expect(verdict.hard_failures).toEqual([]);
  });

  it("mock reviewer hard-fails when cited evidence_id is missing from supplied evidence", async () => {
    const { author, reviewer } = createMockProviderSuite();
    const brief = {
      brief_id: "b1",
      category: "cs_fundamentals" as const,
      domain: "os",
      primary_concept: "os.processes",
      related_concepts: [],
      format: "visual_explainer" as const,
      difficulty: 2,
      depth_level: 2,
      learning_objectives: ["Explain processes"],
      angle: "mechanism",
      sources: [
        {
          id: "s1",
          url: "https://pages.cs.wisc.edu/~remzi/OSTEP/",
          title: "OSTEP",
          section: "Processes",
          evidence_id: "ev-1",
          excerpt: "Process abstraction",
        },
      ],
    };

    const article = await author.draftArticle(brief);
    const verdict = await reviewer.reviewArticle(article, []);
    expect(verdict.decision).toBe("reject");
    expect(verdict.hard_failures.length).toBeGreaterThan(0);
  });

  it("fails closed for all real providers until M4 verification", () => {
    for (const provider of ["codex_cli", "claude_code", "gemini_free_api"] as const) {
      const status = getRealProviderStatus(provider);
      expect(status.verified).toBe(false);
      expect(() => assertRealProviderUnavailable(provider)).toThrow(ProviderUnavailableError);
    }
  });
});
