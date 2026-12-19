import crypto from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";

import { GET as getArticle } from "@/app/api/articles/[id]/route";
import { GET as getFeed } from "@/app/api/feed/route";
import { PATCH as patchPreferences } from "@/app/api/preferences/route";
import { GET as getProgress } from "@/app/api/progress/route";
import { createSessionForUser, createUserAccount, type AuthSession } from "@/lib/auth";
import { getDbClient, resetDbClient, type DbClient } from "@/lib/db";
import { ensureDbReady } from "@/lib/db/bootstrap";
import { M1_FIXTURE_ARTICLES } from "@/lib/fixtures/m1-articles";
import {
  getUserProgress,
  recordUserEvent,
  submitAssessmentAnswer,
} from "@/lib/mastery";

async function setupUserWithFixtures(): Promise<{
  db: DbClient;
  auth: AuthSession;
  token: string;
}> {
  await resetDbClient();
  const db = getDbClient();
  await ensureDbReady(db, { seedIfEmpty: true });
  const user = await createUserAccount(db, {
    email: `mastery-${crypto.randomUUID().slice(0, 8)}@example.com`,
    password: "StrongPassword123!",
    role: "reader",
    timezone: "America/Los_Angeles",
  });
  const session = await createSessionForUser(db, user.id);
  return {
    db,
    auth: {
      sessionId: session.sessionId,
      userId: user.id,
      role: user.role,
      timezone: user.timezone,
    },
    token: session.token,
  };
}

