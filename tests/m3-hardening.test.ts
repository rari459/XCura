import { describe, expect, it } from "vitest";

import {
  CurriculumValidationError,
  expandCurriculum,
  importCurriculum,
  loadAndValidateCurriculumFile,
} from "@/lib/curriculum";
import { seedCurriculum } from "@/lib/db/bootstrap";
import { createDbClient } from "@/lib/db/client";
import { runMigrations } from "@/lib/db/migrations";
import type { DbClient } from "@/lib/db/types";
import {
  claimNewBriefJob,
  enqueueAndRunBrief,
  leaseNextRunnableJob,
  publishArticleRevision,
  runPipelineJob,
  withdrawArticle,
} from "@/lib/pipeline";
import { MockAuthorProvider, MockReviewerProvider } from "@/lib/providers/mock";
import type {
  AuthorProvider,
  EditorialBrief,
  ReviewerProvider,
  SourceEvidence,
} from "@/lib/providers/types";
import type { ArticlePayload } from "@/lib/schemas/article";
import {
  createPinnedDnsLookup,
  isAllowlistedSourceUrl,
  matchCuratedSource,
  safeFetchText,
  validateUrlForSsrf,
} from "@/lib/sources";

const TIMEZONE = "America/Los_Angeles";
const FIXED_DAY = "2030-06-15";
const FIXED_NOW = new Date("2030-06-15T18:00:00Z");

function makeSource(tag: string): SourceEvidence {
  return {
    id: "s1",
    url: `https://docs.kernel.org/m3-hardening/${tag}.html`,
    title: `Kernel Reference ${tag}`,
    section: `Section ${tag}`,
    evidence_id: `ev-${tag}`,
    excerpt: `Verified kernel invariant for ${tag} under concurrent execution.`,
  };
}

function makeBrief(index: number, conceptId: string, domain: string): EditorialBrief {
  const tag = `hardening-${index}-${conceptId}`;
  return {
    brief_id: `brief-hardening-${index}`,
    category: "cs_fundamentals",
    domain,
    primary_concept: conceptId,
    related_concepts: [],
    format: "visual_explainer",
    difficulty: 2,
    depth_level: 2,
    learning_objectives: [`Verify hardening invariant #${index} for ${conceptId}`],
    angle: `hardening-angle-${index}`,
    sources: [makeSource(tag)],
  };
}

async function setupSeededDb() {
  const db = createDbClient();
  await runMigrations(db);
  await seedCurriculum(db);
  return db;
}

