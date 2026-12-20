import { ApiError } from "@/lib/api/errors";
import { setTransactionUserContext, type AuthSession } from "@/lib/auth";
import { HARD_LIMITS } from "@/lib/config/schema";
import type { DbClient, DbTxClient } from "@/lib/db";
import type { ArticlePayload } from "@/lib/schemas/article";
import { DEFAULT_USER_PREFERENCES } from "@/lib/ui/preferences";
import type { FeedItem, FeedResponse, ReasonCode, UserPreferences } from "@/lib/ui/types";
import { resolveActiveFeedDay } from "./calendar";
import { decodeFeedCursor, encodeFeedCursor } from "./cursor";
import {
  selectNextSlots,
  type CandidateArticle,
  type CommittedSlotSummary,
} from "./ranker";

export const DEFAULT_FEED_PAGE_LIMIT = 10;
export const MAX_FEED_PAGE_LIMIT = 20;

// In-process per-user lock to prevent concurrent Promise.all PGlite transactions from interleaving
const userFeedLocks = new Map<string, Promise<unknown>>();

async function withUserFeedLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const prev = userFeedLocks.get(userId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const next = prev.then(() => gate);
  userFeedLocks.set(userId, next);

  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (userFeedLocks.get(userId) === next) {
      userFeedLocks.delete(userId);
    }
  }
}

export function sanitizeArticlePayloadForClient(
  payload: ArticlePayload,
  options: { assessmentsEnabled: boolean; includeAnswerKey?: boolean },
): ArticlePayload {
  if (!options.assessmentsEnabled) {
    const rest = { ...payload };
    delete rest.assessment;
    const nonAssessmentSlides = rest.slides.filter((slide) => slide.type !== "assessment");
    if (nonAssessmentSlides.length > 0) {
      rest.slides = nonAssessmentSlides;
    }
    return rest;
  }

  if (!payload.assessment || options.includeAnswerKey) {
    return payload;
  }

  // M01: Omit answer key (correct_option and explanation) from initial article/feed payload
  const sanitizedAssessment = {
    question: payload.assessment.question,
    options: payload.assessment.options,
  } as ArticlePayload["assessment"];

  return {
    ...payload,
    assessment: sanitizedAssessment,
  };
}

export async function loadUserPreferences(
  tx: DbTxClient,
  userId: string,
): Promise<{ version: number; config: UserPreferences }> {
  const res = await tx.query<{ version: number; config: Partial<UserPreferences> }>(
    `SELECT version, config
     FROM preferences
     WHERE user_id = $1`,
    [userId],
  );
  const row = res.rows[0];
  if (!row) {
    return { version: 1, config: { ...DEFAULT_USER_PREFERENCES } };
  }
  return {
    version: row.version,
    config: {
      ...DEFAULT_USER_PREFERENCES,
      ...row.config,
      domain_weights: {
        ...DEFAULT_USER_PREFERENCES.domain_weights,
        ...(row.config.domain_weights ?? {}),
      },
    },
  };
}

