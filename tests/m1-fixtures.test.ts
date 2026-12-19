import { describe, expect, it } from "vitest";

import {
  CURATED_PATHS,
  getActiveM1FeedArticles,
  INITIAL_SAVED_BOOKMARK_IDS,
  M1_FIXTURE_ARTICLES,
} from "@/lib/fixtures/m1-articles";
import { loadSeedCurriculum } from "@/lib/fixtures";
import { validateArticlePayload, type VisualTemplate } from "@/lib/schemas";

const ALL_VISUAL_TEMPLATES: readonly VisualTemplate[] = [
  "architecture",
  "sequence",
  "memory_layout",
  "cache_line",
  "timeline",
  "state_machine",
  "chart",
  "comparison",
  "code",
  "simulation",
  "licensed_image",
];

describe("M1 static fixtures (F09 standalone)", () => {
  it("validates every fixture article against schemas/article.schema.json", () => {
    expect(M1_FIXTURE_ARTICLES.length).toBeGreaterThanOrEqual(4);
    for (const record of M1_FIXTURE_ARTICLES) {
      const result = validateArticlePayload(record.payload);
      expect(result.valid, `${record.id} errors: ${result.errors.join("; ")}`).toBe(true);
      expect(record.reviewStatus).toBe("reviewed_fixture");
    }
  });

  it("covers all 11 schema visual templates across active feed fixtures", () => {
    const active = getActiveM1FeedArticles();
    const usedTemplates = new Set<string>();
    for (const record of active) {
      for (const slide of record.payload.slides) {
        if (slide.visual) {
          usedTemplates.add(slide.visual.template);
        }
      }
    }
    for (const template of ALL_VISUAL_TEMPLATES) {
      expect(usedTemplates.has(template), `Missing visual template: ${template}`).toBe(true);
    }
  });

  it("excludes withdrawn articles from active feed while keeping them accessible for Saved notices", () => {
    const active = getActiveM1FeedArticles();
    const withdrawn = M1_FIXTURE_ARTICLES.filter((a) => a.withdrawn);
    expect(withdrawn.length).toBeGreaterThanOrEqual(1);
    for (const w of withdrawn) {
      expect(active.some((a) => a.id === w.id)).toBe(false);
    }
    for (const savedId of INITIAL_SAVED_BOOKMARK_IDS) {
      expect(M1_FIXTURE_ARTICLES.some((a) => a.id === savedId)).toBe(true);
    }
  });

  it("references valid curriculum concept IDs in curated paths", () => {
    const curriculumIds = new Set(loadSeedCurriculum().map((n) => n.id));
    for (const path of CURATED_PATHS) {
      for (const cid of path.conceptIds) {
        expect(curriculumIds.has(cid), `Unknown concept ID in path ${path.id}: ${cid}`).toBe(true);
      }
    }
  });
});
