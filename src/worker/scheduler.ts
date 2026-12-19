import { HARD_LIMITS, type XcuraConfig } from "@/lib/config/schema";
import type { DbClient } from "@/lib/db/types";
import { getLocalDay } from "@/lib/feed/calendar";
import { claimNewBriefJob } from "@/lib/pipeline/caps";
import { planEditorialBriefs } from "@/lib/pipeline/planner";
import { releaseExpiredCooldowns } from "@/lib/providers/state";
import { redactSensitiveData, redactString } from "@/lib/security/redact";

export type SchedulerJobName =
  | "planner"
  | "worker"
  | "health_sweep"
  | "stale_source_check";

export interface LocalScheduleClock {
  day: string; // YYYY-MM-DD in owner timezone
  hour: number; // 0..23
  minute: number; // 0..59
  hourKey: string; // YYYY-MM-DDTHH
  isoWeekKey: string; // YYYY-Www
}

export interface ScheduleWindowOutcome {
  jobName: SchedulerJobName;
  windowKey: string;
  executed: boolean;
  reason: "completed" | "already_ran" | "not_due_yet" | "failed";
  summary: Record<string, unknown>;
}

export interface SchedulerCatchUpReport {
  generationDay: string;
  timezone: string;
  now: string;
  windows: ScheduleWindowOutcome[];
}

function getIsoWeekKey(year: number, month: number, day: number): string {
  const date = new Date(Date.UTC(year, month - 1, day));
  const dayNum = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((date.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

export function getLocalScheduleClock(now: Date, timezone: string): LocalScheduleClock {
  const day = getLocalDay(now, timezone);
  const [yStr, mStr, dStr] = day.split("-");
  const year = Number(yStr);
  const month = Number(mStr);
  const dayOfMonth = Number(dStr);

  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
  });
  const parts = formatter.formatToParts(now);
  const rawHour = Number(parts.find((p) => p.type === "hour")?.value ?? "0");
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? "0");

  const hourKey = `${day}T${String(hour).padStart(2, "0")}`;
  const isoWeekKey = getIsoWeekKey(year, month, dayOfMonth);

  return { day, hour, minute, hourKey, isoWeekKey };
}

export function getWindowKeyForJob(jobName: SchedulerJobName, clock: LocalScheduleClock): string {
  switch (jobName) {
    case "planner":
    case "worker":
      return clock.day;
    case "health_sweep":
      return clock.hourKey;
    case "stale_source_check":
      return clock.isoWeekKey;
  }
}

/**
 * Checks whether a schedule window is due at `clock`:
 * - planner: daily 00:15 local
 * - worker: daily 00:30 local
 * - health_sweep: hourly
 * - stale_source_check: weekly (runs once per ISO week)
 */
export function isScheduleWindowDue(jobName: SchedulerJobName, clock: LocalScheduleClock): boolean {
  switch (jobName) {
    case "planner":
      return clock.hour > 0 || clock.minute >= 15;
    case "worker":
      return clock.hour > 0 || clock.minute >= 30;
    case "health_sweep":
      return true;
    case "stale_source_check":
      return true;
  }
}

export const DEFAULT_STALE_SCHEDULE_WINDOW_MS = 15 * 60_000;

async function claimScheduleWindow(
  db: DbClient,
  jobName: SchedulerJobName,
  windowKey: string,
  now: Date,
  staleWindowMs: number = DEFAULT_STALE_SCHEDULE_WINDOW_MS,
): Promise<boolean> {
  const staleBeforeIso = new Date(now.getTime() - staleWindowMs).toISOString();
  const res = await db.query<{ job_name: string }>(
    `INSERT INTO scheduler_runs (job_name, window_key, status, started_at, completed_at, summary)
     VALUES ($1, $2, 'running', $3, NULL, '{}'::jsonb)
     ON CONFLICT (job_name, window_key) DO UPDATE
       SET status = 'running',
           started_at = EXCLUDED.started_at,
           completed_at = NULL,
           summary = '{}'::jsonb
       WHERE scheduler_runs.status = 'failed'
          OR (scheduler_runs.status = 'running' AND scheduler_runs.started_at <= $4)
     RETURNING job_name`,
    [jobName, windowKey, now.toISOString(), staleBeforeIso],
  );
  return res.rows.length > 0;
}