async function loadCandidatesForUser(
  tx: DbTxClient,
  userId: string,
  now: Date,
): Promise<CandidateArticle[]> {
  // Fetch all published articles with valid current revision
  const articlesRes = await tx.query<{
    article_id: string;
    revision_id: string;
    revision_version: number;
    category: "cs_fundamentals" | "cs_applied" | "discovery";
    domain: string;
    concept_id: string | null;
    first_published_at: string | null;
    payload: ArticlePayload;
    quality_score: string | number | null;
    concept_metadata: Record<string, unknown> | null;
  }>(
    `SELECT
       a.id AS article_id,
       r.id AS revision_id,
       r.version AS revision_version,
       a.category,
       a.domain,
       a.concept_id,
       a.first_published_at,
       r.payload,
       r.quality_score,
       c.metadata AS concept_metadata
     FROM articles a
     JOIN revisions r ON r.id = a.current_revision
     LEFT JOIN concepts c ON c.id = a.concept_id
     WHERE a.status = 'published' AND a.current_revision IS NOT NULL`,
  );

  // Reading state for user
  const readingRes = await tx.query<{
    article_id: string;
    first_exposed_at: string | null;
    completed_at: string | null;
  }>(
    `SELECT article_id, first_exposed_at, completed_at
     FROM reading_state
     WHERE user_id = $1`,
    [userId],
  );
  const readingMap = new Map(readingRes.rows.map((r) => [r.article_id, r]));

  // Mastery for user
  const masteryRes = await tx.query<{
    concept_id: string;
    evidence_level: number;
    evidence: Record<string, unknown>;
    due_at: string | null;
  }>(
    `SELECT concept_id, evidence_level, evidence, due_at
     FROM mastery
     WHERE user_id = $1`,
    [userId],
  );
  const masteryMap = new Map(masteryRes.rows.map((r) => [r.concept_id, r]));

  // Prerequisite edges
  const edgesRes = await tx.query<{ from_id: string; to_id: string }>(
    `SELECT from_id, to_id
     FROM concept_edges
     WHERE kind = 'prerequisite'`,
  );
  const prereqsByConcept = new Map<string, string[]>();
  for (const edge of edgesRes.rows) {
    // from_id is prerequisite of to_id
    const list = prereqsByConcept.get(edge.to_id) ?? [];
    list.push(edge.from_id);
    prereqsByConcept.set(edge.to_id, list);
  }

  // Recent 48h concept exposures from reading_state
  const cutoff48h = new Date(now.getTime() - 48 * 60 * 60 * 1000);
  const recentConceptsRes = await tx.query<{ concept_id: string }>(
    `SELECT DISTINCT a.concept_id
     FROM reading_state rs
     JOIN articles a ON a.id = rs.article_id
     WHERE rs.user_id = $1
       AND a.concept_id IS NOT NULL
       AND rs.first_exposed_at >= $2`,
    [userId, cutoff48h.toISOString()],
  );
  const recentConceptSet = new Set(recentConceptsRes.rows.map((r) => r.concept_id));

  // User EWMA interest by domain
  const interestRes = await tx.query<{ domain: string; score: number }>(
    `SELECT domain, score
     FROM user_interest
     WHERE user_id = $1`,
    [userId],
  );
  const interestMap = new Map(interestRes.rows.map((r) => [r.domain, Number(r.score)]));

  return articlesRes.rows.map((row) => {
    const read = readingMap.get(row.article_id);
    const mastery = row.concept_id ? masteryMap.get(row.concept_id) : undefined;

    let prerequisiteReadiness = 0.5;
    if (row.concept_id) {
      const prereqs = prereqsByConcept.get(row.concept_id);
      if (!prereqs || prereqs.length === 0) {
        prerequisiteReadiness = 1.0;
      } else {
        const met = prereqs.filter((pid) => (masteryMap.get(pid)?.evidence_level ?? 0) >= 2).length;
        prerequisiteReadiness = met / prereqs.length;
      }
    }

    const metaInterview =
      row.concept_metadata && typeof row.concept_metadata.interview_relevance === "number"
        ? row.concept_metadata.interview_relevance
        : 0.5;

    let isDueReinforcement = false;
    let overdueDays = 0;
    let priorFailures = 0;
    if (mastery?.due_at) {
      const dueTime = new Date(mastery.due_at).getTime();
      if (dueTime <= now.getTime()) {
        isDueReinforcement = true;
        overdueDays = Math.max(0, (now.getTime() - dueTime) / (1000 * 60 * 60 * 24));
      }
    }
    if (mastery?.evidence && typeof mastery.evidence.failures === "number") {
      priorFailures = mastery.evidence.failures;
    }

    const qualityScore =
      row.quality_score !== null && row.quality_score !== undefined
        ? Number(row.quality_score)
        : null;

    return {
      articleId: row.article_id,
      revisionId: row.revision_id,
      revisionVersion: row.revision_version,
      category: row.category,
      domain: row.domain,
      conceptId: row.concept_id,
      qualityScore: Number.isFinite(qualityScore) ? qualityScore : null,
      firstPublishedAt: row.first_published_at ? new Date(row.first_published_at) : null,
      payload: row.payload,
      completed: Boolean(read?.completed_at),
      exposed: Boolean(read?.first_exposed_at),
      recentConceptExposure48h: Boolean(row.concept_id && recentConceptSet.has(row.concept_id)),
      evidenceLevel: row.concept_id ? (mastery?.evidence_level ?? 0) : null,
      prerequisiteReadiness,
      interviewRelevance: metaInterview,
      domainInterest: interestMap.get(row.domain) ?? 0.5,
      discoveryAdjacency: 0.5,
      isDueReinforcement,
      overdueDays,
      priorFailures,
    };
  });
}

export interface GetFeedOptions {
  cursor?: string | null;
  limit?: number;
  dailyMax?: number;
  now?: Date;
  hideInteracted?: boolean;
}