describe("M3 Hardening — 1. Pipeline Lease Race & Fencing Token Protection", () => {
  it("prevents a second worker from stealing a job during in-process gate repair and reviewer revise", async () => {
    const db = await setupSeededDb();
    try {
      const conceptRes = await db.query<{ id: string; domain: string }>(
        "SELECT id, domain FROM concepts ORDER BY id ASC LIMIT 1",
      );
      const c = conceptRes.rows[0]!;
      const brief = makeBrief(1, c.id, c.domain);

      const claim = await claimNewBriefJob(db, {
        briefKey: "hardening-repair-lease-test",
        brief,
        generationDay: FIXED_DAY,
        timezone: TIMEZONE,
      });
      expect(claim.granted).toBe(true);
      const jobId = claim.jobId!;

      const baseAuthor = new MockAuthorProvider();
      const baseReviewer = new MockReviewerProvider();

      let draftCall = 0;
      let stealAttemptDuringGateRepair: { leased: boolean } | null = null;
      let stealAttemptDuringReviseRepair: { leased: boolean } | null = null;
      let statusDuringGateRepair: string | null = null;
      let statusDuringReviseRepair: string | null = null;

      const repairAuthor: AuthorProvider = {
        id: baseAuthor.id,
        isMock: true,
        async draftArticle(b) {
          draftCall += 1;
          const valid = await baseAuthor.draftArticle(b);

          if (draftCall === 1) {
            // Attempt 1: fail deterministic gate (unsafe HTML script tag)
            return { ...valid, takeaway: "<script>alert(1)</script>" };
          }
          if (draftCall === 2) {
            // Between attempt 1 gate failure and attempt 2 draft, another worker tries to steal the job
            const row = await db.query<{ status: string }>("SELECT status FROM jobs WHERE id = $1", [
              jobId,
            ]);
            statusDuringGateRepair = row.rows[0]?.status ?? null;
            stealAttemptDuringGateRepair = await leaseNextRunnableJob(db, { now: FIXED_NOW });
            return valid;
          }
          // Attempt 3: after reviewer requested `revise`, another worker tries to steal the job
          const row = await db.query<{ status: string }>("SELECT status FROM jobs WHERE id = $1", [
            jobId,
          ]);
          statusDuringReviseRepair = row.rows[0]?.status ?? null;
          stealAttemptDuringReviseRepair = await leaseNextRunnableJob(db, { now: FIXED_NOW });
          return valid;
        },
      };

      let reviewCall = 0;
      const reviseOnceReviewer: ReviewerProvider = {
        id: baseReviewer.id,
        isMock: true,
        async reviewArticle(article, sources) {
          reviewCall += 1;
          const verdict = await baseReviewer.reviewArticle(article, sources);
          if (reviewCall === 1) {
            return {
              ...verdict,
              decision: "revise",
              required_edits: ["Clarify memory ordering bound"],
            };
          }
          return verdict;
        },
      };

      const leased = await leaseNextRunnableJob(db, { now: FIXED_NOW });
      expect(leased.leased).toBe(true);
      expect(leased.job?.id).toBe(jobId);
      const initialToken = leased.fencingToken!;

      const result = await runPipelineJob(db, jobId, {
        author: repairAuthor,
        reviewer: reviseOnceReviewer,
        timezone: TIMEZONE,
        now: FIXED_NOW,
        fencingToken: initialToken,
      });

      expect(result.status).toBe("published");
      expect(result.attempts).toBe(3);
      expect(result.reviewAttempts).toBe(2);

      // Neither gate-failure repair nor reviewer-revise repair allowed lease theft
      expect(statusDuringGateRepair).toBe("leased");
      expect(stealAttemptDuringGateRepair).toEqual({ leased: false });
      expect(statusDuringReviseRepair).toBe("leased");
      expect(stealAttemptDuringReviseRepair).toEqual({ leased: false });

      // Pre-leased fencing token was reused without double-incrementing
      const finalJob = await db.query<{ fencing_token: number }>(
        "SELECT fencing_token FROM jobs WHERE id = $1",
        [jobId],
      );
      expect(Number(finalJob.rows[0]?.fencing_token)).toBe(initialToken);
    } finally {
      await db.close();
    }
  });

  it("guards acquireJobLeaseById against hijacking an unexpired active lease unless resume=true", async () => {
    const db = await setupSeededDb();
    try {
      const conceptRes = await db.query<{ id: string; domain: string }>(
        "SELECT id, domain FROM concepts ORDER BY id ASC LIMIT 1",
      );
      const c = conceptRes.rows[0]!;
      const brief = makeBrief(2, c.id, c.domain);

      const claim = await claimNewBriefJob(db, {
        briefKey: "hardening-hijack-guard-test",
        brief,
        generationDay: FIXED_DAY,
        timezone: TIMEZONE,
      });
      const jobId = claim.jobId!;

      const leased = await leaseNextRunnableJob(db, { now: FIXED_NOW, leaseMs: 60_000 });
      expect(leased.leased).toBe(true);
      const originalToken = leased.fencingToken!;

      const author = new MockAuthorProvider();
      const reviewer = new MockReviewerProvider();

      // Calling runPipelineJob without fencingToken or resume while lease is unexpired must fail
      await expect(
        runPipelineJob(db, jobId, {
          author,
          reviewer,
          timezone: TIMEZONE,
          now: new Date(FIXED_NOW.getTime() + 10_000),
        }),
      ).rejects.toThrow(/active lease/i);

      // Wrong fencingToken must also fail
      await expect(
        runPipelineJob(db, jobId, {
          author,
          reviewer,
          timezone: TIMEZONE,
          now: new Date(FIXED_NOW.getTime() + 10_000),
          fencingToken: originalToken + 99,
        }),
      ).rejects.toThrow(/fencing token mismatch/i);

      // Valid fencingToken succeeds without incrementing token
      const result = await runPipelineJob(db, jobId, {
        author,
        reviewer,
        timezone: TIMEZONE,
        now: new Date(FIXED_NOW.getTime() + 10_000),
        fencingToken: originalToken,
      });
      expect(result.status).toBe("published");

      const row = await db.query<{ fencing_token: number }>(
        "SELECT fencing_token FROM jobs WHERE id = $1",
        [jobId],
      );
      expect(Number(row.rows[0]?.fencing_token)).toBe(originalToken);
    } finally {
      await db.close();
    }
  });
});

