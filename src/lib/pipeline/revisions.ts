import crypto from "node:crypto";

import type { DbClient } from "@/lib/db/types";
import { getLocalDay } from "@/lib/feed/calendar";
import type { ReviewVerdict, SourceEvidence } from "@/lib/providers/types";
import type { ArticlePayload } from "@/lib/schemas/article";
import { reserveRevisionBudgetTx } from "./caps";
import {
  computeObjectiveFingerprint,
  computePayloadFingerprint,
  computeTitleFingerprint,
  runDeterministicGate,
} from "./gate";
import { evaluateReviewVerdict } from "./reviewer";

export interface PublishRevisionInput {
  articleId: string;
  payload: ArticlePayload;
  authorProvider: string;
  review: ReviewVerdict;
  verifiedSources: readonly SourceEvidence[];
  timezone: string;
  now?: Date;
  actor?: string;
  staleAfter?: Date | null;
}

export interface PublishRevisionResult {
  articleId: string;
  revisionId: string;
  version: number;
  previousRevisionId: string | null;
  fingerprint: string;
}

export interface WithdrawArticleResult {
  articleId: string;
  previousStatus: string;
  status: "withdrawn";
  withdrawnAt: string;
}

export interface ExpireStaleFrontierResult {
  expiredArticleIds: string[];
  checkedAt: string;
}

/**
 * Publishes a new revision for an existing article (G06):
 * - Preserves stable `article_id`, `first_published_at`, existing `revisions` history, and `bookmarks`
 * - Enforces deterministic gate & independent reviewer rubric
 * - Consumes `revision_jobs_started` (`<=5`/day) rather than `first_publications`
 * - Updates `articles.current_revision` and writes an audit event
 */
export async function publishArticleRevision(
  db: DbClient,
  input: PublishRevisionInput,
): Promise<PublishRevisionResult> {
  const now = input.now ?? new Date();
  const generationDay = getLocalDay(now, input.timezone);
  const actor = input.actor ?? "pipeline_worker";

  const conceptsRes = await db.query<{ id: string }>("SELECT id FROM concepts");
  const knownConceptIds = new Set(conceptsRes.rows.map((r) => r.id));

  const gate = runDeterministicGate(input.payload, {
    verifiedSources: input.verifiedSources,
    knownConceptIds,
    // Revision intentionally updates an existing article, so do not block on its own previous fingerprint
    existingCorpus: [],
  });
  if (!gate.passed) {
    throw new Error(`Revision failed deterministic gate: ${gate.errors.join("; ")}`);
  }

  const evaluatedReview = evaluateReviewVerdict(input.review, {
    authorProviderId: input.authorProvider,
    verifiedSources: input.verifiedSources,
  });
  if (!evaluatedReview.approved) {
    throw new Error(`Revision failed independent review: ${evaluatedReview.reasons.join("; ")}`);
  }

  return db.transaction(async (tx) => {
    const budget = await reserveRevisionBudgetTx(tx, {
      generationDay,
      timezone: input.timezone,
    });
    if (!budget.granted) {
      throw new Error(
        `Daily revision budget exhausted (${budget.revisionJobsStartedToday}/${budget.dailyCap})`,
      );
    }

    const articleRes = await tx.query<{
      id: string;
      status: string;
      current_revision: string | null;
    }>(
      `SELECT id, status, current_revision
       FROM articles
       WHERE id = $1
       FOR UPDATE`,
      [input.articleId],
    );
    const article = articleRes.rows[0];
    if (!article) {
      throw new Error(`Article not found: ${input.articleId}`);
    }

    const maxVerRes = await tx.query<{ max_ver: number }>(
      `SELECT COALESCE(MAX(version), 0)::int AS max_ver
       FROM revisions
       WHERE article_id = $1`,
      [input.articleId],
    );
    const nextVersion = Number(maxVerRes.rows[0]?.max_ver ?? 0) + 1;
    const revisionId = crypto.randomUUID();

    const fingerprint = computePayloadFingerprint(input.payload);
    const titleFingerprint = computeTitleFingerprint(input.payload.title);
    const objectiveFingerprint = computeObjectiveFingerprint(
      input.payload.primary_concept,
      input.payload.learning_objectives,
    );

    await tx.query(
      `INSERT INTO revisions (
         id, article_id, version, payload, fingerprint,
         title_fingerprint, objective_fingerprint,
         author_provider, quality_score, review, created_at
       )
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10::jsonb, $11)`,
      [
        revisionId,
        input.articleId,
        nextVersion,
        JSON.stringify(input.payload),
        fingerprint,
        titleFingerprint,
        objectiveFingerprint,
        input.authorProvider,
        evaluatedReview.computedScore,
        JSON.stringify(input.review),
        now.toISOString(),
      ],
    );

    // Persist and link verified sources for the new revision
    for (const src of input.verifiedSources) {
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
            "Verified source reference",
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
      `UPDATE articles
       SET current_revision = $1,
           status = 'published',
           withdrawal_reason = NULL,
           stale_after = COALESCE($2, stale_after)
       WHERE id = $3`,
      [revisionId, input.staleAfter ? input.staleAfter.toISOString() : null, input.articleId],
    );

    await tx.query(
      `INSERT INTO audit_events (action, actor, details, created_at)
       VALUES ('article.revision_published', $1, $2::jsonb, $3)`,
      [
        actor,
        JSON.stringify({
          article_id: input.articleId,
          revision_id: revisionId,
          previous_revision_id: article.current_revision,
          previous_status: article.status,
          version: nextVersion,
          quality_score: evaluatedReview.computedScore,
        }),
        now.toISOString(),
      ],
    );

    return {
      articleId: input.articleId,
      revisionId,
      version: nextVersion,
      previousRevisionId: article.current_revision,
      fingerprint,
    };
  });
}

