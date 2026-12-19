import { afterEach, describe, expect, it } from "vitest";

import { GET as getFeed } from "@/app/api/feed/route";
import { createSessionForUser, createUserAccount } from "@/lib/auth";
import { loadConfig } from "@/lib/config";
import { getDbClient, resetDbClient } from "@/lib/db";
import { ensureDbReady } from "@/lib/db/bootstrap";
import { claimNewBriefJob } from "@/lib/pipeline/caps";
import {
  createDefaultProviderFleetConfig,
  createMockProviderSuite,
  getProviderState,
  recordProviderFailure,
  runProviderCapabilityProbe,
} from "@/lib/providers";
import { parseWorkerCliArgs, runWorkerCycle } from "@/worker";
import {
  claimNextRunnableJob,
  computeBoundedBackoffMs,
  heartbeatJobLease,
  scheduleJobRetryOrFail,
  StaleFencingTokenError,
  writeJobWithFencing,
} from "@/worker/lease";
import {
  getLocalScheduleClock,
  isScheduleWindowDue,
  runSchedulerCatchUp,
} from "@/worker/scheduler";

const TIMEZONE = "America/Los_Angeles";

describe("M4 Worker Lease Recovery, Fencing Tokens, Scheduler Catch-Up & NeurOs CLI (G08, F09)", () => {
  afterEach(async () => {
    await resetDbClient();
  });

  it("G08: recovers expired leases with monotonic fencing tokens and rejects stale worker writes", async () => {
    await resetDbClient();
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });

    const mockSuite = createMockProviderSuite();
    const brief = (await mockSuite.planner.planBriefs({
      available_brief_slots: 1,
      unseen_reserve_count: 0,
      unseen_reserve_target: 10,
      candidate_concepts: [
        {
          id: "cs.systems.virtual_memory",
          domain: "systems",
          title: "Virtual Memory",
          classification: "fundamental",
        },
      ],
    }))[0]!;

    const t0 = new Date("2026-12-20T18:00:00.000Z");
    const created = await claimNewBriefJob(db, {
      briefKey: "m4-lease-recovery-test",
      brief,
      generationDay: "2026-12-20",
      timezone: TIMEZONE,
    });
    expect(created.granted).toBe(true);
    await db.query(`UPDATE jobs SET available_at = $1 WHERE id = $2`, [
      t0.toISOString(),
      created.jobId,
    ]);

    // Worker A claims job with 60s lease
    const claimA = await claimNextRunnableJob(db, { now: t0, leaseMs: 60_000 });
    expect(claimA.claimed).toBe(true);
    expect(claimA.recoveredExpiredLease).toBe(false);
    expect(claimA.fencingToken).toBe(1);

    // Worker A heartbeats successfully while lease is active
    const hbA = await heartbeatJobLease(db, {
      jobId: claimA.job!.id,
      fencingToken: claimA.fencingToken!,
      now: new Date(t0.getTime() + 30_000),
      leaseMs: 60_000,
    });
    expect(hbA.renewed).toBe(true);

    // Before expiry, Worker B cannot claim the active lease
    const claimBeforeExpiry = await claimNextRunnableJob(db, {
      now: new Date(t0.getTime() + 50_000),
      leaseMs: 60_000,
    });
    expect(claimBeforeExpiry.claimed).toBe(false);

    // After lease expires (+95s), Worker B recovers the job and gets fencing_token = 2
    const tExpired = new Date(t0.getTime() + 95_000);
    const claimB = await claimNextRunnableJob(db, { now: tExpired, leaseMs: 60_000 });
    expect(claimB.claimed).toBe(true);
    expect(claimB.recoveredExpiredLease).toBe(true);
    expect(claimB.job?.id).toBe(claimA.job!.id);
    expect(claimB.fencingToken).toBe(2);

    // Stale Worker A heartbeat fails
    const staleHb = await heartbeatJobLease(db, {
      jobId: claimA.job!.id,
      fencingToken: claimA.fencingToken!,
      now: tExpired,
    });
    expect(staleHb.renewed).toBe(false);

    // Stale Worker A write is rejected with StaleFencingTokenError
    await expect(
      writeJobWithFencing(db, {
        jobId: claimA.job!.id,
        fencingToken: claimA.fencingToken!,
        status: "published",
        clearLease: true,
        now: tExpired,
      }),
    ).rejects.toBeInstanceOf(StaleFencingTokenError);

    // Worker B with current fencing token succeeds
    const updatedByB = await writeJobWithFencing(db, {
      jobId: claimB.job!.id,
      fencingToken: claimB.fencingToken!,
      status: "published",
      clearLease: true,
      now: tExpired,
    });
    expect(updatedByB.status).toBe("published");
    expect(Number(updatedByB.fencing_token)).toBe(2);
  });

  it("G08: enforces bounded backoff jitter (1/5/30 min) and retry caps", async () => {
    await resetDbClient();
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });

    // Check deterministic bounds for 1 / 5 / 30 min ±20% jitter
    expect(computeBoundedBackoffMs(0, () => 0)).toBe(48_000);
    expect(computeBoundedBackoffMs(0, () => 0.5)).toBe(60_000);
    expect(computeBoundedBackoffMs(0, () => 1)).toBe(72_000);

    expect(computeBoundedBackoffMs(1, () => 0.5)).toBe(300_000);
    expect(computeBoundedBackoffMs(2, () => 0.5)).toBe(1_800_000);
    expect(computeBoundedBackoffMs(10, () => 1)).toBe(2_160_000);

    const mockSuite = createMockProviderSuite();
    const brief = (await mockSuite.planner.planBriefs({
      available_brief_slots: 1,
      unseen_reserve_count: 0,
      unseen_reserve_target: 10,
      candidate_concepts: [
        {
          id: "cs.algorithms.sorting",
          domain: "algorithms",
          title: "Sorting",
          classification: "fundamental",
        },
      ],
    }))[0]!;

    const t0 = new Date("2026-12-20T18:00:00.000Z");
    const created = await claimNewBriefJob(db, {
      briefKey: "m4-retry-cap-test",
      brief,
      generationDay: "2026-12-20",
      timezone: TIMEZONE,
    });
    await db.query(`UPDATE jobs SET available_at = $1 WHERE id = $2`, [
      t0.toISOString(),
      created.jobId,
    ]);

    // Attempt 1 -> retry_wait (1 min)
    const c1 = await claimNextRunnableJob(db, { now: t0 });
    const r1 = await scheduleJobRetryOrFail(db, {
      jobId: c1.job!.id,
      fencingToken: c1.fencingToken!,
      currentAttempts: c1.job!.attempts,
      maxAttempts: 3,
      errorMessage: "transient error 1",
      now: t0,
      randomFn: () => 0.5,
    });
    expect(r1.status).toBe("retry_wait");
    expect(r1.backoffMs).toBe(60_000);
    expect(r1.attempts).toBe(1);

    // Attempt 2 -> retry_wait (5 min)
    const t1 = new Date(t0.getTime() + 61_000);
    const c2 = await claimNextRunnableJob(db, { now: t1 });
    const r2 = await scheduleJobRetryOrFail(db, {
      jobId: c2.job!.id,
      fencingToken: c2.fencingToken!,
      currentAttempts: c2.job!.attempts,
      maxAttempts: 3,
      errorMessage: "transient error 2",
      now: t1,
      randomFn: () => 0.5,
    });
    expect(r2.status).toBe("retry_wait");
    expect(r2.backoffMs).toBe(300_000);
    expect(r2.attempts).toBe(2);

    // Attempt 3 -> hits retry cap -> terminal rejected
    const t2 = new Date(t1.getTime() + 301_000);
    const c3 = await claimNextRunnableJob(db, { now: t2 });
    const r3 = await scheduleJobRetryOrFail(db, {
      jobId: c3.job!.id,
      fencingToken: c3.fencingToken!,
      currentAttempts: c3.job!.attempts,
      maxAttempts: 3,
      errorMessage: "transient error 3",
      now: t2,
      randomFn: () => 0.5,
    });
    expect(r3.status).toBe("rejected");
    expect(r3.backoffMs).toBeNull();
    expect(r3.attempts).toBe(3);
  });

  it("G08: idempotent scheduler catch-up runs current windows once without backdating or exceeding daily caps", async () => {
    await resetDbClient();
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });
    const config = loadConfig();

    // 00:10 America/Los_Angeles (08:10 UTC in PST) -> planner & worker not_due_yet
    const earlyMorning = new Date("2026-12-20T08:10:00.000Z");
    const earlyClock = getLocalScheduleClock(earlyMorning, TIMEZONE);
    expect(earlyClock.hour).toBe(0);
    expect(earlyClock.minute).toBe(10);
    expect(isScheduleWindowDue("planner", earlyClock)).toBe(false);
    expect(isScheduleWindowDue("worker", earlyClock)).toBe(false);

    const earlyReport = await runSchedulerCatchUp(db, config, {
      now: earlyMorning,
      maxBatchSize: 2,
      onWorkerWindowDue: async () => ({ jobs_processed: 0 }),
    });
    expect(earlyReport.windows.find((w) => w.jobName === "planner")?.reason).toBe("not_due_yet");
    expect(earlyReport.windows.find((w) => w.jobName === "worker")?.reason).toBe("not_due_yet");
    expect(earlyReport.windows.find((w) => w.jobName === "health_sweep")?.reason).toBe("completed");
    expect(earlyReport.windows.find((w) => w.jobName === "stale_source_check")?.reason).toBe(
      "completed",
    );

    // Set up an expired provider cooldown to verify health_sweep releases it
    const fleet = createDefaultProviderFleetConfig();
    fleet.codex_cli.enabled = true;
    await runProviderCapabilityProbe(db, "codex_cli", fleet.codex_cli, {
      transport: {
        isSimulated: true,
        async probe() {
          return { available: true, authenticated: true, policyAllowed: true };
        },
      },
      now: earlyMorning,
    });
    await recordProviderFailure(
      db,
      "codex_cli",
      { kind: "rate_limit", message: "429", retryAfterSeconds: 60 },
      { now: earlyMorning },
    );

    // Host returns at 14:00 local (22:00 UTC) -> catches up planner, worker, and new hour health_sweep once
    const afternoon = new Date("2026-12-20T22:00:00.000Z");
    let workerInvocations = 0;
    const catchUp1 = await runSchedulerCatchUp(db, config, {
      now: afternoon,
      maxBatchSize: 2,
      onWorkerWindowDue: async () => {
        workerInvocations += 1;
        return { jobs_processed: 1 };
      },
    });
    expect(catchUp1.generationDay).toBe("2026-12-20");
    expect(catchUp1.windows.find((w) => w.jobName === "planner")?.reason).toBe("completed");
    expect(catchUp1.windows.find((w) => w.jobName === "worker")?.reason).toBe("completed");
    expect(catchUp1.windows.find((w) => w.jobName === "health_sweep")?.reason).toBe("completed");
    expect(catchUp1.windows.find((w) => w.jobName === "stale_source_check")?.reason).toBe(
      "already_ran",
    );
    expect(workerInvocations).toBe(1);

    // Expired cooldown was released by health_sweep
    const codexAfterSweep = await getProviderState(db, "codex_cli");
    expect(codexAfterSweep?.status).toBe("ready");

    // Re-running in the same window is strictly idempotent (no duplicate jobs or backdating)
    const catchUp2 = await runSchedulerCatchUp(db, config, {
      now: new Date("2026-12-20T22:05:00.000Z"),
      maxBatchSize: 2,
      onWorkerWindowDue: async () => {
        workerInvocations += 1;
        return { jobs_processed: 1 };
      },
    });
    expect(catchUp2.windows.every((w) => w.reason === "already_ran")).toBe(true);
    expect(workerInvocations).toBe(1);

    // Only today's generation_day exists (no backdated missed days)
    const daysRes = await db.query<{ day: string; briefs_started: number }>(
      `SELECT day::text AS day, briefs_started FROM generation_days`,
    );
    expect(daysRes.rows.length).toBe(1);
    expect(daysRes.rows[0]?.day).toBe("2026-12-20");
    expect(daysRes.rows[0]!.briefs_started).toBeLessThanOrEqual(25);
  });

  it("F09 & NeurOs standalone CLI: mock/dry-run cycles succeed deterministically and fail-closed worker never blocks web feed", async () => {
    await resetDbClient();
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });

    expect(parseWorkerCliArgs(["--mock", "--dry-run", "--max-jobs=2"])).toEqual({
      mock: true,
      dryRun: true,
      forceSchedule: false,
      maxJobs: 2,
    });

    // Dry-run succeeds cleanly
    const dryRun = await runWorkerCycle({
      db,
      dryRun: true,
      maxJobs: 2,
      now: new Date("2026-12-20T22:00:00.000Z"),
    });
    expect(dryRun.status).toBe("ok");
    expect(dryRun.mode).toBe("dry_run");
    expect(dryRun.paidInferenceBudgetUsd).toBe(0);
    expect(dryRun.paidFallback).toBe(false);
    expect(dryRun.jobsProcessed).toBe(0);

    // Real fail-closed mode with no verified providers defers jobs safely without crashing
    const failClosed = await runWorkerCycle({
      db,
      mock: false,
      forceSchedule: true,
      maxJobs: 2,
      now: new Date("2026-12-20T22:00:00.000Z"),
    });
    expect(failClosed.mode).toBe("real_fail_closed");
    expect(failClosed.paidInferenceBudgetUsd).toBe(0);
    expect(failClosed.paidFallback).toBe(false);
    expect(failClosed.jobsPublished).toBe(0);

    // F09: Web feed still works normally even when all AI providers are disabled/fail-closed
    const reader = await createUserAccount(db, {
      email: "reader-f09@example.com",
      password: "ReaderPassword123!",
      role: "reader",
    });
    const session = await createSessionForUser(db, reader.id);
    const feedRes = await getFeed(
      new Request("http://127.0.0.1/api/feed", {
        headers: { cookie: `xcura_session=${session.token}` },
      }),
    );
    expect(feedRes.status).toBe(200);
    const feedBody = await feedRes.json();
    expect(Array.isArray(feedBody.items)).toBe(true);
    expect(feedBody.items.length).toBeGreaterThan(0);

    // Standalone mock worker cycle succeeds deterministically on next day
    const mockRun = await runWorkerCycle({
      db,
      mock: true,
      maxJobs: 2,
      now: new Date("2026-12-21T22:00:00.000Z"),
    });
    expect(mockRun.status).toBe("ok");
    expect(mockRun.mode).toBe("mock");
    expect(mockRun.jobsPublished).toBeGreaterThan(0);
    expect(mockRun.paidInferenceBudgetUsd).toBe(0);
    expect(mockRun.paidFallback).toBe(false);
  });

  it("M4 hardening: drains remaining same-day queued/retry_wait/expired-lease jobs while keeping planner/sweeps idempotent", async () => {
    await resetDbClient();
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });

    const t1 = new Date("2026-12-22T18:00:00.000Z"); // 10:00 PST
    const mockSuite = createMockProviderSuite();
    const candidateRows = await db.query<{
      id: string;
      domain: string;
      title: string;
      classification: "fundamental" | "applied";
    }>(
      `SELECT id, domain, title, classification
       FROM concepts
       WHERE id NOT IN (SELECT concept_id FROM articles WHERE concept_id IS NOT NULL)
       ORDER BY id ASC
       LIMIT 2`,
    );
    expect(candidateRows.rows.length).toBe(2);

    const extraBriefs = await mockSuite.planner.planBriefs({
      available_brief_slots: 2,
      unseen_reserve_count: 0,
      unseen_reserve_target: 10,
      candidate_concepts: candidateRows.rows,
    });

    // Enqueue 2 jobs: one queued now, one in retry_wait due in 2 minutes
    const job1 = await claimNewBriefJob(db, {
      briefKey: "m4-same-day-drain-1",
      brief: extraBriefs[0]!,
      generationDay: "2026-12-22",
      timezone: TIMEZONE,
    });
    const job2 = await claimNewBriefJob(db, {
      briefKey: "m4-same-day-drain-2",
      brief: extraBriefs[1]!,
      generationDay: "2026-12-22",
      timezone: TIMEZONE,
    });
    expect(job1.granted).toBe(true);
    expect(job2.granted).toBe(true);

    await db.query(`UPDATE jobs SET available_at = $1 WHERE id = $2`, [
      t1.toISOString(),
      job1.jobId,
    ]);
    await db.query(
      `UPDATE jobs SET status = 'retry_wait', available_at = $1 WHERE id = $2`,
      [new Date(t1.getTime() + 120_000).toISOString(), job2.jobId],
    );

    // First same-day run with maxJobs=1 drains job1 and completes planner/health_sweep/stale_source_check
    const run1 = await runWorkerCycle({
      db,
      mock: true,
      maxJobs: 1,
      now: t1,
    });
    expect(run1.status).toBe("ok");
    expect(run1.jobsProcessed).toBe(1);
    expect(run1.jobsPublished).toBe(1);
    expect(run1.scheduler?.windows.find((w) => w.jobName === "planner")?.reason).toBe("completed");
    const job1Row = await db.query<{ status: string; fencing_token: number }>(
      `SELECT status, fencing_token FROM jobs WHERE id = $1`,
      [job1.jobId],
    );
    expect(job1Row.rows[0]?.status).toBe("published");
    expect(Number(job1Row.rows[0]?.fencing_token)).toBe(1);

    // Simulate an expired lease on another queued job created by the planner
    const remainingQueued = await db.query<{ id: string }>(
      `SELECT id FROM jobs WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1`,
    );
    const expiredJobId = remainingQueued.rows[0]?.id;
    if (expiredJobId) {
      await db.query(
        `UPDATE jobs SET status = 'leased', lease_until = $1, fencing_token = 1 WHERE id = $2`,
        [new Date(t1.getTime() + 60_000).toISOString(), expiredJobId],
      );
    }

    // Second same-day run 5 minutes later: planner/sweeps stay already_ran, but retry_wait + expired lease drain!
    const t2 = new Date(t1.getTime() + 5 * 60_000);
    const run2 = await runWorkerCycle({
      db,
      mock: true,
      maxJobs: 3,
      now: t2,
    });
    expect(run2.status).toBe("ok");
    expect(run2.scheduler?.windows.find((w) => w.jobName === "planner")?.reason).toBe(
      "already_ran",
    );
    expect(run2.scheduler?.windows.find((w) => w.jobName === "health_sweep")?.reason).toBe(
      "already_ran",
    );
    expect(run2.scheduler?.windows.find((w) => w.jobName === "stale_source_check")?.reason).toBe(
      "already_ran",
    );
    expect(run2.jobsProcessed).toBeGreaterThanOrEqual(expiredJobId ? 2 : 1);
    if (expiredJobId) {
      expect(run2.recoveredExpiredLeases).toBe(1);
      const expiredRow = await db.query<{ status: string; fencing_token: number }>(
        `SELECT status, fencing_token FROM jobs WHERE id = $1`,
        [expiredJobId],
      );
      expect(["published", "quarantined", "rejected"]).toContain(expiredRow.rows[0]?.status);
      expect(Number(expiredRow.rows[0]?.fencing_token)).toBe(2);
    }

    const job2Row = await db.query<{ status: string; fencing_token: number }>(
      `SELECT status, fencing_token FROM jobs WHERE id = $1`,
      [job2.jobId],
    );
    expect(["published", "quarantined", "rejected"]).toContain(job2Row.rows[0]?.status);
    expect(Number(job2Row.rows[0]?.fencing_token)).toBe(1);
  });

  it("M4 hardening: reclaims failed and stale running schedule windows, and schedules retry on drainJobs catch", async () => {
    await resetDbClient();
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });
    const config = loadConfig();

    const now = new Date("2026-12-22T22:00:00.000Z");

    // 1. Failed window is reclaimed on next catch-up
    let workerAttempts = 0;
    const failedReport = await runSchedulerCatchUp(db, config, {
      now,
      maxBatchSize: 1,
      onWorkerWindowDue: async () => {
        workerAttempts += 1;
        throw new Error("Transient worker crash");
      },
    });
    expect(failedReport.windows.find((w) => w.jobName === "worker")?.reason).toBe("failed");
    expect(workerAttempts).toBe(1);

    const recoveredFailed = await runSchedulerCatchUp(db, config, {
      now: new Date(now.getTime() + 60_000),
      maxBatchSize: 1,
      onWorkerWindowDue: async () => {
        workerAttempts += 1;
        return { recovered: true };
      },
    });
    expect(recoveredFailed.windows.find((w) => w.jobName === "worker")?.reason).toBe("completed");
    expect(workerAttempts).toBe(2);

    // 2. Fresh running window is NOT reclaimed; stale running window IS reclaimed
    await db.query(
      `UPDATE scheduler_runs
       SET status = 'running', started_at = $1, completed_at = NULL
       WHERE job_name = 'worker' AND window_key = '2026-12-22'`,
      [new Date(now.getTime() + 60_000).toISOString()],
    );
    const freshRunning = await runSchedulerCatchUp(db, config, {
      now: new Date(now.getTime() + 120_000),
      staleWindowMs: 10 * 60_000,
      onWorkerWindowDue: async () => {
        workerAttempts += 1;
        return { shouldNotRun: true };
      },
    });
    expect(freshRunning.windows.find((w) => w.jobName === "worker")?.reason).toBe("already_ran");
    expect(workerAttempts).toBe(2);

    const staleReclaimed = await runSchedulerCatchUp(db, config, {
      now: new Date(now.getTime() + 20 * 60_000),
      staleWindowMs: 10 * 60_000,
      onWorkerWindowDue: async () => {
        workerAttempts += 1;
        return { reclaimedStale: true };
      },
    });
    expect(staleReclaimed.windows.find((w) => w.jobName === "worker")?.reason).toBe("completed");
    expect(workerAttempts).toBe(3);

    // 3. Unexpected error inside drainJobs catch block calls scheduleJobRetryOrFail instead of leaving leased
    await db.query(`DELETE FROM jobs`);
    const mockSuite = createMockProviderSuite();
    const conceptRow = await db.query<{
      id: string;
      domain: string;
      title: string;
      classification: "fundamental" | "applied";
    }>(
      `SELECT id, domain, title, classification
       FROM concepts
       WHERE id NOT IN (SELECT concept_id FROM articles WHERE concept_id IS NOT NULL)
       ORDER BY id ASC
       LIMIT 1`,
    );
    const brief = (await mockSuite.planner.planBriefs({
      available_brief_slots: 1,
      unseen_reserve_count: 0,
      unseen_reserve_target: 10,
      candidate_concepts: conceptRow.rows,
    }))[0]!;
    const created = await claimNewBriefJob(db, {
      briefKey: "m4-drain-catch-retry-test",
      brief,
      generationDay: "2026-12-22",
      timezone: TIMEZONE,
    });
    await db.query(`UPDATE jobs SET available_at = $1 WHERE id = $2`, [
      now.toISOString(),
      created.jobId,
    ]);

    const throwingFleet = new Proxy(createDefaultProviderFleetConfig(), {
      get() {
        throw new Error("Simulated unexpected provider fleet error");
      },
    });

    const failedCycle = await runWorkerCycle({
      db,
      mock: false,
      maxJobs: 1,
      now,
      fleetConfig: throwingFleet,
    });
    expect(failedCycle.status).toBe("degraded");
    expect(failedCycle.errors.length).toBeGreaterThan(0);

    const jobAfterCatch = await db.query<{
      status: string;
      attempts: number;
      lease_until: string | null;
      last_error: string | null;
    }>(`SELECT status, attempts, lease_until, last_error FROM jobs WHERE id = $1`, [created.jobId]);
    expect(jobAfterCatch.rows[0]?.status).toBe("retry_wait");
    expect(jobAfterCatch.rows[0]?.attempts).toBe(1);
    expect(jobAfterCatch.rows[0]?.lease_until).toBeNull();
    expect(jobAfterCatch.rows[0]?.last_error).toContain("Simulated unexpected provider fleet error");
  });

  it("M3/M4 integration: real-provider worker path passes pre-acquired fencingToken to runPipelineJob without double-incrementing", async () => {
    await resetDbClient();
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });

    const now = new Date("2026-12-23T18:00:00.000Z"); // 10:00 PST
    const fleet = createDefaultProviderFleetConfig();
    fleet.codex_cli = {
      ...fleet.codex_cli,
      enabled: true,
    };

    const mockSuite = createMockProviderSuite();

    await runProviderCapabilityProbe(db, "codex_cli", fleet.codex_cli, {
      transport: {
        isSimulated: true,
        async probe() {
          return { available: true, authenticated: true, policyAllowed: true };
        },
      },
      now,
    });

    const conceptRow = await db.query<{
      id: string;
      domain: string;
      title: string;
      classification: "fundamental" | "applied";
    }>(
      `SELECT id, domain, title, classification
       FROM concepts
       WHERE id NOT IN (SELECT concept_id FROM articles WHERE concept_id IS NOT NULL)
       ORDER BY id ASC
       LIMIT 1`,
    );
    const brief = (await mockSuite.planner.planBriefs({
      available_brief_slots: 1,
      unseen_reserve_count: 0,
      unseen_reserve_target: 10,
      candidate_concepts: conceptRow.rows,
    }))[0]!;
    const created = await claimNewBriefJob(db, {
      briefKey: "m3-m4-real-provider-fencing-test",
      brief,
      generationDay: "2026-12-23",
      timezone: TIMEZONE,
    });
    expect(created.granted).toBe(true);
    await db.query(`UPDATE jobs SET available_at = $1 WHERE id = $2`, [
      now.toISOString(),
      created.jobId,
    ]);

    const cycle = await runWorkerCycle({
      db,
      mock: false,
      maxJobs: 1,
      now,
      fleetConfig: fleet,
      providerTransport: {
        isSimulated: true,
        async draftArticle(_provider, targetBrief) {
          return mockSuite.author.draftArticle(targetBrief);
        },
        async reviewArticle(_provider, article, evidence) {
          return mockSuite.reviewer.reviewArticle(article, evidence);
        },
      },
    });

    expect(cycle.status).toBe("ok");
    expect(cycle.errors).toEqual([]);
    expect(cycle.jobsProcessed).toBe(1);

    // Only codex_cli is ready (no independent reviewer), so G05 quarantines the job cleanly,
    // and fencing_token is strictly 1 (claimed once by worker, honored by runPipelineJob).
    const jobRow = await db.query<{ status: string; fencing_token: number; last_error: string | null }>(
      `SELECT status, fencing_token, last_error FROM jobs WHERE id = $1`,
      [created.jobId],
    );
    expect(jobRow.rows[0]?.status).toBe("quarantined");
    expect(Number(jobRow.rows[0]?.fencing_token)).toBe(1);
    expect(jobRow.rows[0]?.last_error ?? "").not.toContain("already has an active lease");
  });
});
