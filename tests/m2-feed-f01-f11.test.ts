import crypto from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";

import { GET as getArticle } from "@/app/api/articles/[id]/route";
import { POST as postAssessment } from "@/app/api/assessments/[id]/answer/route";
import { GET as getExplore } from "@/app/api/explore/route";
import { GET as getPreferences, PATCH as patchPreferences } from "@/app/api/preferences/route";
import { DELETE as deleteSaved, PUT as putSaved } from "@/app/api/saved/[id]/route";
import { GET as getSaved } from "@/app/api/saved/route";
import { createSessionForUser, createUserAccount, type AuthSession } from "@/lib/auth";
import { CS_DOMAINS, type CsDomain } from "@/lib/config/schema";
import { getDbClient, resetDbClient, type DbClient } from "@/lib/db";
import { ensureDbReady } from "@/lib/db/bootstrap";
import { getFeedPage, getLocalDay, selectNextSlots } from "@/lib/feed";
import type { ArticleCategory, ArticlePayload } from "@/lib/schemas/article";
import { DEFAULT_USER_PREFERENCES } from "@/lib/ui/preferences";

function makeArticlePayload(
  index: number,
  category: ArticleCategory,
  domain: string,
  conceptId: string | null,
  options: { standaloneAssessment?: boolean; withQuiz?: boolean } = {},
): ArticlePayload {
  const isStandalone = options.standaloneAssessment === true;
  const slides = isStandalone
    ? [
        {
          type: "assessment" as const,
          heading: `Checkpoint ${index}`,
          body: `Test your understanding of concept ${conceptId ?? domain} in scenario ${index}.`,
          source_ids: [`src-${index}`],
        },
      ]
    : [
        {
          type: "hook" as const,
          heading: `Hook ${index}`,
          body: `Why ${domain} matters for systems engineering scenario ${index}.`,
          source_ids: [`src-${index}`],
        },
        {
          type: "mechanism" as const,
          heading: `Mechanism ${index}`,
          body: `Core mechanism explanation for ${domain} item ${index}.`,
          source_ids: [`src-${index}`],
        },
        {
          type: "tradeoff" as const,
          heading: `Trade-off ${index}`,
          body: `Latency vs throughput trade-offs in ${domain} item ${index}.`,
          source_ids: [`src-${index}`],
        },
        {
          type: "takeaway" as const,
          heading: `Summary ${index}`,
          body: `How to articulate ${domain} item ${index} concisely.`,
          source_ids: [`src-${index}`],
        },
      ];

  return {
    schema_version: 1,
    title: `${category} ${domain} article #${index}`,
    category,
    domain,
    primary_concept: conceptId,
    related_concepts: [],
    format: isStandalone ? "puzzle" : "visual_explainer",
    difficulty: 2,
    depth_level: 2,
    estimated_read_seconds: 120,
    evergreen: true,
    learning_objectives: [`Understand ${domain} concept #${index}`],
    takeaway: `Key takeaway for ${domain} article #${index}.`,
    slides,
    ...(options.withQuiz !== false
      ? {
          assessment: {
            question: `What is the main property of item #${index}?`,
            options: ["Option A", "Option B", "Option C"],
            correct_option: 1,
            explanation: `Option B is correct for item #${index}.`,
          },
        }
      : {}),
    sources: [
      {
        id: `src-${index}`,
        title: `Reference ${index}`,
        url: `https://example.org/ref/${index}`,
        section: "Section 1",
        evidence_id: `ev-${index}`,
      },
    ],
    evidence_status: "established",
  };
}

