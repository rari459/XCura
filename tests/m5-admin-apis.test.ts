import { afterEach, describe, expect, it } from "vitest";

import { POST as postAdminWithdraw } from "@/app/api/admin/articles/[id]/withdraw/route";
import { POST as postAdminBriefs } from "@/app/api/admin/briefs/route";
import { GET as getAdminHealth } from "@/app/api/admin/health/route";
import { POST as postAdminImport } from "@/app/api/admin/import/route";
import { POST as postAdminJobRetry } from "@/app/api/admin/jobs/[id]/retry/route";
import { GET as getAdminJobs } from "@/app/api/admin/jobs/route";
import { POST as postAdminPause } from "@/app/api/admin/pause/route";
import {
  createManualBrief,
  getPipelinePauseState,
  setPipelinePauseState,
} from "@/lib/admin/service";
import { ApiError } from "@/lib/api/errors";
import { createSessionForUser, createUserAccount } from "@/lib/auth";
import { loadConfig } from "@/lib/config/loader";
import { HARD_LIMITS } from "@/lib/config/schema";
import { getDbClient, resetDbClient } from "@/lib/db";
import { ensureDbReady } from "@/lib/db/bootstrap";
import type { DbClient } from "@/lib/db/types";
import { getLocalDay } from "@/lib/feed/calendar";
import { runWorkerCycle } from "@/worker";

const DUMMY_UUID = "00000000-0000-4000-8000-000000000001";

async function setupUsers() {
  const db = getDbClient();
  await ensureDbReady(db, { seedIfEmpty: true });

  const reader = await createUserAccount(db, {
    email: "reader-m5@example.com",
    password: "ReaderPassword123!",
    role: "reader",
  });
  const readerSession = await createSessionForUser(db, reader.id);

  const owner = await createUserAccount(db, {
    email: "owner-m5@example.com",
    password: "OwnerPassword123!",
    role: "owner",
  });
  const ownerSession = await createSessionForUser(db, owner.id);

  return {
    db,
    reader,
    readerCookie: `xcura_session=${readerSession.token}`,
    owner,
    ownerCookie: `xcura_session=${ownerSession.token}`,
  };
}