async function finalizeScheduleWindow(
  db: DbClient,
  jobName: SchedulerJobName,
  windowKey: string,
  status: "completed" | "failed",
  summary: Record<string, unknown>,
  now: Date,
): Promise<void> {
  await db.query(
    `UPDATE scheduler_runs
     SET status = $1,
         completed_at = $2,
         summary = $3::jsonb
     WHERE job_name = $4 AND window_key = $5`,
    [status, now.toISOString(), JSON.stringify(redactSensitiveData(summary)), jobName, windowKey],
  );
}

/**
 * Planner catch-up (00:15 local): plans today's briefs and enqueues jobs strictly
 * under today's `<=25` cap without backdating missed days.
 */
export async function runPlannerScheduleTask(
  db: DbClient,
  config: XcuraConfig,
  options: { now?: Date; maxBatchSize?: number; userId?: string } = {},
): Promise<Record<string, unknown>> {
  const now = options.now ?? new Date();
  const plan = await planEditorialBriefs(db, config, {
    now,
    userId: options.userId,
    maxBatchSize: options.maxBatchSize,
  });

  const dailyCap = Math.min(config.daily_new_briefs_max, HARD_LIMITS.MAX_DAILY_NEW_BRIEFS);
  let enqueued = 0;
  let skippedDuplicate = 0;
  let capBlocked = 0;

  for (const item of plan.planned) {
    const claimed = await claimNewBriefJob(db, {
      briefKey: item.briefKey,
      brief: item.brief,
      generationDay: plan.generationDay,
      timezone: config.timezone,
      dailyCap,
    });
    if (claimed.granted) {
      if (claimed.jobId) {
        await db.query(
          `UPDATE jobs SET available_at = $1 WHERE id = $2 AND status = 'queued'`,
          [now.toISOString(), claimed.jobId],
        );
      }
      enqueued += 1;
    } else if (claimed.reason === "duplicate_brief_key") {
      skippedDuplicate += 1;
    } else {
      capBlocked += 1;
    }
  }

  return {
    generation_day: plan.generationDay,
    unseen_reserve_count: plan.unseenReserveCount,
    unseen_reserve_target: plan.unseenReserveTarget,
    planned_count: plan.planned.length,
    enqueued_count: enqueued,
    skipped_duplicate_count: skippedDuplicate,
    cap_blocked_count: capBlocked,
    stopped_reason: plan.stoppedReason,
  };
}

/**
 * Hourly health sweep: counts expired leases pending recovery and releases expired
 * provider cooldowns.
 */