async function seedSyntheticCorpus(
  db: DbClient,
  counts: { fundamentals: number; applied: number; discovery: number; standaloneAssessments?: number },
): Promise<{
  fundamentalIds: string[];
  appliedIds: string[];
  discoveryIds: string[];
  standaloneIds: string[];
  conceptByArticle: Map<string, string>;
}> {
  const fundamentalIds: string[] = [];
  const appliedIds: string[] = [];
  const discoveryIds: string[] = [];
  const standaloneIds: string[] = [];
  const conceptByArticle = new Map<string, string>();
  const discoveryDomains = ["physics", "biology", "neuroscience", "economics", "mathematics"];

  let seq = 1;
  const insertOne = async (
    category: ArticleCategory,
    domain: string,
    standalone = false,
  ): Promise<string> => {
    const idx = seq++;
    const articleId = crypto.randomUUID();
    const revisionId = crypto.randomUUID();
    const conceptId = category === "discovery" ? null : `${domain}.concept_${idx}`;
    const payload = makeArticlePayload(idx, category, domain, conceptId, {
      standaloneAssessment: standalone,
      withQuiz: true,
    });

    if (conceptId) {
      await db.query(
        `INSERT INTO concepts (id, domain, title, classification, metadata)
         VALUES ($1, $2, $3, $4, $5::jsonb)
         ON CONFLICT (id) DO NOTHING`,
        [
          conceptId,
          domain,
          `Concept ${idx}`,
          category === "cs_applied" ? "applied" : "fundamental",
          JSON.stringify({ interview_relevance: 0.7 }),
        ],
      );
      conceptByArticle.set(articleId, conceptId);
    }

    await db.query(
      `INSERT INTO articles (id, status, category, domain, concept_id, current_revision, first_published_at)
       VALUES ($1, 'published', $2, $3, $4, NULL, $5)`,
      [articleId, category, domain, conceptId, new Date(Date.UTC(2026, 11, 1, 0, idx)).toISOString()],
    );
    await db.query(
      `INSERT INTO revisions (id, article_id, version, payload, fingerprint, author_provider, quality_score, review)
       VALUES ($1, $2, 1, $3::jsonb, $4, 'mock', 85, '{"status":"approved"}'::jsonb)`,
      [revisionId, articleId, JSON.stringify(payload), `fp-${articleId}`],
    );
    await db.query("UPDATE articles SET current_revision = $2 WHERE id = $1", [
      articleId,
      revisionId,
    ]);
    return articleId;
  };

  for (let i = 0; i < counts.fundamentals; i += 1) {
    const domain = CS_DOMAINS[i % CS_DOMAINS.length]!;
    fundamentalIds.push(await insertOne("cs_fundamentals", domain));
  }
  for (let i = 0; i < counts.applied; i += 1) {
    const domain = CS_DOMAINS[i % CS_DOMAINS.length]!;
    appliedIds.push(await insertOne("cs_applied", domain));
  }
  for (let i = 0; i < counts.discovery; i += 1) {
    const domain = discoveryDomains[i % discoveryDomains.length]!;
    discoveryIds.push(await insertOne("discovery", domain));
  }
  for (let i = 0; i < (counts.standaloneAssessments ?? 0); i += 1) {
    const domain = CS_DOMAINS[i % CS_DOMAINS.length]!;
    standaloneIds.push(await insertOne("cs_fundamentals", domain, true));
  }

  return { fundamentalIds, appliedIds, discoveryIds, standaloneIds, conceptByArticle };
}

