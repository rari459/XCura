import crypto from "node:crypto";
import { describe, expect, it } from "vitest";

import { createDbClient } from "@/lib/db/client";
import { seedCurriculum } from "@/lib/db/bootstrap";
import { runMigrations } from "@/lib/db/migrations";
import {
  claimNewBriefJob,
  computeObjectiveFingerprint,
  computePayloadFingerprint,
  computeTitleFingerprint,
  enqueueAndRunBrief,
  expireStaleFrontierArticles,
  publishArticleRevision,
  runPipelineJob,
  SimulatedCrashError,
  withdrawArticle,
} from "@/lib/pipeline";
import { MockAuthorProvider, MockReviewerProvider } from "@/lib/providers/mock";
import {
  ProviderUnavailableError,
  type AuthorProvider,
  type EditorialBrief,
  type ReviewerProvider,
  type SourceEvidence,
} from "@/lib/providers/types";
import type { ArticlePayload } from "@/lib/schemas/article";

const TIMEZONE = "America/Los_Angeles";
const FIXED_NOW = new Date("2026-12-19T18:00:00Z");

function makeSource(tag: string): SourceEvidence {
  return {
    id: "s1",
    url: `https://docs.kernel.org/m3/${tag}.html`,
    title: `Kernel Reference ${tag}`,
    section: `Section ${tag}`,
    evidence_id: `ev-${tag}`,
    excerpt: `Verified kernel invariant for ${tag} under concurrent execution.`,
  };
}

function makeUniqueBrief(index: number, conceptId: string, domain: string): EditorialBrief {
  const tag = `item-${index}-${conceptId}`;
  return {
    brief_id: `brief-${index}`,
    category: "cs_fundamentals",
    domain,
    primary_concept: conceptId,
    related_concepts: [],
    format: "visual_explainer",
    difficulty: 2,
    depth_level: 2,
    learning_objectives: [`Master invariant #${index} for ${conceptId} (${domain})`],
    angle: `angle-${index}`,
    sources: [makeSource(tag)],
  };
}

async function setupSeededDb() {
  const db = createDbClient();
  await runMigrations(db);
  await seedCurriculum(db);
  return db;
}

