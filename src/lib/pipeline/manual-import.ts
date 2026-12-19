import crypto from "node:crypto";
import { z } from "zod";

import { ApiError } from "@/lib/api/errors";
import { HARD_LIMITS } from "@/lib/config/schema";
import type { DbClient } from "@/lib/db/types";
import { getLocalDay } from "@/lib/feed/calendar";
import type { ReviewVerdict, SourceEvidence } from "@/lib/providers/types";
import type { ArticlePayload } from "@/lib/schemas/article";
import { redactSensitiveData } from "@/lib/security/redact";
import { isSafeExternalUrl } from "@/lib/ui/sanitize";
import { lockGenerationDay } from "./caps";
import {
  computeObjectiveFingerprint,
  computeTitleFingerprint,
  runDeterministicGate,
  tokenizeArticle,
  type ExistingCorpusEntry,
} from "./gate";
import { evaluateReviewVerdict } from "./reviewer";

const sourceEvidenceSchema = z
  .object({
    id: z.string().min(1).max(64),
    url: z
      .string()
      .url()
      .refine((value) => isSafeExternalUrl(value), {
        message: "Source URL must use https://",
      }),
    title: z.string().min(1).max(300),
    section: z.string().min(1).max(300),
    evidence_id: z.string().min(1).max(128),
    excerpt: z.string().min(1).max(2000),
  })
  .strict();

const reviewIssueSchema = z
  .object({
    slide_index: z.number().int().min(0),
    claim: z.string().min(1),
    severity: z.enum(["low", "medium", "high"]),
    fix: z.string().min(1),
  })
  .strict();

const reviewVerdictSchema = z
  .object({
    provider: z.string().min(1).max(120),
    scores: z
      .object({
        accuracy: z.number().min(0).max(30),
        grounding: z.number().min(0).max(20),
        educational_value: z.number().min(0).max(20),
        clarity: z.number().min(0).max(15),
        visuals: z.number().min(0).max(10),
        originality: z.number().min(0).max(5),
      })
      .strict(),
    total_score: z.number().min(0).max(100),
    hard_failures: z.array(z.string()),
    evidence_ids: z.array(z.string()),
    issues: z.array(reviewIssueSchema),
    decision: z.enum(["approve", "revise", "reject"]),
  })
  .strict();

export const manualImportRequestSchema = z
  .object({
    article: z.record(z.string(), z.unknown()),
    sources: z.array(sourceEvidenceSchema).min(1),
    author_provider: z.string().min(1).max(120),
    review: reviewVerdictSchema,
    distinct_angle_rationale: z.string().max(500).nullable().optional(),
    stale_after: z.string().datetime().nullable().optional(),
  })
  .strict();

export type ManualImportRequest = z.infer<typeof manualImportRequestSchema>;

export interface ManualImportResult {
  article_id: string;
  revision_id: string;
  status: "published";
  generation_day: string;
  quality_score: number;
  author_provider: string;
  reviewer_provider: string;
  briefs_started_today: number;
  first_publications_today: number;
  daily_cap: number;
}

async function loadExistingCorpus(db: DbClient): Promise<ExistingCorpusEntry[]> {
  const res = await db.query<{
    article_id: string;
    fingerprint: string;
    title_fingerprint: string | null;
    objective_fingerprint: string | null;
    payload: ArticlePayload;
  }>(
    `SELECT a.id AS article_id, r.fingerprint, r.title_fingerprint, r.objective_fingerprint, r.payload
     FROM articles a
     JOIN revisions r ON r.id = a.current_revision
     WHERE a.status IN ('published', 'draft')`,
  );

  return res.rows.map((row) => ({
    articleId: row.article_id,
    fingerprint: row.fingerprint,
    titleFingerprint: row.title_fingerprint ?? computeTitleFingerprint(row.payload.title),
    objectiveFingerprint:
      row.objective_fingerprint ??
      computeObjectiveFingerprint(row.payload.primary_concept, row.payload.learning_objectives),
    tokens: tokenizeArticle(row.payload),
  }));
}

async function loadKnownConcepts(db: DbClient): Promise<Set<string>> {
  const res = await db.query<{ id: string }>("SELECT id FROM concepts");
  return new Set(res.rows.map((r) => r.id));
}

async function writeAuditEvent(
  db: DbClient,
  action: string,
  actor: string,
  details: Record<string, unknown>,
  now: Date,
): Promise<void> {
  await db.query(
    `INSERT INTO audit_events (action, actor, details, created_at)
     VALUES ($1, $2, $3::jsonb, $4)`,
    [action, actor, JSON.stringify(redactSensitiveData(details)), now.toISOString()],
  );
}

