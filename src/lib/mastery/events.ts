import { z } from "zod";

import { ApiError } from "@/lib/api/errors";
import { setTransactionUserContext, type AuthSession } from "@/lib/auth";
import type { DbClient } from "@/lib/db";
import type { ArticlePayload } from "@/lib/schemas/article";

export const EWMA_ALPHA = 0.1;
export const MAX_ACTIVE_MS_PER_EVENT = 3_600_000;
export const MEANINGFUL_READ_MIN_ACTIVE_MS = 15_000;
export const MEANINGFUL_READ_SLIDE_RATIO = 0.75;

const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const userEventSchema = z
  .object({
    event_id: z.string().regex(uuidRegex, "event_id must be a valid UUID"),
    article_id: z.string().regex(uuidRegex, "article_id must be a valid UUID"),
    revision_id: z.string().regex(uuidRegex, "revision_id must be a valid UUID").optional(),
    type: z.enum([
      "seen",
      "slide_view",
      "complete",
      "save",
      "unsave",
      "like",
      "unlike",
      "skip",
      "assessment_answer",
    ]),
    slide_index: z.number().int().min(0).max(50).optional(),
    active_ms: z.number().int().min(0).max(MAX_ACTIVE_MS_PER_EVENT).optional(),
    selected_option: z.number().int().min(0).max(10).optional(),
    client_at: z.string().min(1).max(64),
  })
  .strict();

export type UserEventInput = z.infer<typeof userEventSchema>;

