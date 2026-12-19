import fs from "node:fs";
import path from "node:path";

import {
  curriculumListSchema,
  validateArticlePayload,
  validateCurriculumGraph,
  type ArticlePayload,
  type CurriculumNode,
} from "@/lib/schemas";

export interface UnreviewedArticleFixture {
  readonly reviewStatus: "unreviewed";
  readonly publishable: false;
  readonly sourceFile: string;
  readonly article: ArticlePayload;
}

export function defaultSeedDir(): string {
  return path.join(process.cwd(), "seed");
}

export function loadSeedCurriculum(
  filePath: string = path.join(defaultSeedDir(), "curriculum.json"),
): CurriculumNode[] {
  const raw = fs.readFileSync(filePath, "utf8");
  const parsed: unknown = JSON.parse(raw);
  const nodes = curriculumListSchema.parse(parsed);
  const graph = validateCurriculumGraph(nodes);
  if (!graph.valid) {
    throw new Error(`Invalid curriculum graph: ${graph.errors.join("; ")}`);
  }
  return nodes;
}

/**
 * Loads the handoff sample article fixture and validates it against schemas/article.schema.json.
 * Explicitly wrapped as unreviewed and non-publishable per docs/VERIFICATION.md.
 */
export function loadUnreviewedExampleArticle(
  filePath: string = path.join(defaultSeedDir(), "example-article.unreviewed.json"),
): UnreviewedArticleFixture {
  const raw = fs.readFileSync(filePath, "utf8");
  const parsed: unknown = JSON.parse(raw);
  const result = validateArticlePayload(parsed);
  if (!result.valid) {
    throw new Error(`Invalid example article fixture: ${result.errors.join("; ")}`);
  }
  return {
    reviewStatus: "unreviewed",
    publishable: false,
    sourceFile: path.basename(filePath),
    article: result.data,
  };
}