/**
 * Owner-only, audited manual import of an offline-authored JSON artifact.
 * Enforces:
 * 1. Full deterministic gate (schema, grounding, safety, visual schemas, duplicate detection)
 * 2. Independent review requirement (different provider from author, score >= 85, zero hard failures)
 * 3. Transactional daily 25/day caps on both `briefs_started` and `first_publications`
 */
export async function importManualArticle(
  db: DbClient,
  rawBody: unknown,
  options: {
    actorUserId: string;
    timezone: string;
    requestId: string;
    dailyCap?: number;
    dailyNewBriefsCap?: number;
    dailyFirstPublicationsCap?: number;
    now?: Date;
  },
): Promise<ManualImportResult> {
  const now = options.now ?? new Date();
  const parsed = manualImportRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    await writeAuditEvent(
      db,
      "admin.import.rejected",
      options.actorUserId,
      {
        request_id: options.requestId,
        reason: "invalid_request_payload",
        issue_count: parsed.error.issues.length,
      },
      now,
    );
    throw new ApiError(400, "VALIDATION_ERROR", "Invalid manual import payload.", {
      issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    });
  }

  const input = parsed.data;
  const verifiedSources: SourceEvidence[] = input.sources;
  const reviewVerdict: ReviewVerdict = input.review;

  // 1. Run full deterministic gate (schema, grounding, safety, visual schemas, duplicates)
  const [knownConceptIds, existingCorpus] = await Promise.all([
    loadKnownConcepts(db),
    loadExistingCorpus(db),
  ]);

  const gate = runDeterministicGate(input.article, {
    verifiedSources,
    knownConceptIds,
    existingCorpus,
    distinctAngleRationale: input.distinct_angle_rationale ?? null,
  });

  if (!gate.passed) {
    await writeAuditEvent(
      db,
      "admin.import.rejected",
      options.actorUserId,
      {
        request_id: options.requestId,
        reason: "deterministic_gate_failed",
        errors: gate.errors,
        author_provider: input.author_provider,
      },
      now,
    );
    throw new ApiError(400, "VALIDATION_ERROR", "Article failed deterministic quality gate.", {
      errors: gate.errors,
      warnings: gate.warnings,
    });
  }

  // 2. Enforce independent review requirement
  const reviewOutcome = evaluateReviewVerdict(reviewVerdict, {
    authorProviderId: input.author_provider,
    verifiedSources,
  });

  if (!reviewOutcome.approved) {
    await writeAuditEvent(
      db,
      "admin.import.rejected",
      options.actorUserId,
      {
        request_id: options.requestId,
        reason: "independent_review_failed",
        disposition: reviewOutcome.disposition,
        computed_score: reviewOutcome.computedScore,
        reasons: reviewOutcome.reasons,
        author_provider: input.author_provider,
        reviewer_provider: reviewVerdict.provider,
      },
      now,
    );
    throw new ApiError(400, "VALIDATION_ERROR", "Article failed independent review requirement.", {
      disposition: reviewOutcome.disposition,
      score: reviewOutcome.computedScore,
      reasons: reviewOutcome.reasons,
    });
  }

  const articlePayload = input.article as unknown as ArticlePayload;
  const generationDay = getLocalDay(now, options.timezone);
  const effectiveBriefsCap = Math.min(
    options.dailyNewBriefsCap ?? options.dailyCap ?? HARD_LIMITS.MAX_DAILY_NEW_BRIEFS,
    HARD_LIMITS.MAX_DAILY_NEW_BRIEFS,
  );
  const effectivePubsCap = Math.min(
    options.dailyFirstPublicationsCap ??
      options.dailyCap ??
      HARD_LIMITS.MAX_DAILY_FIRST_PUBLICATIONS,
    HARD_LIMITS.MAX_DAILY_FIRST_PUBLICATIONS,
  );
  const effectiveCap = Math.min(effectiveBriefsCap, effectivePubsCap);
  const staleAfter = input.stale_after ? new Date(input.stale_after) : null;

  // 3. Transactionally enforce 25/day caps and persist article, revision, sources, and audit log
  const result = await db.transaction(async (tx) => {
    const dayRow = await lockGenerationDay(tx, generationDay, options.timezone);

    if (
      dayRow.briefs_started >= effectiveBriefsCap ||
      dayRow.first_publications >= effectivePubsCap
    ) {
      await tx.query(
        `INSERT INTO audit_events (action, actor, details, created_at)
         VALUES ('admin.import.rejected', $1, $2::jsonb, $3)`,
        [
          options.actorUserId,
          JSON.stringify({
            request_id: options.requestId,
            reason: "daily_cap_reached",
            generation_day: generationDay,
            briefs_started: dayRow.briefs_started,
            first_publications: dayRow.first_publications,
            daily_cap: effectiveCap,
          }),
          now.toISOString(),
        ],
      );
      return {
        capReached: true as const,
        briefsStarted: dayRow.briefs_started,
        firstPublications: dayRow.first_publications,
      };
    }

    const nextBriefs = dayRow.briefs_started + 1;
    const nextPubs = dayRow.first_publications + 1;
    await tx.query(
      `UPDATE generation_days
       SET briefs_started = $1, first_publications = $2
       WHERE day = $3`,
      [nextBriefs, nextPubs, generationDay],
    );

    const articleId = crypto.randomUUID();
    const revisionId = crypto.randomUUID();

    await tx.query(
      `INSERT INTO articles (
         id, status, category, domain, concept_id,
         current_revision, first_published_at, stale_after, created_at
       )
       VALUES ($1, 'draft', $2, $3, $4, NULL, $5, $6, $5)`,
      [
        articleId,
        articlePayload.category,
        articlePayload.domain,
        articlePayload.primary_concept,
        now.toISOString(),
        staleAfter ? staleAfter.toISOString() : null,
      ],
    );

    await tx.query(
      `INSERT INTO revisions (
         id, article_id, version, payload, fingerprint,
         title_fingerprint, objective_fingerprint,
         author_provider, quality_score, review, created_at
       )
       VALUES ($1, $2, 1, $3::jsonb, $4, $5, $6, $7, $8, $9::jsonb, $10)`,
      [
        revisionId,
        articleId,
        JSON.stringify(articlePayload),
        gate.fingerprint,
        gate.titleFingerprint,
        gate.objectiveFingerprint,
        input.author_provider,
        reviewOutcome.computedScore,
        JSON.stringify(reviewVerdict),
        now.toISOString(),
      ],
    );

    await tx.query(
      `UPDATE articles
       SET status = 'published', current_revision = $1
       WHERE id = $2`,
      [revisionId, articleId],
    );

    for (const src of verifiedSources) {
      const existingSrc = await tx.query<{ id: string }>(
        `SELECT id FROM sources WHERE url = $1 AND evidence->>'evidence_id' = $2 LIMIT 1`,
        [src.url, src.evidence_id],
      );
      let sourceDbId = existingSrc.rows[0]?.id;
      if (!sourceDbId) {
        const evidenceHash = crypto
          .createHash("sha256")
          .update(`${src.url}\n${src.excerpt}`, "utf8")
          .digest("hex");
        const insertedSrc = await tx.query<{ id: string }>(
          `INSERT INTO sources (url, title, retrieved_at, evidence, license_note, evidence_hash)
           VALUES ($1, $2, $3, $4::jsonb, $5, $6)
           RETURNING id`,
          [
            src.url,
            src.title,
            now.toISOString(),
            JSON.stringify({
              evidence_id: src.evidence_id,
              section: src.section,
              excerpt: src.excerpt,
            }),
            "Manual import verified source",
            evidenceHash,
          ],
        );
        sourceDbId = insertedSrc.rows[0]?.id;
      }
      if (sourceDbId) {
        await tx.query(
          `INSERT INTO revision_sources (revision_id, source_id)
           VALUES ($1, $2)
           ON CONFLICT (revision_id, source_id) DO NOTHING`,
          [revisionId, sourceDbId],
        );
      }
    }

    await tx.query(
      `INSERT INTO audit_events (action, actor, details, created_at)
       VALUES ('admin.import.published', $1, $2::jsonb, $3)`,
      [
        options.actorUserId,
        JSON.stringify({
          request_id: options.requestId,
          article_id: articleId,
          revision_id: revisionId,
          author_provider: input.author_provider,
          reviewer_provider: reviewVerdict.provider,
          quality_score: reviewOutcome.computedScore,
          generation_day: generationDay,
          briefs_started_today: nextBriefs,
          first_publications_today: nextPubs,
        }),
        now.toISOString(),
      ],
    );

    return {
      capReached: false as const,
      articleId,
      revisionId,
      nextBriefs,
      nextPubs,
    };
  });

  if (result.capReached) {
    throw new ApiError(429, "RATE_LIMITED", "Daily 25/day article generation/publication cap reached.", {
      generation_day: generationDay,
      briefs_started: result.briefsStarted,
      first_publications: result.firstPublications,
      daily_cap: effectiveCap,
      retry_after_seconds: 3600,
    });
  }

  return {
    article_id: result.articleId,
    revision_id: result.revisionId,
    status: "published",
    generation_day: generationDay,
    quality_score: reviewOutcome.computedScore,
    author_provider: input.author_provider,
    reviewer_provider: reviewVerdict.provider,
    briefs_started_today: result.nextBriefs,
    first_publications_today: result.nextPubs,
    daily_cap: effectiveCap,
  };
}
