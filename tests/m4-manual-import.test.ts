import { afterEach, describe, expect, it } from "vitest";

import { POST as postAdminImport } from "@/app/api/admin/import/route";
import { createSessionForUser, createUserAccount } from "@/lib/auth";
import { loadConfig } from "@/lib/config/loader";
import { HARD_LIMITS } from "@/lib/config/schema";
import { getDbClient, resetDbClient } from "@/lib/db";
import { ensureDbReady } from "@/lib/db/bootstrap";
import { getLocalDay } from "@/lib/feed/calendar";
import { createMockProviderSuite } from "@/lib/providers";

async function buildValidImportPayload(overrides: Record<string, unknown> = {}) {
  const suite = createMockProviderSuite();
  const brief = (await suite.planner.planBriefs({
    available_brief_slots: 1,
    unseen_reserve_count: 0,
    unseen_reserve_target: 10,
    candidate_concepts: [
      {
        id: "cpu.registers",
        domain: "cpu",
        title: "Registers",
        classification: "fundamental",
      },
    ],
  }))[0]!;

  const article = await suite.author.draftArticle(brief);
  const review = await suite.reviewer.reviewArticle(article, brief.sources);

  return {
    article,
    sources: brief.sources,
    author_provider: "codex_cli",
    review: {
      ...review,
      provider: "claude_code",
    },
    ...overrides,
  };
}

