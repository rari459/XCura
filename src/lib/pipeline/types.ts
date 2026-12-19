import type { EditorialBrief, ReviewVerdict, SourceEvidence } from "@/lib/providers/types";
import type { ArticlePayload } from "@/lib/schemas/article";

export const JOB_STATUSES = [
  "queued",
  "leased",
  "researched",
  "drafted",
  "validating",
  "review_pending",
  "approved",
  "published",
  "retry_wait",
  "rejected",
  "quarantined",
] as const;

export type JobStatus = (typeof JOB_STATUSES)[number];

export const PIPELINE_LIMITS = {
  MAX_AUTHOR_ATTEMPTS: 3, // 1 initial + max 2 repairs
  MAX_REPAIRS: 2,
  MAX_REVIEW_ATTEMPTS: 2,
  MAX_DAILY_REVISION_JOBS: 5,
  MIN_REVIEW_APPROVAL_SCORE: 85,
  DEFAULT_LEASE_MS: 5 * 60 * 1000,
  BACKOFF_MS: [60_000, 5 * 60_000, 30 * 60_000] as const,
} as const;

export const REVIEW_RUBRIC_MAX = {
  accuracy: 30,
  grounding: 20,
  educational_value: 20,
  clarity: 15,
  visuals: 10,
  originality: 5,
} as const;

export interface JobCheckpointArtifact {
  draft?: ArticlePayload;
  author_provider?: string;
  drafted_at?: string;
  draft_attempt?: number;
  verified_sources?: SourceEvidence[];
  source_db_ids?: string[];
  gate?: {
    passed: boolean;
    fingerprint: string;
    title_fingerprint: string;
    objective_fingerprint: string;
    max_jaccard: number;
    errors: string[];
    warnings: string[];
  };
  review?: ReviewVerdict;
  reviewed_at?: string;
  distinct_angle_rationale?: string | null;
}

export interface PipelineJobRow extends Record<string, unknown> {
  id: string;
  brief_key: string;
  status: JobStatus;
  brief: EditorialBrief;
  artifact: JobCheckpointArtifact | null;
  attempts: number;
  review_attempts: number;
  job_kind: "new_article" | "revision";
  target_article_id: string | null;
  generation_day: string | null;
  lease_until: string | null;
  fencing_token: number;
  available_at: string;
  article_id: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export type CrashAfterStage = "drafted" | "approved" | "published";

export class SimulatedCrashError extends Error {
  public readonly stage: CrashAfterStage;

  constructor(stage: CrashAfterStage) {
    super(`Simulated worker crash after stage "${stage}"`);
    this.name = "SimulatedCrashError";
    this.stage = stage;
  }
}
