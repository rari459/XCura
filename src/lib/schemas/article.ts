import fs from "node:fs";
import path from "node:path";

import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import type { ValidateFunction } from "ajv";

export type ArticleCategory = "cs_fundamentals" | "cs_applied" | "discovery";

export type ArticleFormat =
  | "visual_explainer"
  | "engineering_case_study"
  | "code_intuition"
  | "simulation"
  | "interview_question"
  | "comparison"
  | "frontier_discovery"
  | "puzzle";

export type ArticleSlideType =
  | "hook"
  | "intuition"
  | "mechanism"
  | "example"
  | "tradeoff"
  | "takeaway"
  | "context"
  | "evidence"
  | "limitations"
  | "assessment"
  | "simulation";

export type VisualTemplate =
  | "architecture"
  | "sequence"
  | "memory_layout"
  | "cache_line"
  | "timeline"
  | "state_machine"
  | "chart"
  | "comparison"
  | "code"
  | "simulation"
  | "licensed_image";

export type EvidenceStatus =
  | "established"
  | "preprint"
  | "peer_reviewed"
  | "replicated"
  | "contested";

export interface ArticleVisual {
  template: VisualTemplate;
  parameters: Record<string, unknown>;
  alt: string;
}

export interface ArticleSlide {
  type: ArticleSlideType;
  heading: string;
  body: string;
  source_ids: string[];
  visual?: ArticleVisual;
}

export interface ArticleSource {
  id: string;
  url: string;
  title: string;
  section: string;
  evidence_id: string;
}

export interface ArticleAssessment {
  question: string;
  options: string[];
  correct_option: number;
  explanation: string;
}

export interface ArticlePayload {
  schema_version: 1;
  title: string;
  category: ArticleCategory;
  domain: string;
  primary_concept: string | null;
  related_concepts: string[];
  format: ArticleFormat;
  difficulty: number;
  depth_level: number;
  estimated_read_seconds: number;
  evergreen: boolean;
  learning_objectives: string[];
  slides: ArticleSlide[];
  takeaway: string;
  sources: ArticleSource[];
  assessment?: ArticleAssessment;
  deep_dive?: string;
  evidence_status: EvidenceStatus;
}

export type ArticleValidationResult =
  | { valid: true; data: ArticlePayload; errors: [] }
  | { valid: false; errors: string[] };

let cachedValidator: ValidateFunction<ArticlePayload> | undefined;

export function defaultArticleSchemaPath(): string {
  return path.join(process.cwd(), "schemas", "article.schema.json");
}

function getArticleValidator(schemaPath?: string): ValidateFunction<ArticlePayload> {
  const isDefault = !schemaPath || schemaPath === defaultArticleSchemaPath();
  if (cachedValidator && isDefault) {
    return cachedValidator;
  }
  const rawSchema = isDefault
    ? fs.readFileSync(path.join(process.cwd(), "schemas", "article.schema.json"), "utf8")
    : fs.readFileSync(/*turbopackIgnore: true*/ schemaPath, "utf8");
  const schema = JSON.parse(rawSchema) as Record<string, unknown>;
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  const validate = ajv.compile<ArticlePayload>(schema);
  if (isDefault) {
    cachedValidator = validate;
  }
  return validate;
}

export function validateArticlePayload(
  input: unknown,
  schemaPath?: string,
): ArticleValidationResult {
  const validate = getArticleValidator(schemaPath);
  const valid = validate(input);
  if (!valid) {
    const errors = (validate.errors ?? []).map((err) => {
      const loc = err.instancePath || "/";
      return `${loc}: ${err.message ?? "schema validation error"}`;
    });
    return { valid: false, errors };
  }

  const semanticErrors = validateArticleSemanticInvariants(input);
  if (semanticErrors.length > 0) {
    return { valid: false, errors: semanticErrors };
  }

  return { valid: true, data: input, errors: [] };
}

export function validateArticleSemanticInvariants(article: ArticlePayload): string[] {
  const errors: string[] = [];
  const sourceIds = new Set(article.sources.map((s) => s.id));

  if (sourceIds.size !== article.sources.length) {
    errors.push("sources: duplicate source id detected");
  }

  article.slides.forEach((slide, idx) => {
    for (const sid of slide.source_ids) {
      if (!sourceIds.has(sid)) {
        errors.push(`slides[${idx}].source_ids: unknown source id "${sid}"`);
      }
    }
  });

  if (article.assessment) {
    if (article.assessment.correct_option >= article.assessment.options.length) {
      errors.push(
        `assessment.correct_option (${article.assessment.correct_option}) is out of bounds for ${article.assessment.options.length} options`,
      );
    }
  }

  return errors;
}