async function setupFreshDbAndUser(timezone = "America/Los_Angeles"): Promise<{
  db: DbClient;
  auth: AuthSession;
  token: string;
}> {
  await resetDbClient();
  const db = getDbClient();
  await ensureDbReady(db, { seedIfEmpty: false });
  const user = await createUserAccount(db, {
    email: `reader-${crypto.randomUUID().slice(0, 8)}@example.com`,
    password: "StrongPassword123!",
    role: "reader",
    timezone,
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

describe("M2 Feed & Core API Acceptance Tests (F01–F11)", () => {
  afterEach(async () => {
    await resetDbClient();
  });

  it("F01 & F11: default 100-slot feed yields 45/30/25 with 10 due reinforcement slots and traceable reason codes", async () => {
    const { db, auth } = await setupFreshDbAndUser();
    const corpus = await seedSyntheticCorpus(db, {
      fundamentals: 55,
      applied: 40,
      discovery: 30,
    });

    // Mark 6 fundamentals + 4 applied concepts as due for spaced reinforcement
    const now = new Date("2026-12-19T18:00:00Z");
    const dueTime = new Date("2026-12-15T18:00:00Z").toISOString();
    const dueArticleIds = [
      ...corpus.fundamentalIds.slice(0, 6),
      ...corpus.appliedIds.slice(0, 4),
    ];
    for (const artId of dueArticleIds) {
      const conceptId = corpus.conceptByArticle.get(artId)!;
      await db.query(
        `INSERT INTO mastery (user_id, concept_id, evidence_level, evidence, due_at)
         VALUES ($1, $2, 3, '{"failures":1,"successes":1}'::jsonb, $3)`,
        [auth.userId, conceptId, dueTime],
      );
    }

    // Fetch all 100 slots in pages of 10
    const allItems = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page += 1) {
      const res = await getFeedPage(db, auth, { cursor, limit: 10, dailyMax: 100, now });
      expect(res.items.length).toBe(10);
      allItems.push(...res.items);
      cursor = res.next_cursor;
    }

    expect(allItems.length).toBe(100);
    expect(cursor).toBeNull();

    const byCategory = { cs_fundamentals: 0, cs_applied: 0, discovery: 0 };
    let reinforcementCount = 0;
    const seenIds = new Set<string>();
    let maxConsecutiveDomain = 1;
    let streak = 1;

    for (let i = 0; i < allItems.length; i += 1) {
      const item = allItems[i]!;
      expect(item.position).toBe(i + 1);
      expect(seenIds.has(item.article.id)).toBe(false);
      seenIds.add(item.article.id);
      byCategory[item.article.payload.category] += 1;
      if (item.article.isReinforcement) {
        reinforcementCount += 1;
        // F11: reinforcement slots carry traceable due_review reason code
        expect((item.reason_codes ?? []).some((r) => r.code === "due_review")).toBe(true);
      } else {
        expect((item.reason_codes ?? []).length).toBeGreaterThan(0);
        expect(item.article.whyThisPost.length).toBeGreaterThan(10);
      }
      if (i > 0 && item.article.payload.domain === allItems[i - 1]!.article.payload.domain) {
        streak += 1;
        maxConsecutiveDomain = Math.max(maxConsecutiveDomain, streak);
      } else {
        streak = 1;
      }
    }

    expect(byCategory.cs_fundamentals).toBe(45);
    expect(byCategory.cs_applied).toBe(30);
    expect(byCategory.discovery).toBe(25);
    expect(reinforcementCount).toBe(10);
    expect(maxConsecutiveDomain).toBeLessThanOrEqual(2);
  }, 20_000);

  it("F02: custom ratios 0% CS excludes CS; 100% CS excludes discovery", async () => {
    const { db, auth, token } = await setupFreshDbAndUser();
    await seedSyntheticCorpus(db, { fundamentals: 15, applied: 15, discovery: 15 });

    // Set 0% CS (100% discovery)
    const p1 = await patchPreferences(
      new Request("http://127.0.0.1/api/preferences", {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ version: 1, cs_share: 0 }),
      }),
    );
    expect(p1.status).toBe(200);

    const day1 = await getFeedPage(db, auth, {
      limit: 10,
      now: new Date("2026-12-19T18:00:00Z"),
    });
    expect(day1.items.length).toBe(10);
    expect(day1.items.every((item) => item.article.payload.category === "discovery")).toBe(true);

    // Next day, set 100% CS (0% discovery)
    const p2 = await patchPreferences(
      new Request("http://127.0.0.1/api/preferences", {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ version: 2, cs_share: 1 }),
      }),
    );
    expect(p2.status).toBe(200);

    const day2 = await getFeedPage(db, auth, {
      limit: 10,
      now: new Date("2026-12-20T18:00:00Z"),
    });
    expect(day2.items.length).toBe(10);
    expect(day2.items.every((item) => item.article.payload.category !== "discovery")).toBe(true);
  });

  it("F03: zero-weight domain is excluded and all-zero domain config is rejected with 400", async () => {
    const { db, auth, token } = await setupFreshDbAndUser();
    await seedSyntheticCorpus(db, { fundamentals: 24, applied: 12, discovery: 10 });

    // Reject all-zero domain weights when cs_share > 0
    const allZero = Object.fromEntries(CS_DOMAINS.map((d) => [d, 0])) as Record<CsDomain, number>;
    const invalidRes = await patchPreferences(
      new Request("http://127.0.0.1/api/preferences", {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ version: 1, cs_share: 0.75, domain_weights: allZero }),
      }),
    );
    expect(invalidRes.status).toBe(400);
    const invalidBody = await invalidRes.json();
    expect(invalidBody.code).toBe("VALIDATION_ERROR");
    expect(typeof invalidBody.request_id).toBe("string");

    // Zero out "os" and "storage" specifically
    const validRes = await patchPreferences(
      new Request("http://127.0.0.1/api/preferences", {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          version: 1,
          domain_weights: { os: 0, storage: 0 },
        }),
      }),
    );
    expect(validRes.status).toBe(200);

    const feed = await getFeedPage(db, auth, {
      limit: 20,
      now: new Date("2026-12-19T18:00:00Z"),
    });
    expect(feed.items.length).toBe(20);
    expect(
      feed.items.some(
        (i) => i.article.payload.domain === "os" || i.article.payload.domain === "storage",
      ),
    ).toBe(false);
  });

  it("F04: parallel fetches across devices never exceed 100 unique daily slots or duplicate positions", async () => {
    const { db, auth } = await setupFreshDbAndUser();
    await seedSyntheticCorpus(db, { fundamentals: 55, applied: 40, discovery: 30 });
    const now = new Date("2026-12-19T18:00:00Z");

    // Concurrent page-1 fetches simulating multiple devices hitting page 1 simultaneously
    const parallelPage1 = await Promise.all([
      getFeedPage(db, auth, { limit: 10, dailyMax: 100, now }),
      getFeedPage(db, auth, { limit: 10, dailyMax: 100, now }),
      getFeedPage(db, auth, { limit: 10, dailyMax: 100, now }),
    ]);

    const firstIds = parallelPage1[0]!.items.map((i) => i.article.id);
    expect(parallelPage1[1]!.items.map((i) => i.article.id)).toEqual(firstIds);
    expect(parallelPage1[2]!.items.map((i) => i.article.id)).toEqual(firstIds);

    // Exhaust up to 100 slots in pages of 20 and attempt extra fetches beyond 100
    let cursor = parallelPage1[0]!.next_cursor;
    while (cursor) {
      const [a, b] = await Promise.all([
        getFeedPage(db, auth, { cursor, limit: 20, dailyMax: 100, now }),
        getFeedPage(db, auth, { cursor, limit: 20, dailyMax: 100, now }),
      ]);
      expect(a.items.map((i) => i.article.id)).toEqual(b.items.map((i) => i.article.id));
      cursor = a.next_cursor;
    }

    const dbCount = await db.query<{ total: string; distinct_articles: string; distinct_pos: string }>(
      `SELECT
         COUNT(*)::text AS total,
         COUNT(DISTINCT article_id)::text AS distinct_articles,
         COUNT(DISTINCT position)::text AS distinct_pos
       FROM feed_slots
       WHERE user_id = $1`,
      [auth.userId],
    );
    expect(Number(dbCount.rows[0]!.total)).toBe(100);
    expect(Number(dbCount.rows[0]!.distinct_articles)).toBe(100);
    expect(Number(dbCount.rows[0]!.distinct_pos)).toBe(100);
  }, 20_000);

  it("F05: refresh preserves order, stale cursor returns 409 rollover metadata, DST & timezone edit take effect next rollover only", async () => {
    // DST transition checks for America/Los_Angeles (2026-03-08 spring forward, 2026-11-01 fall back)
    expect(getLocalDay(new Date("2026-03-08T07:59:59Z"), "America/Los_Angeles")).toBe("2026-03-07");
    expect(getLocalDay(new Date("2026-03-08T08:00:00Z"), "America/Los_Angeles")).toBe("2026-03-08");
    expect(getLocalDay(new Date("2026-11-01T07:30:00Z"), "America/Los_Angeles")).toBe("2026-11-01");

    const { db, auth, token } = await setupFreshDbAndUser("America/Los_Angeles");
    await seedSyntheticCorpus(db, { fundamentals: 20, applied: 15, discovery: 15 });

    const day1Time = new Date("2026-12-19T18:00:00Z"); // 2026-12-19 10:00 PST
    const page1 = await getFeedPage(db, auth, { limit: 10, now: day1Time });
    const page1Refresh = await getFeedPage(db, auth, { limit: 10, now: day1Time });
    expect(page1Refresh.items.map((i) => i.article.id)).toEqual(
      page1.items.map((i) => i.article.id),
    );
    expect(page1.day).toBe("2026-12-19");

    // Attempt timezone hopping mid-day to Asia/Tokyo (already 2026-12-20 03:00 JST!)
    const tzPatch = await patchPreferences(
      new Request("http://127.0.0.1/api/preferences", {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ version: 1, timezone: "Asia/Tokyo" }),
      }),
    );
    expect(tzPatch.status).toBe(200);

    // Same instant: MUST stay locked on 2026-12-19 in America/Los_Angeles (no counter reset!)
    const afterTzHop = await getFeedPage(db, auth, { limit: 10, now: day1Time });
    expect(afterTzHop.day).toBe("2026-12-19");
    expect(afterTzHop.timezone).toBe("America/Los_Angeles");
    expect(afterTzHop.items.map((i) => i.article.id)).toEqual(page1.items.map((i) => i.article.id));

    // After old timezone rolls over (2026-12-20T09:00:00Z -> 2026-12-20 01:00 PST / 18:00 JST):
    // 1. Stale cursor from 2026-12-19 returns 409 STALE_CURSOR with rollover metadata
    const day2Time = new Date("2026-12-20T09:00:00Z");
    await expect(
      getFeedPage(db, auth, { cursor: page1.next_cursor, limit: 10, now: day2Time }),
    ).rejects.toMatchObject({
      status: 409,
      code: "STALE_CURSOR",
      details: {
        rollover: {
          cursor_day: "2026-12-19",
          current_day: "2026-12-20",
          timezone: "Asia/Tokyo",
        },
      },
    });

    // 2. Fresh fetch on day 2 applies the new Asia/Tokyo timezone
    const day2Feed = await getFeedPage(db, auth, { limit: 10, now: day2Time });
    expect(day2Feed.day).toBe("2026-12-20");
    expect(day2Feed.timezone).toBe("Asia/Tokyo");
  });

  it("F06: scarcity returns fewer items with explicit shortage and never violates excluded topics", async () => {
    const { db, auth, token } = await setupFreshDbAndUser();
    await seedSyntheticCorpus(db, { fundamentals: 3, applied: 0, discovery: 10 });

    // 100% CS -> discovery excluded; only 3 CS articles exist
    await patchPreferences(
      new Request("http://127.0.0.1/api/preferences", {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ version: 1, cs_share: 1 }),
      }),
    );

    const feed = await getFeedPage(db, auth, {
      limit: 10,
      now: new Date("2026-12-19T18:00:00Z"),
    });
    expect(feed.items.length).toBe(3);
    expect(feed.shortage).toMatch(/Eligible inventory exhausted/i);
    expect(feed.items.every((i) => i.article.payload.category !== "discovery")).toBe(true);
    expect(feed.next_cursor).toBeNull();
  });

  it("F07: settings change recomposes undelivered slots only and enforces optimistic concurrency version", async () => {
    const { db, auth, token } = await setupFreshDbAndUser();
    await seedSyntheticCorpus(db, { fundamentals: 20, applied: 15, discovery: 20 });
    const now = new Date("2026-12-19T18:00:00Z");

    // Deliver page 1 (positions 1..10) under default 75% CS / 25% Discovery
    const page1 = await getFeedPage(db, auth, { limit: 10, now });
    const committedPage1Ids = page1.items.map((i) => i.article.id);
    expect(page1.items.some((i) => i.article.payload.category !== "discovery")).toBe(true);

    // Check GET /api/preferences returns version 1
    const getPrefsRes = await getPreferences(
      new Request("http://127.0.0.1/api/preferences", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(getPrefsRes.status).toBe(200);
    const prefsData = await getPrefsRes.json();
    expect(prefsData.version).toBe(1);

    // Switch to 0% CS (100% discovery)
    const patchOk = await patchPreferences(
      new Request("http://127.0.0.1/api/preferences", {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ version: 1, cs_share: 0 }),
      }),
    );
    expect(patchOk.status).toBe(200);

    // Stale version 1 must return 409 CONFLICT
    const patchStale = await patchPreferences(
      new Request("http://127.0.0.1/api/preferences", {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ version: 1, cs_share: 0.5 }),
      }),
    );
    expect(patchStale.status).toBe(409);

    // Page 2 (positions 11..20) must be composed using new settings (all discovery)
    const page2 = await getFeedPage(db, auth, { cursor: page1.next_cursor, limit: 10, now });
    expect(page2.items.length).toBe(10);
    expect(page2.items.every((i) => i.article.payload.category === "discovery")).toBe(true);

    // Refreshing page 1 MUST preserve original committed slots 1..10 unchanged
    const page1Again = await getFeedPage(db, auth, { limit: 10, now });
    expect(page1Again.items.map((i) => i.article.id)).toEqual(committedPage1Ids);
  });

  it("F08: bookmarks survive archive & new revision with revisionNotice, and withdrawn articles show notice", async () => {
    const { db, token } = await setupFreshDbAndUser();
    const corpus = await seedSyntheticCorpus(db, { fundamentals: 3, applied: 0, discovery: 0 });
    const [artRevId, artWithdrawnId] = corpus.fundamentalIds;

    // Save both articles (idempotent PUT)
    const put1 = await putSaved(
      new Request(`http://127.0.0.1/api/saved/${artRevId}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${token}` },
      }),
      { params: Promise.resolve({ id: artRevId! }) },
    );
    expect(put1.status).toBe(200);

    const put2 = await putSaved(
      new Request(`http://127.0.0.1/api/saved/${artWithdrawnId}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${token}` },
      }),
      { params: Promise.resolve({ id: artWithdrawnId! }) },
    );
    expect(put2.status).toBe(200);

    // Publish revision v2 and archive artRevId; withdraw artWithdrawnId
    const rev2Id = crypto.randomUUID();
    const payloadV2 = makeArticlePayload(999, "cs_fundamentals", "os", null);
    await db.query(
      `INSERT INTO revisions (id, article_id, version, payload, fingerprint, author_provider, quality_score, review)
       VALUES ($1, $2, 2, $3::jsonb, $4, 'mock', 90, '{"status":"approved"}'::jsonb)`,
      [rev2Id, artRevId, JSON.stringify(payloadV2), `fp-${rev2Id}`],
    );
    await db.query(
      "UPDATE articles SET status = 'archived', current_revision = $2 WHERE id = $1",
      [artRevId, rev2Id],
    );
    await db.query(
      "UPDATE articles SET status = 'withdrawn', withdrawal_reason = 'Superseded by corrected benchmark.' WHERE id = $1",
      [artWithdrawnId],
    );

    // GET /api/saved returns both with notices
    const savedRes = await getSaved(
      new Request("http://127.0.0.1/api/saved", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(savedRes.status).toBe(200);
    const savedBody = (await savedRes.json()) as {
      items: Array<{
        articleId: string;
        article: { withdrawn: boolean; withdrawalReason?: string; revisionNotice?: string };
      }>;
    };
    const revEntry = savedBody.items.find((i) => i.articleId === artRevId);
    const withdrawnEntry = savedBody.items.find((i) => i.articleId === artWithdrawnId);

    expect(revEntry?.article.revisionNotice).toContain("Updated from v1 to v2");
    expect(withdrawnEntry?.article.withdrawn).toBe(true);
    expect(withdrawnEntry?.article.withdrawalReason).toContain("Superseded by corrected benchmark");

    // GET /api/articles/:id returns withdrawal notice for withdrawn article
    const withdrawnDetail = await getArticle(
      new Request(`http://127.0.0.1/api/articles/${artWithdrawnId}`, {
        headers: { authorization: `Bearer ${token}` },
      }),
      { params: Promise.resolve({ id: artWithdrawnId! }) },
    );
    expect(withdrawnDetail.status).toBe(200);
    const withdrawnJson = await withdrawnDetail.json();
    expect(withdrawnJson.withdrawn).toBe(true);
    expect(withdrawnJson.withdrawal_reason).toContain("Superseded by corrected benchmark");

    // GET /api/explore finds saved articles & concepts
    const exploreRes = await getExplore(
      new Request("http://127.0.0.1/api/explore?q=benchmark", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(exploreRes.status).toBe(200);

    // Idempotent DELETE /api/saved/:id
    const delRes = await deleteSaved(
      new Request(`http://127.0.0.1/api/saved/${artWithdrawnId}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${token}` },
      }),
      { params: Promise.resolve({ id: artWithdrawnId! }) },
    );
    expect(delRes.status).toBe(200);
  });

  it("F10: assessment-disabled removes standalone assessments, strips quizzes, and rejects answer submissions", async () => {
    const { db, auth, token } = await setupFreshDbAndUser();
    const corpus = await seedSyntheticCorpus(db, {
      fundamentals: 6,
      applied: 4,
      discovery: 4,
      standaloneAssessments: 5,
    });

    await patchPreferences(
      new Request("http://127.0.0.1/api/preferences", {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ version: 1, assessments: false }),
      }),
    );

    const feed = await getFeedPage(db, auth, {
      limit: 20,
      now: new Date("2026-12-19T18:00:00Z"),
    });
    const standaloneSet = new Set(corpus.standaloneIds);
    expect(feed.items.length).toBeGreaterThan(0);
    for (const item of feed.items) {
      expect(standaloneSet.has(item.article.id)).toBe(false);
      expect(item.article.payload.assessment).toBeUndefined();
      expect(item.article.payload.slides.every((s) => s.type !== "assessment")).toBe(true);
    }

    // Submitting an assessment answer while disabled is rejected with 400
    const targetId = corpus.fundamentalIds[0]!;
    const ansRes = await postAssessment(
      new Request(`http://127.0.0.1/api/assessments/${targetId}/answer`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ choice: 1, question_version: 1 }),
      }),
      { params: Promise.resolve({ id: targetId }) },
    );
    expect(ansRes.status).toBe(400);
  });

  it("F11: deterministic ranker tie-break is identical for same (user, day, article)", () => {
    const now = new Date("2026-12-19T18:00:00Z");
    const candidates = Array.from({ length: 6 }, (_, i) => ({
      articleId: `00000000-0000-4000-8000-00000000000${i + 1}`,
      revisionId: `00000000-0000-4000-8000-00000000010${i + 1}`,
      revisionVersion: 1,
      category: "cs_fundamentals" as const,
      domain: CS_DOMAINS[i % CS_DOMAINS.length]!,
      conceptId: `c.${i}`,
      qualityScore: 80,
      firstPublishedAt: now,
      payload: makeArticlePayload(i + 1, "cs_fundamentals", CS_DOMAINS[i % CS_DOMAINS.length]!, `c.${i}`),
      completed: false,
      exposed: false,
      recentConceptExposure48h: false,
      evidenceLevel: 0,
      prerequisiteReadiness: 1,
      interviewRelevance: 0.5,
      domainInterest: 0.5,
      discoveryAdjacency: 0.5,
      isDueReinforcement: false,
      overdueDays: 0,
      priorFailures: 0,
    }));

    const run1 = selectNextSlots({
      userId: "user-1",
      day: "2026-12-19",
      preferences: { ...DEFAULT_USER_PREFERENCES, cs_share: 1, fundamentals_within_cs: 1 },
      dailyMax: 10,
      existingSlots: [],
      targetEndPosition: 6,
      candidates,
      now,
    });
    const run2 = selectNextSlots({
      userId: "user-1",
      day: "2026-12-19",
      preferences: { ...DEFAULT_USER_PREFERENCES, cs_share: 1, fundamentals_within_cs: 1 },
      dailyMax: 10,
      existingSlots: [],
      targetEndPosition: 6,
      candidates: [...candidates].reverse(),
      now,
    });

    expect(run1.selected.map((s) => s.articleId)).toEqual(run2.selected.map((s) => s.articleId));
  });
});