export interface RecordEventResult {
  ok: true;
  event_id: string;
  deduplicated: boolean;
  allocated_offline_slots: 0;
  meaningful_read: boolean;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

export function computeEwmaInterest(currentScore: number, signal: number): number {
  return clamp01((1 - EWMA_ALPHA) * currentScore + EWMA_ALPHA * signal);
}

export async function recordUserEvent(
  db: DbClient,
  auth: AuthSession,
  input: UserEventInput,
  now: Date = new Date(),
): Promise<RecordEventResult> {
  return db.transaction(async (tx) => {
    await setTransactionUserContext(tx, auth.userId);

    // Verify article exists
    const articleRes = await tx.query<{
      id: string;
      domain: string;
      concept_id: string | null;
      current_revision: string | null;
      payload: ArticlePayload | null;
    }>(
      `SELECT a.id, a.domain, a.concept_id, a.current_revision, r.payload
       FROM articles a
       LEFT JOIN revisions r ON r.id = COALESCE($2::uuid, a.current_revision)
       WHERE a.id = $1`,
      [input.article_id, input.revision_id ?? null],
    );

    const article = articleRes.rows[0];
    if (!article) {
      throw new ApiError(404, "NOT_FOUND", "Article not found.");
    }

    const resolvedRevisionId = input.revision_id ?? article.current_revision;

    // Idempotent insert by (user_id, event_id)
    const insertRes = await tx.query<{ event_id: string }>(
      `INSERT INTO interactions (
         user_id, event_id, article_id, revision_id, event_type, payload, created_at
       )
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
       ON CONFLICT (user_id, event_id) DO NOTHING
       RETURNING event_id`,
      [
        auth.userId,
        input.event_id,
        input.article_id,
        resolvedRevisionId,
        input.type,
        JSON.stringify({
          slide_index: input.slide_index ?? null,
          active_ms: input.active_ms ?? 0,
          selected_option: input.selected_option ?? null,
          client_at: input.client_at,
        }),
        now.toISOString(),
      ],
    );

    if (insertRes.rowCount === 0) {
      return {
        ok: true,
        event_id: input.event_id,
        deduplicated: true,
        allocated_offline_slots: 0,
        meaningful_read: false,
      };
    }

    // Track seen vs meaningful read in reading_state
    const existingStateRes = await tx.query<{
      first_exposed_at: string | null;
      completed_at: string | null;
      progress: {
        last_slide?: number;
        viewed_slides?: number[];
        active_ms?: number;
        exposure_count?: number;
      };
    }>(
      `SELECT first_exposed_at, completed_at, progress
       FROM reading_state
       WHERE user_id = $1 AND article_id = $2
       FOR UPDATE`,
      [auth.userId, input.article_id],
    );

    const prevState = existingStateRes.rows[0];
    const prevProgress = prevState?.progress ?? {};
    const viewedSet = new Set<number>(
      Array.isArray(prevProgress.viewed_slides) ? prevProgress.viewed_slides : [],
    );
    if (typeof input.slide_index === "number") {
      viewedSet.add(input.slide_index);
    }

    const totalActiveMs = (prevProgress.active_ms ?? 0) + (input.active_ms ?? 0);
    const lastSlide =
      typeof input.slide_index === "number"
        ? input.slide_index
        : (prevProgress.last_slide ?? 0);

    const totalSlides = article.payload?.slides.length ?? 1;
    const slideCoverage = viewedSet.size / Math.max(1, totalSlides);
    const isMeaningfulReadNow =
      input.type === "complete" ||
      (slideCoverage >= MEANINGFUL_READ_SLIDE_RATIO &&
        totalActiveMs >= MEANINGFUL_READ_MIN_ACTIVE_MS);

    const wasAlreadyExposed = Boolean(prevState?.first_exposed_at);
    const wasAlreadyCompleted = Boolean(prevState?.completed_at);

    const firstExposedAt =
      prevState?.first_exposed_at ??
      (input.type !== "unlike" && input.type !== "unsave" ? now.toISOString() : null);

    const completedAt =
      prevState?.completed_at ?? (isMeaningfulReadNow ? now.toISOString() : null);

    const nextProgress = {
      last_slide: lastSlide,
      viewed_slides: Array.from(viewedSet).sort((a, b) => a - b),
      active_ms: totalActiveMs,
      exposure_count:
        (prevProgress.exposure_count ?? 0) +
        (isMeaningfulReadNow && !wasAlreadyCompleted ? 1 : 0),
    };

    await tx.query(
      `INSERT INTO reading_state (user_id, article_id, first_exposed_at, completed_at, progress)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT (user_id, article_id)
       DO UPDATE SET
         first_exposed_at = COALESCE(reading_state.first_exposed_at, EXCLUDED.first_exposed_at),
         completed_at = COALESCE(reading_state.completed_at, EXCLUDED.completed_at),
         progress = EXCLUDED.progress`,
      [
        auth.userId,
        input.article_id,
        firstExposedAt,
        completedAt,
        JSON.stringify(nextProgress),
      ],
    );

    // Sync bookmarks if event type is save / unsave
    if (input.type === "save") {
      const revVerRes = await tx.query<{ version: number }>(
        "SELECT version FROM revisions WHERE id = $1",
        [resolvedRevisionId],
      );
      const revVer = revVerRes.rows[0]?.version ?? 1;
      await tx.query(
        `INSERT INTO bookmarks (user_id, article_id, saved_revision_number)
         VALUES ($1, $2, $3)
         ON CONFLICT (user_id, article_id) DO NOTHING`,
        [auth.userId, input.article_id, revVer],
      );
    } else if (input.type === "unsave") {
      await tx.query(
        "DELETE FROM bookmarks WHERE user_id = $1 AND article_id = $2",
        [auth.userId, input.article_id],
      );
    }

    // EWMA interest updates (alpha = 0.1). Never infers mastery!
    let interestSignal: number | null = null;
    if (input.type === "like" || input.type === "save") {
      interestSignal = 1.0;
    } else if (input.type === "unlike" || input.type === "unsave") {
      interestSignal = 0.45;
    } else if (input.type === "skip" && wasAlreadyExposed) {
      interestSignal = 0.25;
    }

    if (interestSignal !== null) {
      const currInterestRes = await tx.query<{ score: number }>(
        "SELECT score FROM user_interest WHERE user_id = $1 AND domain = $2 FOR UPDATE",
        [auth.userId, article.domain],
      );
      const prevScore = currInterestRes.rows[0] ? Number(currInterestRes.rows[0].score) : 0.5;
      const nextScore = computeEwmaInterest(prevScore, interestSignal);
      await tx.query(
        `INSERT INTO user_interest (user_id, domain, score, updated_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id, domain)
         DO UPDATE SET score = EXCLUDED.score, updated_at = EXCLUDED.updated_at`,
        [auth.userId, article.domain, nextScore, now.toISOString()],
      );
    }

    // M01: Meaningful read promotes unseen(0) -> exposed(1), and repeated meaningful exposure -> familiar(2).
    // Reading, dwell, or likes NEVER promote to understood(3), retained(4), or applied(5).
    if (isMeaningfulReadNow && !wasAlreadyCompleted && article.concept_id) {
      const masteryRes = await tx.query<{
        evidence_level: number;
        evidence: Record<string, unknown>;
      }>(
        `SELECT evidence_level, evidence
         FROM mastery
         WHERE user_id = $1 AND concept_id = $2
         FOR UPDATE`,
        [auth.userId, article.concept_id],
      );

      const existing = masteryRes.rows[0];
      const prevLevel = existing?.evidence_level ?? 0;
      const prevEvidence = existing?.evidence ?? {};
      const exposureCount =
        (typeof prevEvidence.exposure_count === "number" ? prevEvidence.exposure_count : 0) + 1;

      let nextLevel = prevLevel;
      if (prevLevel === 0) {
        nextLevel = 1; // exposed
      } else if (prevLevel === 1 && exposureCount >= 2) {
        nextLevel = 2; // familiar
      }
      // Strictly cap read-based promotion at level 2 (familiar)
      nextLevel = Math.max(prevLevel, Math.min(2, nextLevel));

      const nextEvidence = {
        ...prevEvidence,
        exposure_count: exposureCount,
        last_exposure_at: now.toISOString(),
      };

      await tx.query(
        `INSERT INTO mastery (user_id, concept_id, evidence_level, evidence)
         VALUES ($1, $2, $3, $4::jsonb)
         ON CONFLICT (user_id, concept_id)
         DO UPDATE SET
           evidence_level = EXCLUDED.evidence_level,
           evidence = EXCLUDED.evidence`,
        [auth.userId, article.concept_id, nextLevel, JSON.stringify(nextEvidence)],
      );
    }

    return {
      ok: true,
      event_id: input.event_id,
      deduplicated: false,
      allocated_offline_slots: 0,
      meaningful_read: isMeaningfulReadNow,
    };
  });
}
