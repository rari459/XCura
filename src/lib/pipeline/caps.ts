import { HARD_LIMITS } from "@/lib/config/schema";
import type { DbClient, DbTxClient } from "@/lib/db/types";
import type { EditorialBrief } from "@/lib/providers/types";
import { PIPELINE_LIMITS, type JobStatus } from "./types";

export interface GenerationDayRow extends Record<string, unknown> {
  day: string;
  timezone: string;
  briefs_started: number;
  first_publications: number;
  revision_jobs_started: number;
}

export interface ClaimBriefSlotResult {
  granted: boolean;
  reason?: "daily_brief_cap_reached" | "duplicate_brief_key";
  jobId?: string;
  status?: JobStatus;
  briefsStartedToday: number;
  dailyCap: number;
}

export interface ReservePublicationSlotResult {
  granted: boolean;
  reason?: "daily_publication_cap_reached";
  firstPublicationsToday: number;
  dailyCap: number;
}

/**
 * Ensures the `generation_days` row exists and acquires a row-level `FOR UPDATE` lock
 * inside an active database transaction.
 */
export async function lockGenerationDay(
  tx: DbTxClient,
  day: string,
  timezone: string,
): Promise<GenerationDayRow> {
  await tx.query(
    `INSERT INTO generation_days (day, timezone, briefs_started, first_publications, revision_jobs_started)
     VALUES ($1, $2, 0, 0, 0)
     ON CONFLICT (day) DO NOTHING`,
    [day, timezone],
  );

  const locked = await tx.query<GenerationDayRow>(
    `SELECT day::text AS day, timezone, briefs_started, first_publications, revision_jobs_started
     FROM generation_days
     WHERE day = $1
     FOR UPDATE`,
    [day],
  );

  const row = locked.rows[0];
  if (!row) {
    throw new Error(`Failed to lock generation_days row for ${day}`);
  }
  return {
    day: row.day,
    timezone: row.timezone,
    briefs_started: Number(row.briefs_started),
    first_publications: Number(row.first_publications),
    revision_jobs_started: Number(row.revision_jobs_started),
  };
}

/**
 * Atomically claims a daily new-brief start slot (`<=25`/day, including failed attempts)
 * and inserts a persistent job in `queued` state.
 * Duplicate `brief_key` submissions do not consume an additional daily slot.
 */
export async function claimNewBriefJob(
  db: DbClient,
  params: {
    briefKey: string;
    brief: EditorialBrief;
    generationDay: string;
    timezone: string;
    dailyCap?: number;
  },
): Promise<ClaimBriefSlotResult> {
  const effectiveCap = Math.min(
    params.dailyCap ?? HARD_LIMITS.MAX_DAILY_NEW_BRIEFS,
    HARD_LIMITS.MAX_DAILY_NEW_BRIEFS,
  );

  return db.transaction(async (tx) => {
    const dayRow = await lockGenerationDay(tx, params.generationDay, params.timezone);

    // Check if this brief_key already exists (idempotent; retries belong to the same brief)
    const existing = await tx.query<{ id: string; status: JobStatus }>(
      `SELECT id, status FROM jobs WHERE brief_key = $1`,
      [params.briefKey],
    );
    if (existing.rows[0]) {
      return {
        granted: false,
        reason: "duplicate_brief_key",
        jobId: existing.rows[0].id,
        status: existing.rows[0].status,
        briefsStartedToday: dayRow.briefs_started,
        dailyCap: effectiveCap,
      };
    }

    if (dayRow.briefs_started >= effectiveCap) {
      return {
        granted: false,
        reason: "daily_brief_cap_reached",
        briefsStartedToday: dayRow.briefs_started,
        dailyCap: effectiveCap,
      };
    }

    const inserted = await tx.query<{ id: string }>(
      `INSERT INTO jobs (brief_key, status, brief, job_kind, generation_day)
       VALUES ($1, 'queued', $2::jsonb, 'new_article', $3)
       ON CONFLICT (brief_key) DO NOTHING
       RETURNING id`,
      [params.briefKey, JSON.stringify(params.brief), params.generationDay],
    );

    const jobId = inserted.rows[0]?.id;
    if (!jobId) {
      return {
        granted: false,
        reason: "duplicate_brief_key",
        briefsStartedToday: dayRow.briefs_started,
        dailyCap: effectiveCap,
      };
    }

    const nextCount = dayRow.briefs_started + 1;
    await tx.query(
      `UPDATE generation_days SET briefs_started = $1 WHERE day = $2`,
      [nextCount, params.generationDay],
    );

    return {
      granted: true,
      jobId,
      status: "queued",
      briefsStartedToday: nextCount,
      dailyCap: effectiveCap,
    };
  });
}

/**
 * Atomically checks and increments `generation_days.first_publications` inside a transaction
 * (enforcing `<=25` first publications per owner-local day).
 */
export async function reserveFirstPublicationSlotTx(
  tx: DbTxClient,
  params: {
    generationDay: string;
    timezone: string;
    dailyCap?: number;
  },
): Promise<ReservePublicationSlotResult> {
  const effectiveCap = Math.min(
    params.dailyCap ?? HARD_LIMITS.MAX_DAILY_FIRST_PUBLICATIONS,
    HARD_LIMITS.MAX_DAILY_FIRST_PUBLICATIONS,
  );

  const dayRow = await lockGenerationDay(tx, params.generationDay, params.timezone);
  if (dayRow.first_publications >= effectiveCap) {
    return {
      granted: false,
      reason: "daily_publication_cap_reached",
      firstPublicationsToday: dayRow.first_publications,
      dailyCap: effectiveCap,
    };
  }

  const nextCount = dayRow.first_publications + 1;
  await tx.query(
    `UPDATE generation_days SET first_publications = $1 WHERE day = $2`,
    [nextCount, params.generationDay],
  );

  return {
    granted: true,
    firstPublicationsToday: nextCount,
    dailyCap: effectiveCap,
  };
}

/**
 * Atomically checks and increments `generation_days.revision_jobs_started` (`<=5`/day)
 * for correction/revision jobs without touching `first_publications`.
 */
export async function reserveRevisionBudgetTx(
  tx: DbTxClient,
  params: {
    generationDay: string;
    timezone: string;
    dailyRevisionCap?: number;
  },
): Promise<{ granted: boolean; revisionJobsStartedToday: number; dailyCap: number }> {
  const effectiveCap = Math.min(
    params.dailyRevisionCap ?? PIPELINE_LIMITS.MAX_DAILY_REVISION_JOBS,
    PIPELINE_LIMITS.MAX_DAILY_REVISION_JOBS,
  );

  const dayRow = await lockGenerationDay(tx, params.generationDay, params.timezone);
  if (dayRow.revision_jobs_started >= effectiveCap) {
    return {
      granted: false,
      revisionJobsStartedToday: dayRow.revision_jobs_started,
      dailyCap: effectiveCap,
    };
  }

  const nextCount = dayRow.revision_jobs_started + 1;
  await tx.query(
    `UPDATE generation_days SET revision_jobs_started = $1 WHERE day = $2`,
    [nextCount, params.generationDay],
  );

  return {
    granted: true,
    revisionJobsStartedToday: nextCount,
    dailyCap: effectiveCap,
  };
}
