import type { EligibleProvider } from "@/lib/config";
import type { ArticleCategory, ArticleFormat, ArticlePayload } from "@/lib/schemas";

export interface SourceEvidence {
  id: string;
  url: string;
  title: string;
  section: string;
  evidence_id: string;
  excerpt: string;
}

export interface EditorialBrief {
  brief_id: string;
  category: ArticleCategory;
  domain: string;
  primary_concept: string | null;
  related_concepts: string[];
  format: ArticleFormat;
  difficulty: number;
  depth_level: number;
  learning_objectives: string[];
  angle: string;
  sources: SourceEvidence[];
}

export interface ReviewIssue {
  slide_index: number;
  claim: string;
  severity: "low" | "medium" | "high";
  fix: string;
}

export interface ReviewScoreBreakdown {
  accuracy: number;
  grounding: number;
  educational_value: number;
  clarity: number;
  visuals: number;
  originality: number;
}

export interface ReviewVerdict {
  provider: string;
  scores: ReviewScoreBreakdown;
  total_score: number;
  hard_failures: string[];
  evidence_ids: string[];
  issues: ReviewIssue[];
  decision: "approve" | "revise" | "reject";
}

export interface PlannerRequest {
  available_brief_slots: number;
  unseen_reserve_count: number;
  unseen_reserve_target: number;
  candidate_concepts: ReadonlyArray<{
    id: string;
    domain: string;
    title: string;
    classification: "fundamental" | "applied";
  }>;
}

export interface AuthorProvider {
  readonly id: string;
  readonly isMock: boolean;
  draftArticle(brief: EditorialBrief): Promise<ArticlePayload>;
}

export interface ReviewerProvider {
  readonly id: string;
  readonly isMock: boolean;
  reviewArticle(
    article: ArticlePayload,
    evidence: readonly SourceEvidence[],
  ): Promise<ReviewVerdict>;
}

export interface PlannerProvider {
  readonly id: string;
  readonly isMock: boolean;
  planBriefs(request: PlannerRequest): Promise<EditorialBrief[]>;
}

export class ProviderUnavailableError extends Error {
  public readonly provider: EligibleProvider | string;
  public readonly reasonCode: string;

  constructor(provider: EligibleProvider | string, reasonCode: string, message: string) {
    super(message);
    this.name = "ProviderUnavailableError";
    this.provider = provider;
    this.reasonCode = reasonCode;
  }
}
