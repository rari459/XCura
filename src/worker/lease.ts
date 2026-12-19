import type { DbClient } from "@/lib/db/types";
import {
  PIPELINE_LIMITS,
  type JobCheckpointArtifact,
  type JobStatus,
  type PipelineJobRow,
} from "@/lib/pipeline/types";
import { redactString } from "@/lib/security/redact";

export const WORKER_BACKOFF_SCHEDULE_MS = [
  60_000, // 1 min
  5 * 60_000, // 5 min
  30 * 60_000, // 30 min
] as const;

export const WORKER_BACKOFF_JITTER_RATIO = 0.2;

export class StaleFencingTokenError extends Error {
  public readonly jobId: string;
  public readonly expectedToken: number;

  constructor(jobId: string, expectedToken: number) {
    super(`Stale fencing token ${expectedToken} rejected for job ${jobId}`);
    this.name = "StaleFencingTokenError";
    this.jobId = jobId;
    this.expectedToken = expectedToken;
  }
}

export interface WorkerClaimResult {
  claimed: boolean;
  job?: PipelineJobRow;
  fencingToken?: number;
  recoveredExpiredLease: boolean;
}

export interface HeartbeatLeaseResult {
  renewed: boolean;
  leaseUntil: string | null;
}

/**
 * Computes bounded retry backoff with ±20% jitter around the 1 / 5 / 30 min schedule.
 * `attemptIndex` is 0-based (0 -> ~1m, 1 -> ~5m, >=2 -> ~30m).
 */
export function computeBoundedBackoffMs(
  attemptIndex: number,
  randomFn: () => number = Math.random,
): number {
  const clampedIndex = Math.max(0, Math.min(attemptIndex, WORKER_BACKOFF_SCHEDULE_MS.length - 1));
  const baseMs = WORKER_BACKOFF_SCHEDULE_MS[clampedIndex] ?? WORKER_BACKOFF_SCHEDULE_MS[2];
  const r = Math.max(0, Math.min(1, randomFn()));
  const multiplier = 1 - WORKER_BACKOFF_JITTER_RATIO + r * 2 * WORKER_BACKOFF_JITTER_RATIO;
  const minMs = Math.round(WORKER_BACKOFF_SCHEDULE_MS[0] * (1 - WORKER_BACKOFF_JITTER_RATIO));
  const maxMs = Math.round(WORKER_BACKOFF_SCHEDULE_MS[2] * (1 + WORKER_BACKOFF_JITTER_RATIO));
  return Math.max(minMs, Math.min(maxMs, Math.round(baseMs * multiplier)));
}

/**
 * G08: Transactionally claims the next runnable job (`queued`, `retry_wait` with
 * `available_at <= now`, or any in-flight job with an expired lease) using
 * `FOR UPDATE SKIP LOCKED` and increments `fencing_token` monotonically.
 */
export async function claimNextRunnableJob(
  db: DbClient,
  options: { now?: Date; leaseMs?: number } = {},
): Promise<WorkerClaimResult> {
  const now = options.now ?? new Date();
  const leaseMs = options.leaseMs ?? PIPELINE_LIMITS.DEFAULT_LEASE_MS;
  const leaseUntil = new Date(now.getTime() + leaseMs);

  return db.transaction(async (tx) => {
    const candidate = await tx.query<PipelineJobRow>(
      `SELECT *
       FROM jobs
       WHERE (
         status IN ('queued', 'retry_wait') AND available_at <= $1
       ) OR (
         status IN ('leased', 'researched', 'drafted', 'validating', 'review_pending', 'approved')
         AND lease_until IS NOT NULL
         AND lease_until <= $1
       )
       ORDER BY available_at ASC, created_at ASC
       LIMIT 1
       FOR UPDATE SKIP LOCKED`,
      [now.toISOString()],
    );

    const row = candidate.rows[0];
    if (!row) {
      return { claimed: false, recoveredExpiredLease: false };
    }

    const recoveredExpiredLease =
      row.status !== "queued" &&
      row.status !== "retry_wait" &&
      row.lease_until !== null &&
      new Date(row.lease_until).getTime() <= now.getTime();

    const nextToken = Number(row.fencing_token) + 1;
    const nextStatus: JobStatus =
      row.status === "queued" || row.status === "retry_wait" ? "leased" : row.status;

    const updated = await tx.query<PipelineJobRow>(
      `UPDATE jobs
       SET status = $1,
           lease_until = $2,
           fencing_token = $3,
           updated_at = $4
       WHERE id = $5
       RETURNING *`,
      [nextStatus, leaseUntil.toISOString(), nextToken, now.toISOString(), row.id],
    );

    return {
      claimed: true,
      job: updated.rows[0],
      fencingToken: nextToken,
      recoveredExpiredLease,
    };
  });
}

/**
 * Extends an active job lease ONLY if the caller still holds the current `fencing_token`.
 * Returns `renewed: false` if another worker has already taken over after lease expiry.
 */