describe("M2 Mastery, Events & Assessment Engine (M01)", () => {
  afterEach(async () => {
    await resetDbClient();
  });

  it("M01: answer key is never leaked in initial /api/feed or /api/articles/:id payloads", async () => {
    const { token } = await setupUserWithFixtures();
    const target = M1_FIXTURE_ARTICLES.find((a) => !a.withdrawn && a.payload.assessment)!;

    const feedRes = await getFeed(
      new Request("http://127.0.0.1/api/feed?limit=10", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(feedRes.status).toBe(200);
    const feedJson = await feedRes.json();
    for (const item of feedJson.items) {
      if (item.article.payload.assessment) {
        expect(item.article.payload.assessment.correct_option).toBeUndefined();
        expect(item.article.payload.assessment.explanation).toBeUndefined();
      }
    }

    const detailRes = await getArticle(
      new Request(`http://127.0.0.1/api/articles/${target.id}`, {
        headers: { authorization: `Bearer ${token}` },
      }),
      { params: Promise.resolve({ id: target.id }) },
    );
    expect(detailRes.status).toBe(200);
    const detailJson = await detailRes.json();
    expect(detailJson.payload.assessment).toBeDefined();
    expect(detailJson.payload.assessment.correct_option).toBeUndefined();
    expect(detailJson.payload.assessment.explanation).toBeUndefined();
  });

  it("M01: read, dwell, and likes never promote to understood; EWMA interest updates cleanly", async () => {
    const { db, auth } = await setupUserWithFixtures();
    const target = M1_FIXTURE_ARTICLES.find(
      (a) => !a.withdrawn && a.payload.primary_concept && a.payload.assessment,
    )!;
    const conceptId = target.payload.primary_concept!;
    const day1 = new Date("2026-12-19T18:00:00Z");

    // seen event -> does not mark meaningful read
    const seenRes = await recordUserEvent(
      db,
      auth,
      {
        event_id: crypto.randomUUID(),
        article_id: target.id,
        type: "seen",
        slide_index: 0,
        active_ms: 2500,
        client_at: day1.toISOString(),
      },
      day1,
    );
    expect(seenRes.meaningful_read).toBe(false);

    // like + save raise EWMA domain interest without promoting mastery
    await recordUserEvent(
      db,
      auth,
      {
        event_id: crypto.randomUUID(),
        article_id: target.id,
        type: "like",
        client_at: day1.toISOString(),
      },
      day1,
    );
    await recordUserEvent(
      db,
      auth,
      {
        event_id: crypto.randomUUID(),
        article_id: target.id,
        type: "save",
        client_at: day1.toISOString(),
      },
      day1,
    );

    const interestRow = await db.query<{ score: number }>(
      "SELECT score FROM user_interest WHERE user_id = $1 AND domain = $2",
      [auth.userId, target.payload.domain],
    );
    // 0.5 -> 0.55 (like) -> 0.595 (save)
    expect(Number(interestRow.rows[0]!.score)).toBeCloseTo(0.595, 5);

    // Meaningful read (complete) promotes unseen(0) -> exposed(1), NEVER understood(3)
    const completeEventId = crypto.randomUUID();
    const completeRes = await recordUserEvent(
      db,
      auth,
      {
        event_id: completeEventId,
        article_id: target.id,
        type: "complete",
        slide_index: target.payload.slides.length - 1,
        active_ms: 25_000,
        client_at: day1.toISOString(),
      },
      day1,
    );
    expect(completeRes.meaningful_read).toBe(true);
    expect(completeRes.deduplicated).toBe(false);

    // Duplicate event_id is idempotent
    const dupRes = await recordUserEvent(
      db,
      auth,
      {
        event_id: completeEventId,
        article_id: target.id,
        type: "complete",
        client_at: day1.toISOString(),
      },
      day1,
    );
    expect(dupRes.deduplicated).toBe(true);
    expect(dupRes.allocated_offline_slots).toBe(0);

    const masteryRes = await db.query<{ evidence_level: number }>(
      "SELECT evidence_level FROM mastery WHERE user_id = $1 AND concept_id = $2",
      [auth.userId, conceptId],
    );
    expect(masteryRes.rows[0]!.evidence_level).toBe(1);
    expect(masteryRes.rows[0]!.evidence_level).toBeLessThan(3);
  });

  it("M01: correct quiz without reveal promotes to understood, repeated answer is idempotent, delayed >=7d promotes to retained, wrong answer steps back & schedules next-day review", async () => {
    const { db, auth, token } = await setupUserWithFixtures();
    const target = M1_FIXTURE_ARTICLES.find(
      (a) => !a.withdrawn && a.payload.primary_concept && a.payload.assessment,
    )!;
    const correctChoice = target.payload.assessment!.correct_option;
    const wrongChoice = (correctChoice + 1) % target.payload.assessment!.options.length;

    const day1 = new Date("2026-12-01T18:00:00Z");

    // 1. Correct answer WITH reveal on day 1 does NOT promote to understood
    const revealedRes = await submitAssessmentAnswer(
      db,
      auth,
      target.id,
      { choice: correctChoice, question_version: 1, revealed_before_answer: true, rubric_passed: false },
      day1,
    );
    expect(revealedRes.correct).toBe(true);
    expect(revealedRes.updated_evidence.evidence_level).toBe(0);

    // 2. Repeated answer same day/version is idempotent (no double credit)
    const repeatSameDay = await submitAssessmentAnswer(
      db,
      auth,
      target.id,
      { choice: correctChoice, question_version: 1, revealed_before_answer: false, rubric_passed: false },
      day1,
    );
    expect(repeatSameDay.deduplicated).toBe(true);
    expect(repeatSameDay.credited).toBe(false);
    expect(repeatSameDay.updated_evidence.evidence_level).toBe(0);

    // 3. Day 2: correct answer WITHOUT reveal promotes to understood (3)
    const day2 = new Date("2026-12-02T18:00:00Z");
    const understoodRes = await submitAssessmentAnswer(
      db,
      auth,
      target.id,
      { choice: correctChoice, question_version: 1, revealed_before_answer: false, rubric_passed: false },
      day2,
    );
    expect(understoodRes.correct).toBe(true);
    expect(understoodRes.credited).toBe(true);
    expect(understoodRes.updated_evidence.evidence_level).toBe(3);
    expect(understoodRes.updated_evidence.evidence_label).toBe("understood");
    expect(understoodRes.explanation).toBe(target.payload.assessment!.explanation);

    // 4. Day 5 (< 7 days after understood): correct answer does NOT yet promote to retained (4)
    const day5 = new Date("2026-12-05T18:00:00Z");
    const tooEarlyRes = await submitAssessmentAnswer(
      db,
      auth,
      target.id,
      { choice: correctChoice, question_version: 1, revealed_before_answer: false, rubric_passed: false },
      day5,
    );
    expect(tooEarlyRes.updated_evidence.evidence_level).toBe(3);

    // 5. Day 10 (>= 7 days after understood): delayed review promotes to retained (4)
    const day10 = new Date("2026-12-10T18:00:00Z");
    const retainedRes = await submitAssessmentAnswer(
      db,
      auth,
      target.id,
      { choice: correctChoice, question_version: 1, revealed_before_answer: false, rubric_passed: false },
      day10,
    );
    expect(retainedRes.updated_evidence.evidence_level).toBe(4);
    expect(retainedRes.updated_evidence.evidence_label).toBe("retained");

    // 6. Day 12: scenario with rubric_passed promotes retained(4) -> applied(5)
    const day12 = new Date("2026-12-12T18:00:00Z");
    const appliedRes = await submitAssessmentAnswer(
      db,
      auth,
      target.id,
      { choice: correctChoice, question_version: 1, revealed_before_answer: false, rubric_passed: true },
      day12,
    );
    expect(appliedRes.updated_evidence.evidence_level).toBe(5);
    expect(appliedRes.updated_evidence.evidence_label).toBe("applied");

    // 7. Day 13: wrong answer steps back evidence (5 -> 4), keeps history, schedules next-day review (+1d)
    const day13 = new Date("2026-12-13T18:00:00Z");
    const wrongRes = await submitAssessmentAnswer(
      db,
      auth,
      target.id,
      { choice: wrongChoice, question_version: 1, revealed_before_answer: false, rubric_passed: false },
      day13,
    );
    expect(wrongRes.correct).toBe(false);
    expect(wrongRes.updated_evidence.evidence_level).toBe(4);
    expect(wrongRes.updated_evidence.failures).toBe(1);
    expect(wrongRes.updated_evidence.successes).toBeGreaterThanOrEqual(4);
    expect(wrongRes.updated_evidence.review_stage).toBe(0);
    expect(wrongRes.updated_evidence.due_at).toBe("2026-12-14T18:00:00.000Z");

    // Verify GET /api/progress reflects updated evidence and due review on day 15
    const progOnDay15 = await getUserProgress(db, auth, new Date("2026-12-15T18:00:00Z"));
    expect(progOnDay15.totals.retained).toBeGreaterThanOrEqual(1);
    expect(progOnDay15.due_reviews).toBeGreaterThanOrEqual(1);

    const apiProgRes = await getProgress(
      new Request("http://127.0.0.1/api/progress", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(apiProgRes.status).toBe(200);
    const apiProgJson = await apiProgRes.json();
    expect(apiProgJson.total_concepts).toBeGreaterThan(0);
  });

  it("M01/anti-tz-hop: mid-day timezone PATCH cannot unlock a second credited assessment attempt on the same active feed day", async () => {
    const { db, auth, token } = await setupUserWithFixtures();
    const target = M1_FIXTURE_ARTICLES.find(
      (a) => !a.withdrawn && a.payload.primary_concept && a.payload.assessment,
    )!;
    const correctChoice = target.payload.assessment!.correct_option;

    // 2026-12-19T18:00:00Z is 2026-12-19 in America/Los_Angeles (UTC-8),
    // but already 2026-12-20 in Pacific/Kiritimati (UTC+14).
    const sameDayT1 = new Date("2026-12-19T18:00:00Z");
    const sameDayT2 = new Date("2026-12-19T18:05:00Z");
    const afterRollover = new Date("2026-12-20T18:00:00Z");

    // 1. First attempt on 2026-12-19 (with reveal, so mastery stays at 0)
    const firstAttempt = await submitAssessmentAnswer(
      db,
      auth,
      target.id,
      { choice: correctChoice, question_version: 1, revealed_before_answer: true, rubric_passed: false },
      sameDayT1,
    );
    expect(firstAttempt.answered_day).toBe("2026-12-19");
    expect(firstAttempt.credited).toBe(true);
    expect(firstAttempt.deduplicated).toBe(false);
    expect(firstAttempt.updated_evidence.evidence_level).toBe(0);

    // 2. User PATCHes timezone mid-day to Pacific/Kiritimati (where local calendar day is 2026-12-20)
    const patchRes = await patchPreferences(
      new Request("http://127.0.0.1/api/preferences", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ version: 1, timezone: "Pacific/Kiritimati" }),
      }),
    );
    expect(patchRes.status).toBe(200);

    // 3. Re-submitting before America/Los_Angeles rollover MUST deduplicate onto 2026-12-19
    const tzHopAttempt = await submitAssessmentAnswer(
      db,
      auth,
      target.id,
      { choice: correctChoice, question_version: 1, revealed_before_answer: false, rubric_passed: false },
      sameDayT2,
    );
    expect(tzHopAttempt.answered_day).toBe("2026-12-19");
    expect(tzHopAttempt.credited).toBe(false);
    expect(tzHopAttempt.deduplicated).toBe(true);
    expect(tzHopAttempt.updated_evidence.evidence_level).toBe(0);

    // 4. After rollover of the locked America/Los_Angeles day, the new timezone applies and credits
    const nextDayAttempt = await submitAssessmentAnswer(
      db,
      auth,
      target.id,
      { choice: correctChoice, question_version: 1, revealed_before_answer: false, rubric_passed: false },
      afterRollover,
    );
    expect(nextDayAttempt.answered_day).toBe("2026-12-21");
    expect(nextDayAttempt.credited).toBe(true);
    expect(nextDayAttempt.deduplicated).toBe(false);
    expect(nextDayAttempt.updated_evidence.evidence_level).toBe(3);
  });
});