export async function getFeedPage(
  db: DbClient,
  auth: AuthSession,
  options: GetFeedOptions = {},
): Promise<FeedResponse & { next_cursor: string | null }> {
  const limit = options.limit ?? DEFAULT_FEED_PAGE_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_FEED_PAGE_LIMIT) {
    throw new ApiError(
      400,
      "VALIDATION_ERROR",
      `limit must be an integer between 1 and ${MAX_FEED_PAGE_LIMIT}.`,
    );
  }

  const dailyMax = Math.min(HARD_LIMITS.MAX_DAILY_FEED, options.dailyMax ?? HARD_LIMITS.MAX_DAILY_FEED);
  const now = options.now ?? new Date();

  let decodedCursor: { userId: string; day: string; position: number } | null = null;
  if (options.cursor) {
    decodedCursor = decodeFeedCursor(options.cursor);
    if (decodedCursor.userId !== auth.userId) {
      throw new ApiError(403, "FORBIDDEN", "Feed cursor does not belong to the authenticated user.");
    }
  }

  return withUserFeedLock(auth.userId, async () => {
    return db.transaction(async (tx) => {
      await setTransactionUserContext(tx, auth.userId);

      // Load current user timezone & preferences
      const userRes = await tx.query<{ timezone: string }>(
        "SELECT timezone FROM app_users WHERE id = $1 FOR UPDATE",
        [auth.userId],
      );
      const preferredTz = userRes.rows[0]?.timezone ?? auth.timezone;
      const { version: prefsVersion, config: preferences } = await loadUserPreferences(
        tx,
        auth.userId,
      );

      const resolvedDay = await resolveActiveFeedDay(tx, auth.userId, preferredTz, now);

      // Stale cursor check (F05)
      if (decodedCursor && decodedCursor.day !== resolvedDay.day) {
        throw new ApiError(
          409,
          "STALE_CURSOR",
          `Feed cursor is from ${decodedCursor.day}, but active local day is ${resolvedDay.day}.`,
          {
            rollover: {
              cursor_day: decodedCursor.day,
              current_day: resolvedDay.day,
              timezone: resolvedDay.timezone,
            },
          },
        );
      }

      // Ensure feed_days row exists and lock it for transactional slot allocation (F04)
      await tx.query(
        `INSERT INTO feed_days (user_id, day, timezone, prefs_version)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id, day) DO NOTHING`,
        [auth.userId, resolvedDay.day, resolvedDay.timezone, prefsVersion],
      );
      await tx.query(
        `SELECT user_id, day
         FROM feed_days
         WHERE user_id = $1 AND day = $2
         FOR UPDATE`,
        [auth.userId, resolvedDay.day],
      );

      // Read already committed slots for this day
      const existingRes = await tx.query<{
        position: number;
        article_id: string;
        category: "cs_fundamentals" | "cs_applied" | "discovery";
        domain: string;
        reinforcement: boolean;
      }>(
        `SELECT fs.position, fs.article_id, a.category, a.domain, fs.reinforcement
         FROM feed_slots fs
         JOIN articles a ON a.id = fs.article_id
         WHERE fs.user_id = $1 AND fs.day = $2
         ORDER BY fs.position ASC`,
        [auth.userId, resolvedDay.day],
      );

      const existingSlots: CommittedSlotSummary[] = existingRes.rows.map((r) => ({
        position: r.position,
        articleId: r.article_id,
        category: r.category,
        domain: r.domain,
        reinforcement: Boolean(r.reinforcement),
      }));

      const startPos = decodedCursor ? decodedCursor.position + 1 : 1;
      const targetEndPos = Math.min(dailyMax, startPos + limit - 1);

      let shortage: string | null = null;
      if (startPos <= dailyMax && targetEndPos > existingSlots.length) {
        const candidates = await loadCandidatesForUser(tx, auth.userId, now);
        const selection = selectNextSlots({
          userId: auth.userId,
          day: resolvedDay.day,
          preferences,
          dailyMax,
          existingSlots,
          targetEndPosition: targetEndPos,
          candidates,
          now,
        });
        shortage = selection.shortage;

        for (const slot of selection.selected) {
          await tx.query(
            `INSERT INTO feed_slots (
               user_id, day, position, article_id, revision_id, reason_codes, reinforcement
             )
             VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
             ON CONFLICT DO NOTHING`,
            [
              auth.userId,
              resolvedDay.day,
              slot.position,
              slot.articleId,
              slot.revisionId,
              JSON.stringify({ codes: slot.reasonCodes, whyThisPost: slot.whyThisPost }),
              slot.reinforcement,
            ],
          );
        }
      }

      // Fetch the committed slice for this page
      const hideInteractedClause = options.hideInteracted
        ? `
           AND rs.completed_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM interactions ix
             WHERE ix.user_id = fs.user_id
               AND ix.article_id = fs.article_id
               AND ix.event_type IN ('complete', 'skip')
           )
           AND COALESCE((
             SELECT ix.event_type
             FROM interactions ix
             WHERE ix.user_id = fs.user_id
               AND ix.article_id = fs.article_id
               AND ix.event_type IN ('like', 'unlike')
             ORDER BY ix.created_at DESC
             LIMIT 1
           ), '') <> 'like'`
        : "";

      const pageRes = await tx.query<{
        position: number;
        article_id: string;
        revision_id: string;
        revision_version: number;
        status: string;
        withdrawal_reason: string | null;
        first_published_at: string | null;
        payload: ArticlePayload;
        reason_codes: { codes?: ReasonCode[]; whyThisPost?: string } | ReasonCode[];
        reinforcement: boolean;
        is_saved: boolean;
        progress: Record<string, unknown> | null;
      }>(
        `SELECT
           fs.position,
           fs.article_id,
           fs.revision_id,
           r.version AS revision_version,
           a.status,
           a.withdrawal_reason,
           a.first_published_at,
           r.payload,
           fs.reason_codes,
           fs.reinforcement,
           (b.article_id IS NOT NULL) AS is_saved,
           rs.progress
         FROM feed_slots fs
         JOIN articles a ON a.id = fs.article_id
         JOIN revisions r ON r.id = fs.revision_id
         LEFT JOIN bookmarks b ON b.user_id = fs.user_id AND b.article_id = fs.article_id
         LEFT JOIN reading_state rs ON rs.user_id = fs.user_id AND rs.article_id = fs.article_id
         WHERE fs.user_id = $1
           AND fs.day = $2
           AND fs.position BETWEEN $3 AND $4${hideInteractedClause}
         ORDER BY fs.position ASC`,
        [auth.userId, resolvedDay.day, startPos, targetEndPos],
      );

      const totalCommittedRes = await tx.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM feed_slots
         WHERE user_id = $1 AND day = $2`,
        [auth.userId, resolvedDay.day],
      );
      const totalCommitted = Number(totalCommittedRes.rows[0]?.cnt ?? 0);

      const items: FeedItem[] = pageRes.rows.map((row) => {
        const storedReason = row.reason_codes;
        const reasonCodes: ReasonCode[] = Array.isArray(storedReason)
          ? storedReason
          : (storedReason?.codes ?? []);
        const whyThisPost =
          !Array.isArray(storedReason) && storedReason?.whyThisPost
            ? storedReason.whyThisPost
            : "Selected based on your topic weights and learning progression.";

        const sanitizedPayload = sanitizeArticlePayloadForClient(row.payload, {
          assessmentsEnabled: preferences.assessments,
          includeAnswerKey: false,
        });

        return {
          position: row.position,
          saved: row.is_saved,
          progress: row.progress ?? {},
          reason_codes: reasonCodes,
          article: {
            id: row.article_id,
            revisionId: row.revision_id,
            revisionNumber: row.revision_version,
            reviewStatus: "reviewed_fixture",
            publishedAt: row.first_published_at ?? now.toISOString(),
            withdrawn: row.status === "withdrawn",
            withdrawalReason: row.withdrawal_reason ?? undefined,
            reasonCodes,
            whyThisPost,
            isReinforcement: Boolean(row.reinforcement),
            payload: sanitizedPayload,
          },
        };
      });

      const lastItem = items[items.length - 1];
      const remaining = Math.max(0, dailyMax - totalCommitted);
      const hasMorePotential =
        lastItem !== undefined && lastItem.position < dailyMax && shortage === null;

      const nextCursor = hasMorePotential
        ? encodeFeedCursor({
            userId: auth.userId,
            day: resolvedDay.day,
            position: lastItem.position,
          })
        : null;

      return {
        day: resolvedDay.day,
        timezone: resolvedDay.timezone,
        items,
        nextCursor,
        next_cursor: nextCursor,
        remaining,
        shortage,
      };
    });
  });
}