export async function heartbeatJobLease(
  db: DbClient,
  params: {
    jobId: string;
    fencingToken: number;
    now?: Date;
    leaseMs?: number;
  },
): Promise<HeartbeatLeaseResult> {
  const now = params.now ?? new Date();
  const leaseMs = params.leaseMs ?? PIPELINE_LIMITS.DEFAULT_LEASE_MS;
  const nextLeaseUntil = new Date(now.getTime() + leaseMs).toISOString();

  const res = await db.query<{ lease_until: string }>(
    `UPDATE jobs
     SET lease_until = $1,
         updated_at = $2
     WHERE id = $3
       AND fencing_token = $4
       AND status NOT IN ('published', 'rejected', 'quarantined')
     RETURNING lease_until`,
    [nextLeaseUntil, now.toISOString(), params.jobId, params.fencingToken],
  );

  if (res.rows.length === 0) {
    return { renewed: false, leaseUntil: null };
  }

  return {
    renewed: true,
    leaseUntil: String(res.rows[0]?.lease_until ?? nextLeaseUntil),
  };
}

/**
 * G08: Writes job state/completion ONLY when `fencing_token` matches the active lease.
 * Rejects stale workers with `StaleFencingTokenError`.
 */
export async function writeJobWithFencing(
  db: DbClient,
  params: {
    jobId: string;
    fencingToken: number;
    status: JobStatus;
    artifact?: JobCheckpointArtifact | null;
    attempts?: number;
    reviewAttempts?: number;
    lastError?: string | null;
    availableAt?: Date;
    clearLease?: boolean;
    now?: Date;
  },
): Promise<PipelineJobRow> {
  const now = params.now ?? new Date();
  const safeError =
    params.lastError !== undefined
      ? params.lastError
        ? redactString(params.lastError).slice(0, 500)
        : null
      : undefined;

  const res = await db.query<PipelineJobRow>(
    `UPDATE jobs
     SET status = $1,
         artifact = CASE WHEN $2::boolean THEN $3::jsonb ELSE artifact END,
         attempts = COALESCE($4, attempts),
         review_attempts = COALESCE($5, review_attempts),
         last_error = CASE WHEN $6::boolean THEN $7 ELSE last_error END,
         available_at = COALESCE($8, available_at),
         lease_until = CASE WHEN $9::boolean THEN NULL ELSE lease_until END,
         updated_at = $10
     WHERE id = $11 AND fencing_token = $12
     RETURNING *`,
    [
      params.status,
      params.artifact !== undefined,
      params.artifact !== undefined ? JSON.stringify(params.artifact) : null,
      params.attempts ?? null,
      params.reviewAttempts ?? null,
      safeError !== undefined,
      safeError ?? null,
      params.availableAt ? params.availableAt.toISOString() : null,
      params.clearLease ?? false,
      now.toISOString(),
      params.jobId,
      params.fencingToken,
    ],
  );

  const updated = res.rows[0];
  if (!updated) {
    throw new StaleFencingTokenError(params.jobId, params.fencingToken);
  }
  return updated;
}

/**
 * Enforces retry caps and bounded backoff jitter on worker failures while verifying
 * the caller's fencing token.
 */
export async function scheduleJobRetryOrFail(
  db: DbClient,
  params: {
    jobId: string;
    fencingToken: number;
    currentAttempts: number;
    maxAttempts?: number;
    errorMessage: string;
    terminalStatus?: "rejected" | "quarantined";
    now?: Date;
    randomFn?: () => number;
  },
): Promise<{
  status: "retry_wait" | "rejected" | "quarantined";
  attempts: number;
  backoffMs: number | null;
  availableAt: string | null;
}> {
  const now = params.now ?? new Date();
  const maxAttempts = params.maxAttempts ?? PIPELINE_LIMITS.MAX_AUTHOR_ATTEMPTS;
  const nextAttempts = params.currentAttempts + 1;
  const safeError = redactString(params.errorMessage).slice(0, 500);

  if (nextAttempts >= maxAttempts) {
    const terminalStatus = params.terminalStatus ?? "rejected";
    await writeJobWithFencing(db, {
      jobId: params.jobId,
      fencingToken: params.fencingToken,
      status: terminalStatus,
      attempts: nextAttempts,
      lastError: safeError,
      clearLease: true,
      now,
    });
    return {
      status: terminalStatus,
      attempts: nextAttempts,
      backoffMs: null,
      availableAt: null,
    };
  }

  const backoffMs = computeBoundedBackoffMs(nextAttempts - 1, params.randomFn);
  const availableAt = new Date(now.getTime() + backoffMs);

  await writeJobWithFencing(db, {
    jobId: params.jobId,
    fencingToken: params.fencingToken,
    status: "retry_wait",
    attempts: nextAttempts,
    lastError: safeError,
    availableAt,
    clearLease: true,
    now,
  });

  return {
    status: "retry_wait",
    attempts: nextAttempts,
    backoffMs,
    availableAt: availableAt.toISOString(),
  };
}