describe("M3 Pipeline Concurrency Caps (G01)", () => {
  it("100 concurrent brief claims create <=25 distinct new briefs/day and count failed attempts", async () => {
    const db = await setupSeededDb();
    try {
      const conceptsRes = await db.query<{ id: string; domain: string }>(
        "SELECT id, domain FROM concepts ORDER BY id ASC LIMIT 100",
      );
      const concepts = conceptsRes.rows;
      expect(concepts.length).toBe(100);

      // 100 concurrent brief claims on the same owner-local day
      const claims = await Promise.all(
        concepts.map((c, idx) =>
          claimNewBriefJob(db, {
            briefKey: `concurrent-brief-${idx}`,
            brief: makeUniqueBrief(idx, c.id, c.domain),
            generationDay: "2026-12-19",
            timezone: TIMEZONE,
          }),
        ),
      );

      const granted = claims.filter((c) => c.granted);
      const rejected = claims.filter((c) => !c.granted && c.reason === "daily_brief_cap_reached");
      expect(granted.length).toBe(25);
      expect(rejected.length).toBe(75);

      const dayRow = await db.query<{ briefs_started: number }>(
        "SELECT briefs_started FROM generation_days WHERE day = '2026-12-19'",
      );
      expect(Number(dayRow.rows[0]?.briefs_started)).toBe(25);

      // Fail one of the claimed jobs -> briefs_started remains 25 (failed attempts still count!)
      const failingAuthor: AuthorProvider = {
        id: "failing_author",
        isMock: true,
        async draftArticle() {
          throw new Error("Simulated deterministic author failure");
        },
      };
      const failedRun = await runPipelineJob(db, granted[0]!.jobId!, {
        author: failingAuthor,
        reviewer: new MockReviewerProvider(),
        timezone: TIMEZONE,
        now: FIXED_NOW,
      });
      expect(failedRun.status).toBe("rejected");
      expect(failedRun.attempts).toBe(3); // 1 initial + max 2 repairs

      const extraClaim = await claimNewBriefJob(db, {
        briefKey: "extra-after-failure",
        brief: makeUniqueBrief(999, concepts[0]!.id, concepts[0]!.domain),
        generationDay: "2026-12-19",
        timezone: TIMEZONE,
      });
      expect(extraClaim.granted).toBe(false);
      expect(extraClaim.reason).toBe("daily_brief_cap_reached");
    } finally {
      await db.close();
    }
  });

  it("100 concurrent publication attempts allow <=25 first publishes/day", async () => {
    const db = await setupSeededDb();
    try {
      const conceptsRes = await db.query<{ id: string; domain: string }>(
        "SELECT id, domain FROM concepts ORDER BY id ASC LIMIT 100",
      );
      const author = new MockAuthorProvider();
      const reviewer = new MockReviewerProvider();

      // Seed 100 pre-approved jobs ready to publish (e.g., backlog from previous days)
      const jobIds: string[] = [];
      for (let i = 0; i < 100; i += 1) {
        const c = conceptsRes.rows[i]!;
        const brief = makeUniqueBrief(i, c.id, c.domain);
        const draft = await author.draftArticle(brief);
        const review = await reviewer.reviewArticle(draft, brief.sources);
        const artifact = {
          draft,
          author_provider: author.id,
          drafted_at: FIXED_NOW.toISOString(),
          draft_attempt: 1,
          verified_sources: brief.sources,
          gate: {
            passed: true,
            fingerprint: computePayloadFingerprint(draft),
            title_fingerprint: computeTitleFingerprint(draft.title),
            objective_fingerprint: computeObjectiveFingerprint(
              draft.primary_concept,
              draft.learning_objectives,
            ),
            max_jaccard: 0,
            errors: [],
            warnings: [],
          },
          review,
          reviewed_at: FIXED_NOW.toISOString(),
        };

        const inserted = await db.query<{ id: string }>(
          `INSERT INTO jobs (brief_key, status, brief, artifact, attempts, review_attempts, generation_day)
           VALUES ($1, 'approved', $2::jsonb, $3::jsonb, 1, 1, '2026-12-18')
           RETURNING id`,
          [`preapproved-${i}`, JSON.stringify(brief), JSON.stringify(artifact)],
        );
        jobIds.push(inserted.rows[0]!.id);
      }

      // Fire 100 concurrent publish runs on 2026-12-19
      const results = await Promise.all(
        jobIds.map((id) =>
          runPipelineJob(db, id, {
            author,
            reviewer,
            timezone: TIMEZONE,
            now: FIXED_NOW,
          }),
        ),
      );

      const published = results.filter((r) => r.status === "published");
      const deferred = results.filter((r) => r.status === "retry_wait");
      expect(published.length).toBe(25);
      expect(deferred.length).toBe(75);

      const dayRow = await db.query<{ first_publications: number }>(
        "SELECT first_publications FROM generation_days WHERE day = '2026-12-19'",
      );
      expect(Number(dayRow.rows[0]?.first_publications)).toBe(25);

      const articleCount = await db.query<{ cnt: string }>(
        "SELECT COUNT(*)::text AS cnt FROM articles WHERE status = 'published'",
      );
      expect(Number(articleCount.rows[0]?.cnt ?? 0)).toBe(25);
    } finally {
      await db.close();
    }
  });
});

