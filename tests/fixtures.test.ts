import { describe, expect, it } from "vitest";

import { loadSeedCurriculum, loadUnreviewedExampleArticle } from "@/lib/fixtures";
import { validateArticlePayload, validateCurriculumGraph } from "@/lib/schemas";

describe("seed fixtures and schema validation", () => {
  it("validates seed/curriculum.json has 178 unique nodes and an acyclic prerequisite DAG", () => {
    const nodes = loadSeedCurriculum();
    expect(nodes).toHaveLength(178);

    const uniqueIds = new Set(nodes.map((n) => n.id));
    expect(uniqueIds.size).toBe(178);

    const graph = validateCurriculumGraph(nodes);
    expect(graph.valid).toBe(true);
    expect(graph.count).toBe(178);
    expect(graph.errors).toEqual([]);
  });

  it("detects cycles and missing prerequisites in curriculum graphs", () => {
    const cyclic = [
      {
        id: "a",
        domain: "os",
        title: "A",
        classification: "fundamental" as const,
        prerequisites: ["b"],
        learning_objectives: ["Learn A"],
        content_depths: [1],
        interview_relevance: 0.5,
        status: "seed",
      },
      {
        id: "b",
        domain: "os",
        title: "B",
        classification: "fundamental" as const,
        prerequisites: ["a", "missing_node"],
        learning_objectives: ["Learn B"],
        content_depths: [1],
        interview_relevance: 0.5,
        status: "seed",
      },
    ];

    const result = validateCurriculumGraph(cyclic);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("missing prerequisite"))).toBe(true);
    expect(result.errors.some((e) => e.includes("cycle"))).toBe(true);
  });

  it("validates seed/example-article.unreviewed.json and keeps it marked unreviewed/non-publishable", () => {
    const fixture = loadUnreviewedExampleArticle();
    expect(fixture.reviewStatus).toBe("unreviewed");
    expect(fixture.publishable).toBe(false);
    expect(fixture.article.schema_version).toBe(1);
    expect(fixture.article.primary_concept).toBe("concurrency.race_conditions");
    expect(fixture.article.slides.length).toBeGreaterThanOrEqual(4);
  });

  it("rejects invalid articles violating schema or semantic invariants", () => {
    const fixture = loadUnreviewedExampleArticle();

    // Unknown additional property rejected by additionalProperties: false
    const withExtra = { ...fixture.article, unexpected_field: true };
    expect(validateArticlePayload(withExtra).valid).toBe(false);

    // Unknown slide source_id rejected
    const withUnknownSource = {
      ...fixture.article,
      slides: [
        {
          ...fixture.article.slides[0]!,
          source_ids: ["nonexistent_source"],
        },
      ],
    };
    const unknownSourceResult = validateArticlePayload(withUnknownSource);
    expect(unknownSourceResult.valid).toBe(false);
    expect(unknownSourceResult.errors.some((e) => e.includes("unknown source id"))).toBe(true);

    // Out-of-bounds correct_option rejected
    const withBadOption = {
      ...fixture.article,
      assessment: {
        ...fixture.article.assessment!,
        correct_option: 5,
      },
    };
    const badOptionResult = validateArticlePayload(withBadOption);
    expect(badOptionResult.valid).toBe(false);
    expect(badOptionResult.errors.some((e) => e.includes("out of bounds"))).toBe(true);
  });
});