/**
 * Withdraws an article immediately from active feed eligibility while preserving
 * its `revisions` history and user `bookmarks` (G06).
 */
export async function withdrawArticle(
  db: DbClient,
  params: {
    articleId: string;
    reason: string;
    actor?: string;
    now?: Date;
  },
): Promise<WithdrawArticleResult> {
  const now = params.now ?? new Date();
  const actor = params.actor ?? "editorial_operator";

  return db.transaction(async (tx) => {
    const existing = await tx.query<{ id: string; status: string }>(
      `SELECT id, status FROM articles WHERE id = $1 FOR UPDATE`,
      [params.articleId],
    );
    const row = existing.rows[0];
    if (!row) {
      throw new Error(`Article not found: ${params.articleId}`);
    }

    await tx.query(
      `UPDATE articles SET status = 'withdrawn', withdrawal_reason = $2 WHERE id = $1`,
      [params.articleId, params.reason],
    );

    await tx.query(
      `INSERT INTO audit_events (action, actor, details, created_at)
       VALUES ('article.withdrawn', $1, $2::jsonb, $3)`,
      [
        actor,
        JSON.stringify({
          article_id: params.articleId,
          previous_status: row.status,
          reason: params.reason,
        }),
        now.toISOString(),
      ],
    );

    return {
      articleId: params.articleId,
      previousStatus: row.status,
      status: "withdrawn",
      withdrawnAt: now.toISOString(),
    };
  });
}

/**
 * Archives stale frontier discovery articles whose `stale_after <= now` so they
 * are removed from active feed eligibility while preserving revision history & bookmarks (G06).
 */
export async function expireStaleFrontierArticles(
  db: DbClient,
  options: { now?: Date; actor?: string } = {},
): Promise<ExpireStaleFrontierResult> {
  const now = options.now ?? new Date();
  const actor = options.actor ?? "pipeline_sweeper";

  return db.transaction(async (tx) => {
    const staleRes = await tx.query<{ id: string }>(
      `UPDATE articles
       SET status = 'archived'
       WHERE category = 'discovery'
         AND status = 'published'
         AND stale_after IS NOT NULL
         AND stale_after <= $1
       RETURNING id`,
      [now.toISOString()],
    );

    const expiredArticleIds = staleRes.rows.map((r) => r.id);
    if (expiredArticleIds.length > 0) {
      await tx.query(
        `INSERT INTO audit_events (action, actor, details, created_at)
         VALUES ('article.stale_frontier_expired', $1, $2::jsonb, $3)`,
        [
          actor,
          JSON.stringify({
            expired_count: expiredArticleIds.length,
            article_ids: expiredArticleIds,
          }),
          now.toISOString(),
        ],
      );
    }

    return {
      expiredArticleIds,
      checkedAt: now.toISOString(),
    };
  });
}
