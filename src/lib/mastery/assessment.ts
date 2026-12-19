import { z } from "zod";

import { ApiError } from "@/lib/api/errors";
import { setTransactionUserContext, type AuthSession } from "@/lib/auth";
import type { DbClient } from "@/lib/db";
import { loadUserPreferences, resolveActiveFeedDay } from "@/lib/feed";
import type { ArticlePayload } from "@/lib/schemas/article";
import type { MasteryEvidenceLevel } from "@/lib/ui/types";

export const SPACED_REVIEW_INTERVAL_DAYS = [1, 3, 7, 14, 30, 60] as const;
export const RETENTION_MIN_DELAY_DAYS = 7;

export const EVIDENCE_LEVEL_LABELS: readonly MasteryEvidenceLevel[] = [
  "unseen",
  "exposed",
  "familiar",
  "understood",
  "retained",
  "applied",
];

export function evidenceLevelToLabel(level: number): MasteryEvidenceLevel {
  return EVIDENCE_LEVEL_LABELS[Math.max(0, Math.min(5, level))] ?? "unseen";
}

export const assessmentAnswerSchema = z
  .object({
    choice: z.number().int().min(0).max(10),
    question_version: z.number().int().min(1).max(100).default(1),
    revealed_before_answer: z.boolean().default(false),
    rubric_passed: z.boolean().default(false),
  })
  .strict();

export type AssessmentAnswerInput = z.infer<typeof assessmentAnswerSchema>;

export interface UpdatedEvidenceSummary {
  concept_id: string | null;
  evidence_level: number;
  evidence_label: MasteryEvidenceLevel;
  due_at: string | null;
  review_stage: number;
  successes: number;
  failures: number;
}

export interface AssessmentAnswerResult {
  ok: true;
  article_id: string;
  revision_id: string;
  question_version: number;
  answered_day: string;
  correct: boolean;
  correct_option: number;
  explanation: string;
  credited: boolean;
  deduplicated: boolean;
  updated_evidence: UpdatedEvidenceSummary;
}

function addDays(base: Date, days: number): Date {
  return new Date(base.getTime() + days * 24 * 60 * 60 * 1000);
}