describe("M3 Hardening — 2. SSRF Trailing-Dot, Redirect Body Cleanup & Pinned DNS Lookup", () => {
  it("blocks trailing-dot blocked hostnames prior to DNS lookup and normalizes curated catalog matches", async () => {
    let dnsCalled = false;
    const spyDns = async () => {
      dnsCalled = true;
      return [{ address: "93.184.216.34", family: 4 as const }];
    };

    const blockedUrls = [
      "https://localhost./admin",
      "https://localhost../admin",
      "https://metadata.google.internal./computeMetadata/v1/",
      "https://sub.localhost./secret",
      "https://service.local./api",
      "https://db.internal./query",
    ];

    for (const url of blockedUrls) {
      await expect(validateUrlForSsrf(url, spyDns)).rejects.toMatchObject({
        reasonCode: "blocked_hostname",
      });
    }
    expect(dnsCalled).toBe(false);

    // Curated catalog normalizes trailing dots consistently
    const matched = matchCuratedSource("https://docs.kernel.org./scheduler/index.html");
    expect(matched?.id).toBe("linux_docs");
    expect(isAllowlistedSourceUrl("https://docs.kernel.org./scheduler/index.html")).toBe(true);
  });

  it("cancels 3xx redirect response bodies before following the next hop", async () => {
    const publicDns = async () => [{ address: "93.184.216.34", family: 4 as const }];
    let redirectBodyCancelled = false;
    let callCount = 0;

    const fetchWithTrackedRedirectBody = async () => {
      callCount += 1;
      if (callCount === 1) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("redirect body payload"));
          },
          cancel() {
            redirectBodyCancelled = true;
          },
        });
        return new Response(stream, {
          status: 302,
          headers: { location: "https://docs.kernel.org/final-page.html" },
        });
      }
      return new Response("Final verified content", {
        status: 200,
        headers: { "content-type": "text/plain" },
      });
    };

    const res = await safeFetchText("https://docs.kernel.org/start", {
      dnsLookup: publicDns,
      fetchImpl: fetchWithTrackedRedirectBody,
    });

    expect(redirectBodyCancelled).toBe(true);
    expect(res.redirectCount).toBe(1);
    expect(res.finalUrl).toBe("https://docs.kernel.org/final-page.html");
    expect(res.bodyText).toBe("Final verified content");
  });

  it("pins DNS lookup to pre-validated public IP records for both single and all-records callbacks", async () => {
    const pinned = createPinnedDnsLookup([
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
    ]);

    const allRecords = await new Promise<unknown>((resolve, reject) => {
      pinned("docs.kernel.org", { all: true }, (err, addresses) => {
        if (err) reject(err);
        else resolve(addresses);
      });
    });
    expect(allRecords).toEqual([
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
    ]);

    const v6Record = await new Promise<{ address: string; family: number }>((resolve, reject) => {
      pinned("docs.kernel.org", { family: 6 }, (err, address, family) => {
        if (err) reject(err);
        else resolve({ address: String(address), family: Number(family) });
      });
    });
    expect(v6Record).toEqual({
      address: "2606:2800:220:1:248:1893:25c8:1946",
      family: 6,
    });
  });
});