describe("M3 Crash Recovery & Idempotency (G02)", () => {
  it("resumes same draft checkpoint after crash without re-authoring and avoids duplicate publish", async () => {
    const db = await setupSeededDb();
    try {
      const conceptRes = await db.query<{ id: string; domain: string }>(
        "SELECT id, domain FROM concepts ORDER BY id ASC LIMIT 1",
      );
      const c = conceptRes.rows[0]!;
      const brief = makeUniqueBrief(1, c.id, c.domain);

      const baseAuthor = new MockAuthorProvider();
      let draftCallCount = 0;
      const countingAuthor: AuthorProvider = {
        id: baseAuthor.id,
        isMock: true,
        async draftArticle(b) {
          draftCallCount += 1;
          return baseAuthor.draftArticle(b);
        },
      };
      const reviewer = new MockReviewerProvider();

      const claim = await claimNewBriefJob(db, {
        briefKey: "crash-recovery-brief",
        brief,
        generationDay: "2026-12-19",
        timezone: TIMEZONE,
      });
      expect(claim.granted).toBe(true);
      const jobId = claim.jobId!;

      // 1. Crash right after draft checkpoint
      await expect(
        runPipelineJob(db, jobId, {
          author: countingAuthor,
          reviewer,
          timezone: TIMEZONE,
          now: FIXED_NOW,
          crashAfterStage: "drafted",
        }),
      ).rejects.toBeInstanceOf(SimulatedCrashError);
      expect(draftCallCount).toBe(1);

      // 2. Resume after draft crash, then crash right after publish commit
      await expect(
        runPipelineJob(db, jobId, {
          author: countingAuthor,
          reviewer,
          timezone: TIMEZONE,
          now: FIXED_NOW,
          resume: true,
          crashAfterStage: "published",
        }),
      ).rejects.toBeInstanceOf(SimulatedCrashError);
      // Author was NOT invoked a second time because draft checkpoint was reused
      expect(draftCallCount).toBe(1);

      // 3. Replay after publish crash -> idempotent, zero duplicate articles/revisions
      const replay = await runPipelineJob(db, jobId, {
        author: countingAuthor,
        reviewer,
        timezone: TIMEZONE,
        now: FIXED_NOW,
      });
      expect(replay.status).toBe("published");
      expect(replay.idempotentReplay).toBe(true);
      expect(replay.articleId).toBeTruthy();

      const articlesRes = await db.query<{ cnt: string }>("SELECT COUNT(*)::text AS cnt FROM articles");
      const revisionsRes = await db.query<{ cnt: string }>("SELECT COUNT(*)::text AS cnt FROM revisions");
      const dayRow = await db.query<{ first_publications: number }>(
        "SELECT first_publications FROM generation_days WHERE day = '2026-12-19'",
      );

      expect(Number(articlesRes.rows[0]?.cnt)).toBe(1);
      expect(Number(revisionsRes.rows[0]?.cnt)).toBe(1);
      expect(Number(dayRow.rows[0]?.first_publications)).toBe(1);
    } finally {
      await db.close();
    }
  });
});

describe("M3 Reviewer Unavailability Quarantine (G05)", () => {
  it("quarantines job when reviewer is unavailable and never auto-approves", async () => {
    const db = await setupSeededDb();
    try {
      const conceptRes = await db.query<{ id: string; domain: string }>(
        "SELECT id, domain FROM concepts ORDER BY id ASC LIMIT 1",
      );
      const c = conceptRes.rows[0]!;
      const brief = makeUniqueBrief(7, c.id, c.domain);

      const unavailableReviewer: ReviewerProvider = {
        id: "claude_code_mock",
        isMock: true,
        async reviewArticle() {
          throw new ProviderUnavailableError(
            "claude_code",
            "auth_unavailable",
            "Reviewer provider unavailable",
          );
        },
      };

      const run = await enqueueAndRunBrief(db, {
        briefKey: "quarantine-brief",
        brief,
        timezone: TIMEZONE,
        author: new MockAuthorProvider(),
        reviewer: unavailableReviewer,
        now: FIXED_NOW,
      });

      expect(run.claimed).toBe(true);
      expect(run.result?.status).toBe("quarantined");
      expect(run.result?.articleId).toBeNull();

      const articlesRes = await db.query<{ cnt: string }>("SELECT COUNT(*)::text AS cnt FROM articles");
      expect(Number(articlesRes.rows[0]?.cnt)).toBe(0);

      const auditRes = await db.query<{ action: string }>(
        "SELECT action FROM audit_events WHERE action = 'job.quarantined'",
      );
      expect(auditRes.rows.length).toBe(1);
    } finally {
      await db.close();
    }
  });
});

