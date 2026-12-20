import type {
  ArticleAssessment,
  ArticleCategory,
  ArticleFormat,
  ArticlePayload,
  ArticleSlide,
  ArticleSlideType,
  ArticleSource,
  ArticleVisual,
  EvidenceStatus,
  VisualTemplate,
} from "@/lib/schemas/article";
import type { CurriculumNode } from "@/lib/schemas/curriculum";
import type { CsDomain } from "@/lib/config/schema";

export type {
  ArticleAssessment,
  ArticleCategory,
  ArticleFormat,
  ArticlePayload,
  ArticleSlide,
  ArticleSlideType,
  ArticleSource,
  ArticleVisual,
  CsDomain,
  CurriculumNode,
  EvidenceStatus,
  VisualTemplate,
};

export type ThemePreference = "system" | "light" | "dark";

export type TabId = "feed" | "explore" | "saved" | "you";

export type MasteryEvidenceLevel =
  | "unseen"
  | "exposed"
  | "familiar"
  | "understood"
  | "retained"
  | "applied";

export interface ReasonCode {
  code:
    | "knowledge_gap"
    | "prerequisite_ready"
    | "interview_priority"
    | "due_review"
    | "frontier_freshness"
    | "adjacent_discovery"
    | "domain_weight";
  label: string;
  weight: number;
}

export interface FixtureArticleRecord {
  /** Stable article UUID (preserved across revisions and withdrawals) */
  id: string;
  /** Immutable revision identifier */
  revisionId: string;
  /** Monotonic revision number */
  revisionNumber: number;
  /** Explicit fixture review label (all M1 feed fixtures are reviewed static fixtures) */
  reviewStatus: "reviewed_fixture";
  /** Publication timestamp (UTC ISO) */
  publishedAt: string;
  /** Whether this article is withdrawn (excluded from feed, visible with notice in Saved) */
  withdrawn?: boolean;
  withdrawalReason?: string;
  /** Optional revision notice shown in Saved when an article was updated */
  revisionNotice?: string;
  /** Deterministic reason codes from ranking components */
  reasonCodes: ReasonCode[];
  /** One-sentence deterministic explanation grounded in reasonCodes */
  whyThisPost: string;
  /** Whether this slot represents a due reinforcement item */
  isReinforcement?: boolean;
  /** Validated article payload conforming to schemas/article.schema.json */
  payload: ArticlePayload;
}

export interface FeedItem {
  position: number;
  article: FixtureArticleRecord;
  saved?: boolean;
  progress?: Record<string, unknown>;
  reason_codes?: ReasonCode[];
}

export interface FeedResponse {
  day: string;
  timezone: string;
  items: FeedItem[];
  nextCursor: string | null;
  next_cursor?: string | null;
  remaining: number;
  shortage: string | null;
  offlineFallback?: boolean;
}

export interface UserPreferences {
  cs_share: number;
  fundamentals_within_cs: number;
  reinforcement_share: number;
  domain_weights: Record<CsDomain, number>;
  difficulty: "adaptive" | 1 | 2 | 3 | 4 | 5;
  assessments: boolean;
  recommendation_explanations: boolean;
  timezone: string;
  theme: ThemePreference;
}

export interface AllocationPreview {
  totalSlots: number;
  csFundamentalsSlots: number;
  csAppliedSlots: number;
  discoverySlots: number;
  reinforcementSlots: number;
  domainShares: Record<CsDomain, number>;
}

export type QueuedEventType =
  | "save"
  | "unsave"
  | "like"
  | "unlike"
  | "slide_view"
  | "complete"
  | "skip"
  | "assessment_answer";

export interface OfflineQueuedEvent {
  event_id: string;
  article_id: string;
  revision_id: string;
  type: QueuedEventType;
  slide_index?: number;
  selected_option?: number;
  client_at: string;
}

export interface BookmarkEntry {
  articleId: string;
  savedAt: string;
  savedRevisionNumber: number;
}

export interface AssessmentRecord {
  articleId: string;
  revisionId: string;
  selectedOption: number;
  correct: boolean;
  answeredDay: string;
  explanation?: string;
}

export interface CuratedPath {
  id: string;
  title: string;
  subtitle: string;
  domain: CsDomain;
  estimatedMinutes: number;
  conceptIds: string[];
}