describe("M3 Hardening — 3. Revision Republish Clears withdrawal_reason", () => {
  it("clears withdrawal_reason to NULL when republishing a withdrawn article via revision", async () => {
    const db = await setupSeededDb();
    try {
      const conceptRes = await db.query<{ id: string; domain: string }>(
        "SELECT id, domain FROM concepts ORDER BY id ASC LIMIT 1",
      );
      const c = conceptRes.rows[0]!;
      const author = new MockAuthorProvider();
      const reviewer = new MockReviewerProvider();
      const brief = makeBrief(3, c.id, c.domain);

      const run = await enqueueAndRunBrief(db, {
        briefKey: "hardening-withdraw-republish",
        brief,
        timezone: TIMEZONE,
        author,
        reviewer,
        now: FIXED_NOW,
      });
      const articleId = run.result!.articleId!;

      await withdrawArticle(db, {
        articleId,
        reason: "Temporary errata hold",
        now: new Date(FIXED_NOW.getTime() + 60_000),
      });

      const withdrawnRow = await db.query<{ status: string; withdrawal_reason: string | null }>(
        "SELECT status, withdrawal_reason FROM articles WHERE id = $1",
        [articleId],
      );
      expect(withdrawnRow.rows[0]).toEqual({
        status: "withdrawn",
        withdrawal_reason: "Temporary errata hold",
      });

      const v1Payload = await author.draftArticle(brief);
      const v2Payload: ArticlePayload = {
        ...v1Payload,
        takeaway: "Corrected v2 takeaway after resolving errata hold.",
      };
      const v2Review = await reviewer.reviewArticle(v2Payload, brief.sources);

      const v2 = await publishArticleRevision(db, {
        articleId,
        payload: v2Payload,
        authorProvider: author.id,
        review: v2Review,
        verifiedSources: brief.sources,
        timezone: TIMEZONE,
        now: new Date(FIXED_NOW.getTime() + 120_000),
      });
      expect(v2.version).toBe(2);

      const republishedRow = await db.query<{ status: string; withdrawal_reason: string | null }>(
        "SELECT status, withdrawal_reason FROM articles WHERE id = $1",
        [articleId],
      );
      expect(republishedRow.rows[0]).toEqual({
        status: "published",
        withdrawal_reason: null,
      });
    } finally {
      await db.close();
    }
  });
});

describe("M3 Hardening — 4. Atomic Transactional expandCurriculum", () => {
  it("performs table lock, graph read, cycle validation, and writes atomically inside a single transaction", async () => {
    const db = createDbClient();
    await runMigrations(db);
    try {
      const nodes = await loadAndValidateCurriculumFile();
      await importCurriculum(db, nodes);
      const baseNode = nodes[0]!;

      const outsideTxSql: string[] = [];
      const insideTxSql: string[] = [];
      const spiedDb: DbClient = {
        engine: db.engine,
        async query(sql, params) {
          outsideTxSql.push(sql.trim());
          return db.query(sql, params);
        },
        async exec(sql) {
          outsideTxSql.push(sql.trim());
          return db.exec(sql);
        },
        async transaction(fn) {
          return db.transaction(async (tx) => {
            const spiedTx: typeof tx = {
              async query(sql, params) {
                insideTxSql.push(sql.trim());
                return tx.query(sql, params);
              },
              async exec(sql) {
                insideTxSql.push(sql.trim());
                return tx.exec(sql);
              },
            };
            return fn(spiedTx);
          });
        },
        async close() {
          return db.close();
        },
      };

      const res = await expandCurriculum(spiedDb, [
        {
          id: "cs.hardening.atomic_a",
          domain: baseNode.domain,
          title: "Atomic Expansion A",
          classification: "applied",
          prerequisites: [baseNode.id],
          learning_objectives: ["Verify atomic curriculum expansion"],
          content_depths: [2, 3],
          interview_relevance: 0.8,
          status: "active",
        },
      ]);

      expect(res.imported).toBe(1);
      expect(res.totalConcepts).toBe(179);
      // Zero queries executed outside the transaction
      expect(outsideTxSql).toEqual([]);
      // First query inside transaction acquires SHARE ROW EXCLUSIVE lock on concepts
      expect(insideTxSql[0]).toMatch(/^LOCK TABLE concepts IN SHARE ROW EXCLUSIVE MODE$/i);

      // Concurrent cross-graph cycle expansion: one adds B -> A, the other makes base -> B -> A -> base
      const [first, second] = await Promise.allSettled([
        expandCurriculum(db, [
          {
            id: "cs.hardening.atomic_b",
            domain: baseNode.domain,
            title: "Atomic Expansion B",
            classification: "applied",
            prerequisites: ["cs.hardening.atomic_a"],
            learning_objectives: ["Extend A"],
            content_depths: [3],
            interview_relevance: 0.75,
            status: "active",
          },
        ]),
        expandCurriculum(db, [
          {
            ...baseNode,
            prerequisites: [...baseNode.prerequisites, "cs.hardening.atomic_a"],
          },
        ]),
      ]);

      expect(first.status).toBe("fulfilled");
      expect(second.status).toBe("rejected");
      if (second.status === "rejected") {
        expect(second.reason).toBeInstanceOf(CurriculumValidationError);
        expect(String(second.reason)).toMatch(/cycle/i);
      }
    } finally {
      await db.close();
    }
  });
});