describe("M4 Manual Artifact Import (POST /api/admin/import)", () => {
  afterEach(async () => {
    await resetDbClient();
  });

  it("enforces owner-only authorization (401 unauthenticated, 403 reader, 201 owner)", async () => {
    await resetDbClient();
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });

    const payload = await buildValidImportPayload();

    // Unauthenticated -> 401
    const unauth = await postAdminImport(
      new Request("http://127.0.0.1/api/admin/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      }),
    );
    expect(unauth.status).toBe(401);

    // Reader -> 403
    const reader = await createUserAccount(db, {
      email: "reader-import@example.com",
      password: "ReaderPassword123!",
      role: "reader",
    });
    const readerSession = await createSessionForUser(db, reader.id);
    const forbidden = await postAdminImport(
      new Request("http://127.0.0.1/api/admin/import", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `xcura_session=${readerSession.token}`,
        },
        body: JSON.stringify(payload),
      }),
    );
    expect(forbidden.status).toBe(403);

    // Owner -> 201 published + audited
    const owner = await createUserAccount(db, {
      email: "owner-import@example.com",
      password: "OwnerPassword123!",
      role: "owner",
    });
    const ownerSession = await createSessionForUser(db, owner.id);
    const ok = await postAdminImport(
      new Request("http://127.0.0.1/api/admin/import", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `xcura_session=${ownerSession.token}`,
        },
        body: JSON.stringify(payload),
      }),
    );
    expect(ok.status).toBe(201);
    const body = await ok.json();
    expect(body.status).toBe("published");
    expect(body.author_provider).toBe("codex_cli");
    expect(body.reviewer_provider).toBe("claude_code");
    expect(body.first_publications_today).toBe(1);
    expect(body.briefs_started_today).toBe(1);
    expect(body.daily_cap).toBe(HARD_LIMITS.MAX_DAILY_FIRST_PUBLICATIONS);

    const audit = await db.query<{ action: string }>(
      `SELECT action FROM audit_events WHERE action = 'admin.import.published'`,
    );
    expect(audit.rows.length).toBe(1);
  });

  it("enforces deterministic gate and independent review requirement, auditing rejections", async () => {
    await resetDbClient();
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });

    const owner = await createUserAccount(db, {
      email: "owner-gate@example.com",
      password: "OwnerPassword123!",
      role: "owner",
    });
    const session = await createSessionForUser(db, owner.id);

    // 1. Self-review (review.provider === author_provider) rejected
    const basePayload = await buildValidImportPayload();
    const selfReviewRes = await postAdminImport(
      new Request("http://127.0.0.1/api/admin/import", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `xcura_session=${session.token}`,
        },
        body: JSON.stringify({
          ...basePayload,
          review: {
            ...basePayload.review,
            provider: basePayload.author_provider,
          },
        }),
      }),
    );
    expect(selfReviewRes.status).toBe(400);
    const selfReviewBody = await selfReviewRes.json();
    expect(selfReviewBody.code).toBe("VALIDATION_ERROR");

    // 2. Deterministic gate failure (unknown concept id) rejected
    const badGateRes = await postAdminImport(
      new Request("http://127.0.0.1/api/admin/import", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `xcura_session=${session.token}`,
        },
        body: JSON.stringify({
          ...basePayload,
          article: {
            ...basePayload.article,
            primary_concept: "cs.nonexistent.unknown_concept",
          },
        }),
      }),
    );
    expect(badGateRes.status).toBe(400);

    const rejectedAudits = await db.query<{ action: string }>(
      `SELECT action FROM audit_events WHERE action = 'admin.import.rejected'`,
    );
    expect(rejectedAudits.rows.length).toBe(2);
  });

  it("enforces daily 25/day cap with 429 RATE_LIMITED and retry-after header", async () => {
    await resetDbClient();
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });

    const owner = await createUserAccount(db, {
      email: "owner-cap@example.com",
      password: "OwnerPassword123!",
      role: "owner",
      timezone: "America/Los_Angeles",
    });
    const session = await createSessionForUser(db, owner.id);

    const today = getLocalDay(new Date(), owner.timezone);
    await db.query(
      `INSERT INTO generation_days (day, timezone, briefs_started, first_publications)
       VALUES ($1, $2, 25, 25)
       ON CONFLICT (day) DO UPDATE SET briefs_started = 25, first_publications = 25`,
      [today, owner.timezone],
    );

    const payload = await buildValidImportPayload();
    const res = await postAdminImport(
      new Request("http://127.0.0.1/api/admin/import", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `xcura_session=${session.token}`,
        },
        body: JSON.stringify(payload),
      }),
    );

    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("3600");
    const body = await res.json();
    expect(body.code).toBe("RATE_LIMITED");
  });

  it("M4 hardening: uses canonical loadConfig().timezone instead of owner.timezone and rejects non-HTTPS source URLs", async () => {
    await resetDbClient();
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });

    const canonicalConfig = loadConfig();
    const canonicalToday = getLocalDay(new Date(), canonicalConfig.timezone);

    // Owner has a completely different personal timezone (UTC+14 vs default America/Los_Angeles)
    const owner = await createUserAccount(db, {
      email: "owner-tz@example.com",
      password: "OwnerPassword123!",
      role: "owner",
      timezone: "Pacific/Kiritimati",
    });
    const session = await createSessionForUser(db, owner.id);

    // 1. Rejects non-HTTPS source URLs (even on unreferenced extra entries in `sources`)
    const basePayload = await buildValidImportPayload();
    const insecureSourceRes = await postAdminImport(
      new Request("http://127.0.0.1/api/admin/import", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `xcura_session=${session.token}`,
        },
        body: JSON.stringify({
          ...basePayload,
          sources: [
            ...basePayload.sources,
            {
              id: "src-insecure-extra",
              url: "http://example.com/unreferenced-insecure-source",
              title: "Insecure Extra Source",
              section: "Appendix",
              evidence_id: "ev-insecure-extra",
              excerpt: "Unreferenced insecure URL must be rejected.",
            },
          ],
        }),
      }),
    );
    expect(insecureSourceRes.status).toBe(400);
    const insecureBody = await insecureSourceRes.json();
    expect(insecureBody.code).toBe("VALIDATION_ERROR");

    const persistedInsecure = await db.query<{ id: string }>(
      `SELECT id FROM sources WHERE url = 'http://example.com/unreferenced-insecure-source'`,
    );
    expect(persistedInsecure.rows.length).toBe(0);

    // 2. Cap reached in canonical global timezone blocks import even when owner.timezone differs
    await db.query(
      `INSERT INTO generation_days (day, timezone, briefs_started, first_publications)
       VALUES ($1, $2, 25, 25)
       ON CONFLICT (day) DO UPDATE SET briefs_started = 25, first_publications = 25`,
      [canonicalToday, canonicalConfig.timezone],
    );

    const cappedRes = await postAdminImport(
      new Request("http://127.0.0.1/api/admin/import", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `xcura_session=${session.token}`,
        },
        body: JSON.stringify(basePayload),
      }),
    );
    expect(cappedRes.status).toBe(429);

    // 3. When under cap, generation_days uses canonicalConfig.timezone (not owner.timezone)
    await db.query(`DELETE FROM generation_days`);
    const okRes = await postAdminImport(
      new Request("http://127.0.0.1/api/admin/import", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `xcura_session=${session.token}`,
        },
        body: JSON.stringify(basePayload),
      }),
    );
    expect(okRes.status).toBe(201);
    const okBody = await okRes.json();
    expect(okBody.generation_day).toBe(canonicalToday);

    const dayRows = await db.query<{ day: string; timezone: string }>(
      `SELECT day::text AS day, timezone FROM generation_days`,
    );
    expect(dayRows.rows).toEqual([
      { day: canonicalToday, timezone: canonicalConfig.timezone },
    ]);
  });
});