describe("M5 Admin APIs (S01 authz, O01 visibility, audit logging, pause/retry/briefs/withdraw)", () => {
  afterEach(async () => {
    await resetDbClient();
  });

  it("S01: rejects unauthenticated (401) and non-owner reader (403) on every /api/admin/* route", async () => {
    await resetDbClient();
    const { readerCookie } = await setupUsers();

    const routes: Array<{ name: string; call: (cookie?: string) => Promise<Response> }> = [
      {
        name: "GET /api/admin/health",
        call: (cookie) =>
          getAdminHealth(
            new Request("http://127.0.0.1/api/admin/health", {
              headers: cookie ? { cookie } : {},
            }),
          ),
      },
      {
        name: "GET /api/admin/jobs",
        call: (cookie) =>
          getAdminJobs(
            new Request("http://127.0.0.1/api/admin/jobs", {
              headers: cookie ? { cookie } : {},
            }),
          ),
      },
      {
        name: "POST /api/admin/jobs/:id/retry",
        call: (cookie) =>
          postAdminJobRetry(
            new Request(`http://127.0.0.1/api/admin/jobs/${DUMMY_UUID}/retry`, {
              method: "POST",
              headers: cookie ? { cookie } : {},
            }),
            { params: Promise.resolve({ id: DUMMY_UUID }) },
          ),
      },
      {
        name: "POST /api/admin/pause",
        call: (cookie) =>
          postAdminPause(
            new Request("http://127.0.0.1/api/admin/pause", {
              method: "POST",
              headers: {
                "content-type": "application/json",
                ...(cookie ? { cookie } : {}),
              },
              body: JSON.stringify({ paused: true }),
            }),
          ),
      },
      {
        name: "POST /api/admin/briefs",
        call: (cookie) =>
          postAdminBriefs(
            new Request("http://127.0.0.1/api/admin/briefs", {
              method: "POST",
              headers: {
                "content-type": "application/json",
                ...(cookie ? { cookie } : {}),
              },
              body: JSON.stringify({ mode: "plan_next", count: 1 }),
            }),
          ),
      },
      {
        name: "POST /api/admin/articles/:id/withdraw",
        call: (cookie) =>
          postAdminWithdraw(
            new Request(`http://127.0.0.1/api/admin/articles/${DUMMY_UUID}/withdraw`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                ...(cookie ? { cookie } : {}),
              },
              body: JSON.stringify({ action: "withdraw", reason: "test" }),
            }),
            { params: Promise.resolve({ id: DUMMY_UUID }) },
          ),
      },
      {
        name: "POST /api/admin/import",
        call: (cookie) =>
          postAdminImport(
            new Request("http://127.0.0.1/api/admin/import", {
              method: "POST",
              headers: {
                "content-type": "application/json",
                ...(cookie ? { cookie } : {}),
              },
              body: JSON.stringify({}),
            }),
          ),
      },
    ];

    for (const route of routes) {
      const unauthRes = await route.call();
      expect(unauthRes.status, `${route.name} unauthenticated`).toBe(401);

      const readerRes = await route.call(readerCookie);
      expect(readerRes.status, `${route.name} reader`).toBe(403);
    }
  });

  it("O01: GET /api/admin/health exposes reserve by bucket/domain, provider state, and explicit unknown quota/cost", async () => {
    await resetDbClient();
    const { db, ownerCookie } = await setupUsers();

    const res = await getAdminHealth(
      new Request("http://127.0.0.1/api/admin/health", {
        headers: { cookie: ownerCookie },
      }),
    );
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.status).toBe("ok");
    expect(body.db.ready).toBe(true);
    expect(body.paused.generation_paused).toBe(false);
    expect(body.reserve.total_published).toBeGreaterThan(0);
    expect(body.reserve.by_category).toHaveProperty("cs_fundamentals");
    expect(body.reserve.by_category).toHaveProperty("cs_applied");
    expect(body.reserve.by_category).toHaveProperty("discovery");
    expect(Object.keys(body.reserve.by_domain).length).toBeGreaterThan(0);
    expect(body.reserve.daily_caps.briefs_cap).toBe(HARD_LIMITS.MAX_DAILY_NEW_BRIEFS);
    expect(body.reserve.daily_caps.first_publications_cap).toBe(
      HARD_LIMITS.MAX_DAILY_FIRST_PUBLICATIONS,
    );

    // Explicit unknown quota/cost — never invented
    expect(body.quota_cost.paid_inference_budget_usd).toBe(0);
    expect(body.quota_cost.paid_fallback).toBe(false);
    expect(body.quota_cost.estimated_cost_usd).toBe("unknown");
    expect(body.quota_cost.provider_quota_remaining).toBe("unknown");
    expect(body.quota_cost.billing_telemetry_available).toBe(false);

    const auditRes = await db.query<{ action: string }>(
      `SELECT action FROM audit_events WHERE action = 'admin.health.read'`,
    );
    expect(auditRes.rows.length).toBe(1);
  });

  it("POST /api/admin/pause toggles durable pause state, audits, and pauses worker execution", async () => {
    await resetDbClient();
    const { db, ownerCookie } = await setupUsers();

    const pauseRes = await postAdminPause(
      new Request("http://127.0.0.1/api/admin/pause", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: ownerCookie,
        },
        body: JSON.stringify({ paused: true, reason: "Maintenance window" }),
      }),
    );
    expect(pauseRes.status).toBe(200);
    const pausedJson = await pauseRes.json();
    expect(pausedJson.generation_paused).toBe(true);
    expect(pausedJson.reason).toBe("Maintenance window");

    // Worker cycle respects durable pause state
    const workerSummary = await runWorkerCycle({ db, mock: true, dryRun: false, maxJobs: 2 });
    expect(workerSummary.paused).toBe(true);
    expect(workerSummary.jobsProcessed).toBe(0);
    expect(workerSummary.plannedBriefs).toBe(0);

    // Resume
    const resumeRes = await postAdminPause(
      new Request("http://127.0.0.1/api/admin/pause", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: ownerCookie,
        },
        body: JSON.stringify({ paused: false }),
      }),
    );
    expect(resumeRes.status).toBe(200);
    const resumedJson = await resumeRes.json();
    expect(resumedJson.generation_paused).toBe(false);

    const audits = await db.query<{ action: string }>(
      `SELECT action FROM audit_events WHERE action IN ('admin.pipeline.paused', 'admin.pipeline.resumed') ORDER BY id ASC`,
    );
    expect(audits.rows.map((r) => r.action)).toEqual([
      "admin.pipeline.paused",
      "admin.pipeline.resumed",
    ]);
  });

  it("POST /api/admin/briefs queues custom & planned briefs, obeys 25/day cap, and audits", async () => {
    await resetDbClient();
    const { db, ownerCookie } = await setupUsers();

    // Custom discovery brief
    const customRes = await postAdminBriefs(
      new Request("http://127.0.0.1/api/admin/briefs", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: ownerCookie,
        },
        body: JSON.stringify({
          mode: "custom",
          category: "discovery",
          domain: "energy_physics",
          learning_objectives: ["Explain high-field tokamak magnetic confinement scaling"],
        }),
      }),
    );
    expect(customRes.status).toBe(201);
    const customJson = await customRes.json();
    expect(customJson.status).toBe("queued");
    expect(customJson.briefs_started_today).toBe(1);

    // Plan next brief
    const planRes = await postAdminBriefs(
      new Request("http://127.0.0.1/api/admin/briefs", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: ownerCookie,
        },
        body: JSON.stringify({ mode: "plan_next", count: 1 }),
      }),
    );
    expect(planRes.status).toBe(201);
    const planJson = await planRes.json();
    expect(planJson.created.length).toBe(1);
    expect(planJson.briefs_started_today).toBe(2);

    // Exhaust daily 25/day cap
    const config = loadConfig();
    const day = getLocalDay(new Date(), config.timezone);
    await db.query(
      `UPDATE generation_days SET briefs_started = $1 WHERE day = $2`,
      [HARD_LIMITS.MAX_DAILY_NEW_BRIEFS, day],
    );

    const cappedRes = await postAdminBriefs(
      new Request("http://127.0.0.1/api/admin/briefs", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: ownerCookie,
        },
        body: JSON.stringify({
          mode: "custom",
          category: "discovery",
          domain: "biotech",
          learning_objectives: ["Explain CRISPR prime editing pegRNA architecture"],
        }),
      }),
    );
    expect(cappedRes.status).toBe(429);

    const audits = await db.query<{ action: string }>(
      `SELECT action FROM audit_events WHERE action IN ('admin.brief.created', 'admin.brief.rejected') ORDER BY id ASC`,
    );
    expect(audits.rows.map((r) => r.action)).toEqual([
      "admin.brief.created",
      "admin.brief.created",
      "admin.brief.rejected",
    ]);
  });

  it("GET /api/admin/jobs & POST /api/admin/jobs/:id/retry list, filter, requeue, bump fencing_token, and block active leases", async () => {
    await resetDbClient();
    const { db, ownerCookie } = await setupUsers();

    // Create a brief job via admin API
    const createRes = await postAdminBriefs(
      new Request("http://127.0.0.1/api/admin/briefs", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: ownerCookie,
        },
        body: JSON.stringify({
          mode: "custom",
          category: "discovery",
          domain: "materials",
          learning_objectives: ["Explain solid-state electrolyte dendrite suppression"],
        }),
      }),
    );
    const { job_id: jobId } = (await createRes.json()) as { job_id: string };

    // Mark job quarantined with an error
    await db.query(
      `UPDATE jobs SET status = 'quarantined', last_error = 'reviewer_unavailable' WHERE id = $1`,
      [jobId],
    );

    // List filtered by quarantined
    const listRes = await getAdminJobs(
      new Request("http://127.0.0.1/api/admin/jobs?status=quarantined", {
        headers: { cookie: ownerCookie },
      }),
    );
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json();
    expect(listJson.jobs.length).toBe(1);
    expect(listJson.jobs[0].id).toBe(jobId);
    expect(listJson.jobs[0].status).toBe("quarantined");

    // Retry quarantined job -> queued with incremented fencing_token
    const retryRes = await postAdminJobRetry(
      new Request(`http://127.0.0.1/api/admin/jobs/${jobId}/retry`, {
        method: "POST",
        headers: { cookie: ownerCookie },
      }),
      { params: Promise.resolve({ id: jobId }) },
    );
    expect(retryRes.status).toBe(200);
    const retryJson = await retryRes.json();
    expect(retryJson.status).toBe("queued");
    expect(retryJson.previous_status).toBe("quarantined");
    expect(retryJson.fencing_token).toBeGreaterThanOrEqual(1);

    // Active lease blocks retry with 409
    const futureLease = new Date(Date.now() + 60_000).toISOString();
    await db.query(
      `UPDATE jobs SET status = 'leased', lease_until = $1 WHERE id = $2`,
      [futureLease, jobId],
    );
    const activeLeaseRetry = await postAdminJobRetry(
      new Request(`http://127.0.0.1/api/admin/jobs/${jobId}/retry`, {
        method: "POST",
        headers: { cookie: ownerCookie },
      }),
      { params: Promise.resolve({ id: jobId }) },
    );
    expect(activeLeaseRetry.status).toBe(409);

    const audits = await db.query<{ action: string }>(
      `SELECT action FROM audit_events WHERE action = 'admin.job.retry'`,
    );
    expect(audits.rows.length).toBe(1);
  });

  it("POST /api/admin/articles/:id/withdraw supports revalidate and withdraw while preserving revisions & bookmarks", async () => {
    await resetDbClient();
    const { db, ownerCookie, reader } = await setupUsers();

    const articleRes = await db.query<{ id: string }>(
      `SELECT id FROM articles WHERE status = 'published' ORDER BY created_at ASC LIMIT 1`,
    );
    const articleId = articleRes.rows[0]!.id;

    // Reader bookmarks the article
    await db.query(
      `INSERT INTO bookmarks (user_id, article_id) VALUES ($1, $2)`,
      [reader.id, articleId],
    );

    // Revalidate first
    const revalRes = await postAdminWithdraw(
      new Request(`http://127.0.0.1/api/admin/articles/${articleId}/withdraw`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: ownerCookie,
        },
        body: JSON.stringify({ action: "revalidate" }),
      }),
      { params: Promise.resolve({ id: articleId }) },
    );
    expect(revalRes.status).toBe(200);
    const revalJson = await revalRes.json();
    expect(revalJson.action).toBe("revalidate");
    expect(typeof revalJson.gate_passed).toBe("boolean");

    // Withdraw
    const withdrawRes = await postAdminWithdraw(
      new Request(`http://127.0.0.1/api/admin/articles/${articleId}/withdraw`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: ownerCookie,
        },
        body: JSON.stringify({ action: "withdraw", reason: "Factual correction needed" }),
      }),
      { params: Promise.resolve({ id: articleId }) },
    );
    expect(withdrawRes.status).toBe(200);
    const withdrawJson = await withdrawRes.json();
    expect(withdrawJson.status).toBe("withdrawn");

    // Revisions & bookmarks preserved
    const [revCount, bmCount, auditCount] = await Promise.all([
      db.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM revisions WHERE article_id = $1`, [
        articleId,
      ]),
      db.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM bookmarks WHERE article_id = $1`,
        [articleId],
      ),
      db.query<{ action: string }>(
        `SELECT action FROM audit_events WHERE action IN ('admin.article.revalidated', 'article.withdrawn') ORDER BY id ASC`,
      ),
    ]);
    expect(Number(revCount.rows[0]!.cnt)).toBeGreaterThanOrEqual(1);
    expect(Number(bmCount.rows[0]!.cnt)).toBe(1);
    expect(auditCount.rows.map((r) => r.action)).toEqual([
      "admin.article.revalidated",
      "article.withdrawn",
    ]);
  });

  it("M5a hardening: plan_next cap-race audits admin.brief.rejected and throws 429 RATE_LIMITED instead of returning 201 with created_count 0", async () => {
    await resetDbClient();
    const { db, owner } = await setupUsers();
    const config = loadConfig();
    const now = new Date();
    const generationDay = getLocalDay(now, config.timezone);

    // Simulate a concurrent writer exhausting the daily 25/day cap after planEditorialBriefs
    // inspects remaining capacity but before claimNewBriefJob claims the first brief.
    let raceInjected = false;
    const racingDb: DbClient = {
      engine: db.engine,
      query: (sql, params) => db.query(sql, params),
      exec: (sql) => db.exec(sql),
      close: () => db.close(),
      transaction: async (fn) => {
        if (!raceInjected) {
          raceInjected = true;
          await db.query(
            `INSERT INTO generation_days (day, timezone, briefs_started, first_publications, revision_jobs_started)
             VALUES ($1, $2, $3, 0, 0)
             ON CONFLICT (day) DO UPDATE
               SET briefs_started = EXCLUDED.briefs_started`,
            [generationDay, config.timezone, HARD_LIMITS.MAX_DAILY_NEW_BRIEFS],
          );
        }
        return db.transaction(fn);
      },
    };

    let caught: unknown = null;
    try {
      await createManualBrief(
        racingDb,
        config,
        { mode: "plan_next", count: 1 },
        { actorUserId: owner.id, requestId: "req-cap-race", now },
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).status).toBe(429);
    expect((caught as ApiError).code).toBe("RATE_LIMITED");

    const audits = await db.query<{ action: string; details: Record<string, unknown> }>(
      `SELECT action, details FROM audit_events WHERE action IN ('admin.brief.created', 'admin.brief.rejected') ORDER BY id ASC`,
    );
    expect(audits.rows.map((r) => r.action)).toEqual(["admin.brief.rejected"]);
    expect(audits.rows[0]?.details.mode).toBe("plan_next");
    expect(audits.rows[0]?.details.reason).toBe("daily_brief_cap_reached");
  });

  it("M5a hardening: setPipelinePauseState rolls back pipeline_controls when audit_events write fails", async () => {
    await resetDbClient();
    const { db, owner } = await setupUsers();

    const failingAuditDb: DbClient = {
      engine: db.engine,
      query: (sql, params) => db.query(sql, params),
      exec: (sql) => db.exec(sql),
      close: () => db.close(),
      transaction: (fn) =>
        db.transaction((tx) =>
          fn({
            exec: (sql) => tx.exec(sql),
            query: async (sql, params) => {
              if (sql.includes("INSERT INTO audit_events")) {
                throw new Error("simulated audit write failure");
              }
              return tx.query(sql, params);
            },
          }),
        ),
    };

    await expect(
      setPipelinePauseState(
        failingAuditDb,
        { paused: true, reason: "Must roll back atomically" },
        { actorUserId: owner.id, requestId: "req-pause-rollback" },
      ),
    ).rejects.toThrow("simulated audit write failure");

    const pauseState = await getPipelinePauseState(db);
    expect(pauseState.generation_paused).toBe(false);
    expect(pauseState.reason).toBeNull();

    const audits = await db.query<{ action: string }>(
      `SELECT action FROM audit_events WHERE action IN ('admin.pipeline.paused', 'admin.pipeline.resumed')`,
    );
    expect(audits.rows.length).toBe(0);
  });

  it("M5a hardening: worker drainJobs re-checks pause state mid-cycle and stops claiming additional jobs", async () => {
    await resetDbClient();
    const { db, owner, ownerCookie } = await setupUsers();

    // Queue 2 runnable briefs
    for (const [domain, objective] of [
      ["energy_physics", "Explain tokamak plasma confinement scaling laws"],
      ["materials", "Explain solid-state electrolyte dendrite suppression"],
    ] as const) {
      const res = await postAdminBriefs(
        new Request("http://127.0.0.1/api/admin/briefs", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: ownerCookie,
          },
          body: JSON.stringify({
            mode: "custom",
            category: "discovery",
            domain,
            learning_objectives: [objective],
          }),
        }),
      );
      expect(res.status).toBe(201);
    }

    // Intercept pipeline_controls reads:
    // #1 = cycle start (unpaused)
    // #2 = drainJobs iteration 0 (unpaused -> claims & processes job 1)
    // #3 = drainJobs iteration 1 -> toggle durable pause before reading, stopping job 2 from being claimed
    let pauseReads = 0;
    const midCyclePauseDb: DbClient = {
      engine: db.engine,
      exec: (sql) => db.exec(sql),
      transaction: (fn) => db.transaction(fn),
      close: () => db.close(),
      query: async (sql, params) => {
        if (sql.includes("FROM pipeline_controls")) {
          pauseReads += 1;
          if (pauseReads === 3) {
            await setPipelinePauseState(
              db,
              { paused: true, reason: "Mid-cycle operator pause" },
              { actorUserId: owner.id, requestId: "req-mid-cycle-pause" },
            );
          }
        }
        return db.query(sql, params);
      },
    };

    const summary = await runWorkerCycle({
      db: midCyclePauseDb,
      mock: true,
      dryRun: false,
      forceSchedule: false,
      maxJobs: 2,
    });

    expect(summary.paused).toBe(true);
    expect(summary.jobsProcessed).toBe(1);
    expect(pauseReads).toBe(3);

    const jobStatuses = await db.query<{ status: string }>(
      `SELECT status FROM jobs ORDER BY created_at ASC`,
    );
    expect(jobStatuses.rows.length).toBeGreaterThanOrEqual(2);
    expect(jobStatuses.rows.filter((r) => r.status !== "queued").length).toBe(1);
    expect(jobStatuses.rows.filter((r) => r.status === "queued").length).toBe(
      jobStatuses.rows.length - 1,
    );
  });
});
