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
});