describe("M3 Revision Publishing, Withdrawal & Stale Frontier Cleanup (G06)", () => {
  it("preserves stable article ID, revision history & bookmarks on revision/withdrawal and expires stale frontier", async () => {
    const db = await setupSeededDb();
    try {
      const conceptRes = await db.query<{ id: string; domain: string }>(
        "SELECT id, domain FROM concepts ORDER BY id ASC LIMIT 1",
      );
      const c = conceptRes.rows[0]!;
      const author = new MockAuthorProvider();
      const reviewer = new MockReviewerProvider();
      const brief = makeUniqueBrief(42, c.id, c.domain);

      // Publish initial v1 article
      const run = await enqueueAndRunBrief(db, {
        briefKey: "rev-lifecycle-brief",
        brief,
        timezone: TIMEZONE,
        author,
        reviewer,
        now: FIXED_NOW,
      });
      const articleId = run.result!.articleId!;
      const v1RevId = run.result!.revisionId!;

      // Create user + bookmark to verify bookmarks are preserved across revision & withdrawal
      const userId = crypto.randomUUID();
      await db.query(`INSERT INTO app_users (id, role, timezone) VALUES ($1, 'reader', $2)`, [
        userId,
        TIMEZONE,
      ]);
      await db.query(`INSERT INTO bookmarks (user_id, article_id) VALUES ($1, $2)`, [
        userId,
        articleId,
      ]);

      // Publish v2 revision on the same article_id
      const v1Payload = await author.draftArticle(brief);
      const v2Payload: ArticlePayload = {
        ...v1Payload,
        takeaway: "Updated v2 takeaway with clarified latency bounds and invariant proof.",
      };
      const v2Review = await reviewer.reviewArticle(v2Payload, brief.sources);

      const v2 = await publishArticleRevision(db, {
        articleId,
        payload: v2Payload,
        authorProvider: author.id,
        review: v2Review,
        verifiedSources: brief.sources,
        timezone: TIMEZONE,
        now: new Date(FIXED_NOW.getTime() + 60_000),
      });

      expect(v2.articleId).toBe(articleId);
      expect(v2.version).toBe(2);
      expect(v2.previousRevisionId).toBe(v1RevId);

      // Verify both v1 and v2 exist in revisions, current_revision = v2, and first_publications stayed 1
      const revs = await db.query<{ version: number; id: string }>(
        "SELECT version, id FROM revisions WHERE article_id = $1 ORDER BY version ASC",
        [articleId],
      );
      expect(revs.rows.map((r) => r.version)).toEqual([1, 2]);

      const artRow = await db.query<{ current_revision: string; status: string }>(
        "SELECT current_revision, status FROM articles WHERE id = $1",
        [articleId],
      );
      expect(artRow.rows[0]?.current_revision).toBe(v2.revisionId);

      const dayRow = await db.query<{ first_publications: number; revision_jobs_started: number }>(
        "SELECT first_publications, revision_jobs_started FROM generation_days WHERE day = '2026-12-19'",
      );
      expect(Number(dayRow.rows[0]?.first_publications)).toBe(1);
      expect(Number(dayRow.rows[0]?.revision_jobs_started)).toBe(1);

      // Withdraw article -> removed from published eligibility, bookmark & history preserved
      const withdrawn = await withdrawArticle(db, {
        articleId,
        reason: "Superseded by errata",
        now: new Date(FIXED_NOW.getTime() + 120_000),
      });
      expect(withdrawn.status).toBe("withdrawn");

      const withdrawnRow = await db.query<{ status: string; withdrawal_reason: string | null }>(
        "SELECT status, withdrawal_reason FROM articles WHERE id = $1",
        [articleId],
      );
      expect(withdrawnRow.rows[0]?.status).toBe("withdrawn");
      expect(withdrawnRow.rows[0]?.withdrawal_reason).toBe("Superseded by errata");

      const bookmarkCount = await db.query<{ cnt: string }>(
        "SELECT COUNT(*)::text AS cnt FROM bookmarks WHERE user_id = $1 AND article_id = $2",
        [userId, articleId],
      );
      expect(Number(bookmarkCount.rows[0]?.cnt)).toBe(1);

      // Publish a frontier discovery article with stale_after in the past and verify cleanup
      const discBrief: EditorialBrief = {
        brief_id: "brief-disc-stale",
        category: "discovery",
        domain: "astronomy",
        primary_concept: null,
        related_concepts: [],
        format: "frontier_discovery",
        difficulty: 2,
        depth_level: 2,
        learning_objectives: ["Interpret JWST exoplanet transmission spectra"],
        angle: "frontier-evidence",
        sources: [makeSource("disc-jwst")],
      };
      const discClaim = await claimNewBriefJob(db, {
        briefKey: "disc-stale-key",
        brief: discBrief,
        generationDay: "2026-12-19",
        timezone: TIMEZONE,
      });
      const discRun = await runPipelineJob(db, discClaim.jobId!, {
        author,
        reviewer,
        timezone: TIMEZONE,
        now: FIXED_NOW,
        staleAfterForDiscovery: new Date("2026-12-20T00:00:00Z"),
      });
      expect(discRun.status).toBe("published");

      const expired = await expireStaleFrontierArticles(db, {
        now: new Date("2026-12-21T00:00:00Z"),
      });
      expect(expired.expiredArticleIds).toContain(discRun.articleId);

      const discStatus = await db.query<{ status: string }>(
        "SELECT status FROM articles WHERE id = $1",
        [discRun.articleId],
      );
      expect(discStatus.rows[0]?.status).toBe("archived");
    } finally {
      await db.close();
    }
  });
});