export async function submitAssessmentAnswer(
  db: DbClient,
  auth: AuthSession,
  articleId: string,
  input: AssessmentAnswerInput,
  now: Date = new Date(),
): Promise<AssessmentAnswerResult> {
  return db.transaction(async (tx) => {
    await setTransactionUserContext(tx, auth.userId);

    // Check preferences — F10: if assessments disabled, reject quiz submission
    const { version: prefsVersion, config: prefs } = await loadUserPreferences(tx, auth.userId);
    if (!prefs.assessments) {
      throw new ApiError(
        400,
        "VALIDATION_ERROR",
        "Assessments are disabled in your preferences.",
      );
    }

    // Load article & current revision
    const articleRes = await tx.query<{
      id: string;
      status: string;
      concept_id: string | null;
      revision_id: string;
      payload: ArticlePayload;
    }>(
      `SELECT a.id, a.status, a.concept_id, r.id AS revision_id, r.payload
       FROM articles a
       JOIN revisions r ON r.id = a.current_revision
       WHERE a.id = $1`,
      [articleId],
    );

    const article = articleRes.rows[0];
    if (!article) {
      throw new ApiError(404, "NOT_FOUND", "Article not found.");
    }
    if (article.status === "withdrawn") {
      throw new ApiError(409, "CONFLICT", "Cannot answer assessment for a withdrawn article.");
    }
    const assessment = article.payload.assessment;
    if (!assessment) {
      throw new ApiError(404, "NOT_FOUND", "Article does not have an assessment.");
    }
    if (input.choice >= assessment.options.length) {
      throw new ApiError(400, "VALIDATION_ERROR", "Selected choice is out of bounds.");
    }

    const userRes = await tx.query<{ timezone: string }>(
      "SELECT timezone FROM app_users WHERE id = $1",
      [auth.userId],
    );
    const tz = userRes.rows[0]?.timezone ?? auth.timezone;
    const resolvedDay = await resolveActiveFeedDay(tx, auth.userId, tz, now);
    await tx.query(
      `INSERT INTO feed_days (user_id, day, timezone, prefs_version)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, day) DO NOTHING`,
      [auth.userId, resolvedDay.day, resolvedDay.timezone, prefsVersion],
    );
    const answeredDay = resolvedDay.day;

    // Check existing credited attempt for (user, article, revision, question_version, answered_day)
    const existingAttemptRes = await tx.query<{
      selected_option: number;
      correct: boolean;
    }>(
      `SELECT selected_option, correct
       FROM assessment_attempts
       WHERE user_id = $1
         AND article_id = $2
         AND revision_id = $3
         AND question_version = $4
         AND answered_day = $5`,
      [auth.userId, article.id, article.revision_id, input.question_version, answeredDay],
    );

    const existingAttempt = existingAttemptRes.rows[0];

    // Load current mastery row if concept_id exists
    const loadMastery = async () => {
      if (!article.concept_id) return null;
      const res = await tx.query<{
        evidence_level: number;
        evidence: Record<string, unknown>;
        due_at: string | null;
      }>(
        `SELECT evidence_level, evidence, due_at
         FROM mastery
         WHERE user_id = $1 AND concept_id = $2
         FOR UPDATE`,
        [auth.userId, article.concept_id],
      );
      return res.rows[0] ?? null;
    };

    if (existingAttempt) {
      const currentMastery = await loadMastery();
      const ev = currentMastery?.evidence ?? {};
      const level = currentMastery?.evidence_level ?? 0;
      return {
        ok: true,
        article_id: article.id,
        revision_id: article.revision_id,
        question_version: input.question_version,
        answered_day: answeredDay,
        correct: existingAttempt.correct,
        correct_option: assessment.correct_option,
        explanation: assessment.explanation,
        credited: false,
        deduplicated: true,
        updated_evidence: {
          concept_id: article.concept_id,
          evidence_level: level,
          evidence_label: evidenceLevelToLabel(level),
          due_at: currentMastery?.due_at ?? null,
          review_stage: typeof ev.review_stage === "number" ? ev.review_stage : 0,
          successes: typeof ev.successes === "number" ? ev.successes : 0,
          failures: typeof ev.failures === "number" ? ev.failures : 0,
        },
      };
    }

    const correct = input.choice === assessment.correct_option;

    await tx.query(
      `INSERT INTO assessment_attempts (
         user_id, article_id, revision_id, question_version, answered_day,
         selected_option, correct, revealed_before_answer, credited, created_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, $9)`,
      [
        auth.userId,
        article.id,
        article.revision_id,
        input.question_version,
        answeredDay,
        input.choice,
        correct,
        input.revealed_before_answer,
        now.toISOString(),
      ],
    );

    if (!article.concept_id) {
      return {
        ok: true,
        article_id: article.id,
        revision_id: article.revision_id,
        question_version: input.question_version,
        answered_day: answeredDay,
        correct,
        correct_option: assessment.correct_option,
        explanation: assessment.explanation,
        credited: true,
        deduplicated: false,
        updated_evidence: {
          concept_id: null,
          evidence_level: 0,
          evidence_label: "unseen",
          due_at: null,
          review_stage: 0,
          successes: correct ? 1 : 0,
          failures: correct ? 0 : 1,
        },
      };
    }

    const prevMastery = await loadMastery();
    const prevLevel = prevMastery?.evidence_level ?? 0;
    const prevEv = prevMastery?.evidence ?? {};
    const prevSuccesses = typeof prevEv.successes === "number" ? prevEv.successes : 0;
    const prevFailures = typeof prevEv.failures === "number" ? prevEv.failures : 0;
    const prevStage = typeof prevEv.review_stage === "number" ? prevEv.review_stage : -1;
    const understoodAtRaw =
      typeof prevEv.understood_at === "string" ? prevEv.understood_at : null;

    let nextLevel = prevLevel;
    let nextStage = prevStage;
    let nextDueAt: Date;
    let nextSuccesses = prevSuccesses;
    let nextFailures = prevFailures;
    let nextUnderstoodAt = understoodAtRaw;

    if (correct && !input.revealed_before_answer) {
      nextSuccesses += 1;
      if (prevLevel < 3) {
        nextLevel = 3; // understood
        nextUnderstoodAt = now.toISOString();
      } else if (prevLevel === 3) {
        const baseline = understoodAtRaw ? new Date(understoodAtRaw) : null;
        const elapsedDays = baseline
          ? (now.getTime() - baseline.getTime()) / (1000 * 60 * 60 * 24)
          : 0;
        if (elapsedDays >= RETENTION_MIN_DELAY_DAYS) {
          nextLevel = 4; // retained
        }
      } else if (prevLevel === 4 && input.rubric_passed) {
        nextLevel = 5; // applied
      }

      nextStage = Math.min(SPACED_REVIEW_INTERVAL_DAYS.length - 1, Math.max(0, prevStage + 1));
      const intervalDays = SPACED_REVIEW_INTERVAL_DAYS[nextStage] ?? 60;
      nextDueAt = addDays(now, intervalDays);
    } else if (correct && input.revealed_before_answer) {
      // Correct after reveal: do NOT promote mastery; schedule 1-day review
      nextStage = 0;
      nextDueAt = addDays(now, SPACED_REVIEW_INTERVAL_DAYS[0]);
    } else {
      // Wrong answer: step back evidence (never erase history), reset review stage, schedule next-day review
      nextFailures += 1;
      nextLevel = prevLevel >= 2 ? prevLevel - 1 : Math.max(1, prevLevel);
      nextStage = 0;
      nextDueAt = addDays(now, SPACED_REVIEW_INTERVAL_DAYS[0]);
    }

    const nextEvidence = {
      ...prevEv,
      successes: nextSuccesses,
      failures: nextFailures,
      review_stage: nextStage,
      last_assessment_at: now.toISOString(),
      ...(nextUnderstoodAt ? { understood_at: nextUnderstoodAt } : {}),
    };

    await tx.query(
      `INSERT INTO mastery (user_id, concept_id, evidence_level, evidence, due_at)
       VALUES ($1, $2, $3, $4::jsonb, $5)
       ON CONFLICT (user_id, concept_id)
       DO UPDATE SET
         evidence_level = EXCLUDED.evidence_level,
         evidence = EXCLUDED.evidence,
         due_at = EXCLUDED.due_at`,
      [
        auth.userId,
        article.concept_id,
        nextLevel,
        JSON.stringify(nextEvidence),
        nextDueAt.toISOString(),
      ],
    );

    return {
      ok: true,
      article_id: article.id,
      revision_id: article.revision_id,
      question_version: input.question_version,
      answered_day: answeredDay,
      correct,
      correct_option: assessment.correct_option,
      explanation: assessment.explanation,
      credited: true,
      deduplicated: false,
      updated_evidence: {
        concept_id: article.concept_id,
        evidence_level: nextLevel,
        evidence_label: evidenceLevelToLabel(nextLevel),
        due_at: nextDueAt.toISOString(),
        review_stage: nextStage,
        successes: nextSuccesses,
        failures: nextFailures,
      },
    };
  });
}