export async function runHealthSweepTask(
  db: DbClient,
  options: { now?: Date } = {},
): Promise<Record<string, unknown>> {
  const now = options.now ?? new Date();
  const expiredRes = await db.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM jobs
     WHERE status IN ('leased', 'researched', 'drafted', 'validating', 'review_pending', 'approved')
       AND lease_until IS NOT NULL
       AND lease_until <= $1`,
    [now.toISOString()],
  );
  const expiredLeasesCount = Number(expiredRes.rows[0]?.cnt ?? 0);
  const releasedProviders = await releaseExpiredCooldowns(db, { now });

  await db.query(
    `INSERT INTO audit_events (action, actor, details, created_at)
     VALUES ('worker.health_sweep', 'pipeline_worker', $1::jsonb, $2)`,
    [
      JSON.stringify({
        expired_leases_detected: expiredLeasesCount,
        providers_released_from_cooldown: releasedProviders,
      }),
      now.toISOString(),
    ],
  );

  return {
    expired_leases_detected: expiredLeasesCount,
    providers_released_from_cooldown: releasedProviders,
  };
}

/**
 * Weekly stale-source check: archives frontier discovery articles past `stale_after`
 * while leaving evergreen CS articles untouched.
 */
export async function runStaleSourceCheckTask(
  db: DbClient,
  options: { now?: Date } = {},
): Promise<Record<string, unknown>> {
  const now = options.now ?? new Date();
  const archivedRes = await db.query<{ id: string }>(
    `UPDATE articles
     SET status = 'archived'
     WHERE category = 'discovery'
       AND status = 'published'
       AND stale_after IS NOT NULL
       AND stale_after <= $1
     RETURNING id`,
    [now.toISOString()],
  );

  const archivedCount = archivedRes.rows.length;
  await db.query(
    `INSERT INTO audit_events (action, actor, details, created_at)
     VALUES ('worker.stale_source_check', 'pipeline_worker', $1::jsonb, $2)`,
    [JSON.stringify({ archived_discovery_articles: archivedCount }), now.toISOString()],
  );

  return {
    archived_discovery_articles: archivedCount,
  };
}

/**
 * G08: Idempotent scheduler catch-up when host returns.
 * Evaluates only the current window for each schedule (`catch_up_one`), never backdating
 * counts for missed days and never exceeding today's 25/day caps.
 */
export async function runSchedulerCatchUp(
  db: DbClient,
  config: XcuraConfig,
  options: {
    now?: Date;
    forceRun?: boolean;
    maxBatchSize?: number;
    userId?: string;
    staleWindowMs?: number;
    onWorkerWindowDue?: () => Promise<Record<string, unknown>>;
  } = {},
): Promise<SchedulerCatchUpReport> {
  const now = options.now ?? new Date();
  const clock = getLocalScheduleClock(now, config.timezone);
  const windows: ScheduleWindowOutcome[] = [];
  const staleWindowMs = options.staleWindowMs ?? DEFAULT_STALE_SCHEDULE_WINDOW_MS;

  const runOne = async (
    jobName: SchedulerJobName,
    executor: () => Promise<Record<string, unknown>>,
  ): Promise<void> => {
    const windowKey = getWindowKeyForJob(jobName, clock);
    if (!options.forceRun && !isScheduleWindowDue(jobName, clock)) {
      windows.push({
        jobName,
        windowKey,
        executed: false,
        reason: "not_due_yet",
        summary: {},
      });
      return;
    }

    const claimed = await claimScheduleWindow(db, jobName, windowKey, now, staleWindowMs);
    if (!claimed) {
      windows.push({
        jobName,
        windowKey,
        executed: false,
        reason: "already_ran",
        summary: {},
      });
      return;
    }

    try {
      const summary = await executor();
      await finalizeScheduleWindow(db, jobName, windowKey, "completed", summary, now);
      windows.push({
        jobName,
        windowKey,
        executed: true,
        reason: "completed",
        summary,
      });
    } catch (err: unknown) {
      const message = redactString(err instanceof Error ? err.message : "Scheduler task failed");
      const summary = { error: message };
      await finalizeScheduleWindow(db, jobName, windowKey, "failed", summary, now);
      windows.push({
        jobName,
        windowKey,
        executed: true,
        reason: "failed",
        summary,
      });
    }
  };

  await runOne("health_sweep", () => runHealthSweepTask(db, { now }));
  await runOne("stale_source_check", () => runStaleSourceCheckTask(db, { now }));
  await runOne("planner", () =>
    runPlannerScheduleTask(db, config, {
      now,
      maxBatchSize: options.maxBatchSize,
      userId: options.userId,
    }),
  );

  if (options.onWorkerWindowDue) {
    await runOne("worker", options.onWorkerWindowDue);
  }

  return {
    generationDay: clock.day,
    timezone: config.timezone,
    now: now.toISOString(),
    windows,
  };
}
