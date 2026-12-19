import crypto from "node:crypto";

import { HARD_LIMITS } from "@/lib/config/schema";
import type { DbClient } from "@/lib/db/types";
import { getLocalDay } from "@/lib/feed/calendar";
import {
  ProviderUnavailableError,
  type AuthorProvider,
  type EditorialBrief,
  type ReviewerProvider,
  type ReviewVerdict,
  type SourceEvidence,
} from "@/lib/providers/types";
import type { ArticlePayload } from "@/lib/schemas/article";
import { redactString } from "@/lib/security/redact";
import { claimNewBriefJob, reserveFirstPublicationSlotTx } from "./caps";
import {
  computeObjectiveFingerprint,
  computeTitleFingerprint,
  runDeterministicGate,
  tokenizeArticle,
  type ExistingCorpusEntry,
} from "./gate";
import { evaluateReviewVerdict } from "./reviewer";
import {
  PIPELINE_LIMITS,
  SimulatedCrashError,
  type CrashAfterStage,
  type JobCheckpointArtifact,
  type JobStatus,
  type PipelineJobRow,
} from "./types";

export interface RunPipelineJobOptions {
  author: AuthorProvider;
  reviewer: ReviewerProvider | null;
  timezone: string;
  dailyFirstPublicationsCap?: number;
  now?: Date;
  leaseMs?: number;
  /** Optional fencing token already acquired via `leaseNextRunnableJob`. */
  fencingToken?: number;
  /** Explicitly allow taking over an unexpired lease (e.g. crash recovery). */
  resume?: boolean;
  crashAfterStage?: CrashAfterStage;
  staleAfterForDiscovery?: Date | null;
  distinctAngleRationale?: string | null;
}

export interface RunPipelineJobResult {
  jobId: string;
  status: JobStatus;
  articleId: string | null;
  revisionId: string | null;
  resumedFromCheckpoint: boolean;
  idempotentReplay: boolean;
  attempts: number;
  reviewAttempts: number;
  errors: string[];
}

export interface LeaseJobResult {
  leased: boolean;
  job?: PipelineJobRow;
  fencingToken?: number;
}

/**
 * Claims the next eligible job (`queued`, `retry_wait`, or expired lease) using
 * `FOR UPDATE SKIP LOCKED` and increments its monotonic `fencing_token`.
 */
export async function leaseNextRunnableJob(
  db: DbClient,
  options: { now?: Date; leaseMs?: number } = {},
): Promise<LeaseJobResult> {
  const now = options.now ?? new Date();
  const leaseUntil = new Date(now.getTime() + (options.leaseMs ?? PIPELINE_LIMITS.DEFAULT_LEASE_MS));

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
      return { leased: false };
    }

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
      leased: true,
      job: updated.rows[0],
      fencingToken: nextToken,
    };
  });
}

const ACTIVE_LEASE_STATUSES = new Set<JobStatus>([
  "leased",
  "researched",
  "drafted",
  "validating",
  "review_pending",
  "approved",
]);

async function acquireJobLeaseById(
  db: DbClient,
  jobId: string,
  now: Date,
  leaseMs: number,
  options: { fencingToken?: number; resume?: boolean } = {},
): Promise<PipelineJobRow> {
  const leaseUntil = new Date(now.getTime() + leaseMs);
  return db.transaction(async (tx) => {
    const res = await tx.query<PipelineJobRow>(
      `SELECT * FROM jobs WHERE id = $1 FOR UPDATE`,
      [jobId],
    );
    const job = res.rows[0];
    if (!job) {
      throw new Error(`Pipeline job not found: ${jobId}`);
    }

    if (job.status === "published" || job.status === "rejected") {
      return job;
    }

    // Caller already leased this job via `leaseNextRunnableJob` — verify token without double-incrementing
    if (options.fencingToken !== undefined) {
      if (Number(job.fencing_token) !== options.fencingToken) {
        throw new Error(
          `Fencing token mismatch for pre-leased job ${jobId} (expected ${options.fencingToken}, found ${job.fencing_token})`,
        );
      }
      const nextStatus: JobStatus =
        job.status === "queued" || job.status === "retry_wait" ? "leased" : job.status;
      const updated = await tx.query<PipelineJobRow>(
        `UPDATE jobs
         SET status = $1,
             lease_until = $2,
             updated_at = $3
         WHERE id = $4 AND fencing_token = $5
         RETURNING *`,
        [nextStatus, leaseUntil.toISOString(), now.toISOString(), jobId, options.fencingToken],
      );
      return updated.rows[0] ?? job;
    }

    // Guard against hijacking an active unexpired lease unless explicitly resuming
    if (
      !options.resume &&
      ACTIVE_LEASE_STATUSES.has(job.status) &&
      job.lease_until !== null &&
      new Date(job.lease_until).getTime() > now.getTime()
    ) {
      throw new Error(
        `Pipeline job ${jobId} already has an active lease until ${new Date(job.lease_until).toISOString()}`,
      );
    }

    const nextToken = Number(job.fencing_token) + 1;
    const nextStatus: JobStatus =
      job.status === "queued" || job.status === "retry_wait" ? "leased" : job.status;

    const updated = await tx.query<PipelineJobRow>(
      `UPDATE jobs
       SET status = $1,
           lease_until = $2,
           fencing_token = $3,
           updated_at = $4
       WHERE id = $5
       RETURNING *`,
      [nextStatus, leaseUntil.toISOString(), nextToken, now.toISOString(), jobId],
    );
    return updated.rows[0] ?? job;
  });
}

async function updateJobWithFencing(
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
    now: Date;
  },
): Promise<void> {
  const res = await db.query<{ id: string }>(
    `UPDATE jobs
     SET status = $1,
         artifact = COALESCE($2::jsonb, artifact),
         attempts = COALESCE($3, attempts),
         review_attempts = COALESCE($4, review_attempts),
         last_error = $5,
         available_at = COALESCE($6, available_at),
         updated_at = $7
     WHERE id = $8 AND fencing_token = $9
     RETURNING id`,
    [
      params.status,
      params.artifact !== undefined ? JSON.stringify(params.artifact) : null,
      params.attempts ?? null,
      params.reviewAttempts ?? null,
      params.lastError !== undefined ? (params.lastError ? redactString(params.lastError) : null) : null,
      params.availableAt ? params.availableAt.toISOString() : null,
      params.now.toISOString(),
      params.jobId,
      params.fencingToken,
    ],
  );
  if (res.rows.length === 0) {
    throw new Error(`Fencing token mismatch while updating job ${params.jobId}`);
  }
}

async function loadExistingCorpus(db: DbClient): Promise<ExistingCorpusEntry[]> {
  const res = await db.query<{
    article_id: string;
    fingerprint: string;
    title_fingerprint: string | null;
    objective_fingerprint: string | null;
    payload: ArticlePayload;
  }>(
    `SELECT a.id AS article_id, r.fingerprint, r.title_fingerprint, r.objective_fingerprint, r.payload
     FROM articles a
     JOIN revisions r ON r.id = a.current_revision
     WHERE a.status IN ('published', 'draft')`,
  );

  return res.rows.map((row) => ({
    articleId: row.article_id,
    fingerprint: row.fingerprint,
    titleFingerprint: row.title_fingerprint ?? computeTitleFingerprint(row.payload.title),
    objectiveFingerprint:
      row.objective_fingerprint ??
      computeObjectiveFingerprint(row.payload.primary_concept, row.payload.learning_objectives),
    tokens: tokenizeArticle(row.payload),
  }));
}

async function loadKnownConcepts(db: DbClient): Promise<Set<string>> {
  const res = await db.query<{ id: string }>("SELECT id FROM concepts");
  return new Set(res.rows.map((r) => r.id));
}

async function publishApprovedJobTx(
  db: DbClient,
  params: {
    jobId: string;
    fencingToken: number;
    draft: ArticlePayload;
    authorProvider: string;
    review: ReviewVerdict;
    reviewScore: number;
    fingerprint: string;
    titleFingerprint: string;
    objectiveFingerprint: string;
    verifiedSources: readonly SourceEvidence[];
    generationDay: string;
    timezone: string;
    dailyFirstPublicationsCap?: number;
    staleAfter?: Date | null;
    now: Date;
  },
): Promise<{
  published: boolean;
  idempotentReplay: boolean;
  articleId: string | null;
  revisionId: string | null;
  reason?: string;
}> {
  return db.transaction(async (tx) => {
    const lockedJobRes = await tx.query<PipelineJobRow>(
      `SELECT * FROM jobs WHERE id = $1 FOR UPDATE`,
      [params.jobId],
    );
    const job = lockedJobRes.rows[0];
    if (!job) {
      throw new Error(`Job not found during publish: ${params.jobId}`);
    }

    // Strictly idempotent publish: if this job already published an article, do NOT duplicate (G02)
    if (job.article_id || job.status === "published") {
      const existingRev = await tx.query<{ current_revision: string | null }>(
        `SELECT current_revision FROM articles WHERE id = $1`,
        [job.article_id],
      );
      return {
        published: true,
        idempotentReplay: true,
        articleId: job.article_id,
        revisionId: existingRev.rows[0]?.current_revision ?? null,
      };
    }

    if (Number(job.fencing_token) !== params.fencingToken) {
      throw new Error(`Fencing token mismatch during publish for job ${params.jobId}`);
    }

    // Enforce transactional <=25 first publications/day cap (G01)
    const pubSlot = await reserveFirstPublicationSlotTx(tx, {
      generationDay: params.generationDay,
      timezone: params.timezone,
      dailyCap: params.dailyFirstPublicationsCap ?? HARD_LIMITS.MAX_DAILY_FIRST_PUBLICATIONS,
    });
    if (!pubSlot.granted) {
      const retryAt = new Date(params.now.getTime() + PIPELINE_LIMITS.BACKOFF_MS[2]);
      await tx.query(
        `UPDATE jobs
         SET status = 'retry_wait',
             lease_until = NULL,
             available_at = $1,
             last_error = $2,
             updated_at = $3
         WHERE id = $4`,
        [
          retryAt.toISOString(),
          "Daily first-publication cap reached; deferred to retry_wait",
          params.now.toISOString(),
          params.jobId,
        ],
      );
      return {
        published: false,
        idempotentReplay: false,
        articleId: null,
        revisionId: null,
        reason: pubSlot.reason,
      };
    }

    const articleId = crypto.randomUUID();
    const revisionId = crypto.randomUUID();

    await tx.query(
      `INSERT INTO articles (
         id, status, category, domain, concept_id,
         current_revision, first_published_at, stale_after, created_at
       )
       VALUES ($1, 'draft', $2, $3, $4, NULL, $5, $6, $5)`,
      [
        articleId,
        params.draft.category,
        params.draft.domain,
        params.draft.primary_concept,
        params.now.toISOString(),
        params.staleAfter ? params.staleAfter.toISOString() : null,
      ],
    );

    await tx.query(
      `INSERT INTO revisions (
         id, article_id, version, payload, fingerprint,
         title_fingerprint, objective_fingerprint,
         author_provider, quality_score, review, created_at
       )
       VALUES ($1, $2, 1, $3::jsonb, $4, $5, $6, $7, $8, $9::jsonb, $10)`,
      [
        revisionId,
        articleId,
        JSON.stringify(params.draft),
        params.fingerprint,
        params.titleFingerprint,
        params.objectiveFingerprint,
        params.authorProvider,
        params.reviewScore,
        JSON.stringify(params.review),
        params.now.toISOString(),
      ],
    );

    await tx.query(
      `UPDATE articles
       SET status = 'published', current_revision = $1
       WHERE id = $2`,
      [revisionId, articleId],
    );

    // Link verified sources
    for (const src of params.verifiedSources) {
      const existingSrc = await tx.query<{ id: string }>(
        `SELECT id FROM sources WHERE url = $1 AND evidence->>'evidence_id' = $2 LIMIT 1`,
        [src.url, src.evidence_id],
      );
      let sourceDbId = existingSrc.rows[0]?.id;
      if (!sourceDbId) {
        const evidenceHash = crypto
          .createHash("sha256")
          .update(`${src.url}\n${src.excerpt}`, "utf8")
          .digest("hex");
        const insertedSrc = await tx.query<{ id: string }>(
          `INSERT INTO sources (url, title, retrieved_at, evidence, license_note, evidence_hash)
           VALUES ($1, $2, $3, $4::jsonb, $5, $6)
           RETURNING id`,
          [
            src.url,
            src.title,
            params.now.toISOString(),
            JSON.stringify({
              evidence_id: src.evidence_id,
              section: src.section,
              excerpt: src.excerpt,
            }),
            "Verified source reference",
            evidenceHash,
          ],
        );
        sourceDbId = insertedSrc.rows[0]?.id;
      }
      if (sourceDbId) {
        await tx.query(
          `INSERT INTO revision_sources (revision_id, source_id)
           VALUES ($1, $2)
           ON CONFLICT (revision_id, source_id) DO NOTHING`,
          [revisionId, sourceDbId],
        );
      }
    }

    await tx.query(
      `UPDATE jobs
       SET status = 'published',
           article_id = $1,
           lease_until = NULL,
           last_error = NULL,
           updated_at = $2
       WHERE id = $3`,
      [articleId, params.now.toISOString(), params.jobId],
    );

    await tx.query(
      `INSERT INTO audit_events (action, actor, details, created_at)
       VALUES ('article.published', 'pipeline_worker', $1::jsonb, $2)`,
      [
        JSON.stringify({
          job_id: params.jobId,
          article_id: articleId,
          revision_id: revisionId,
          author_provider: params.authorProvider,
          reviewer_provider: params.review.provider,
          quality_score: params.reviewScore,
          generation_day: params.generationDay,
        }),
        params.now.toISOString(),
      ],
    );

    return {
      published: true,
      idempotentReplay: false,
      articleId,
      revisionId,
    };
  });
}

/**
 * Runs a single persistent pipeline job through the full state machine:
 * `queued` -> `leased` -> `researched` -> `drafted` (checkpointed) -> `validating`
 * -> `review_pending` -> `approved` -> `published`
 *
 * Enforces:
 * - G01: Transactional `<=25` first publications/day cap
 * - G02: Checkpoint artifact resume after draft crash; idempotent replay after publish crash
 * - G04: Deterministic schema, grounding, safety, visual, and duplicate gate
 * - G05: Unavailable reviewer transitions job to `quarantined` (never auto-approves)
 * - Max 2 repairs (3 total author attempts) and max 2 reviewer attempts per brief
 */
export async function runPipelineJob(
  db: DbClient,
  jobId: string,
  options: RunPipelineJobOptions,
): Promise<RunPipelineJobResult> {
  const now = options.now ?? new Date();
  const leaseMs = options.leaseMs ?? PIPELINE_LIMITS.DEFAULT_LEASE_MS;
  const generationDay = getLocalDay(now, options.timezone);

  const job = await acquireJobLeaseById(db, jobId, now, leaseMs, {
    fencingToken: options.fencingToken,
    resume: options.resume,
  });
  const fencingToken = Number(job.fencing_token);

  // Idempotent return if already published (G02 crash-after-publish replay)
  if (job.status === "published" && job.article_id) {
    const revRes = await db.query<{ current_revision: string | null }>(
      `SELECT current_revision FROM articles WHERE id = $1`,
      [job.article_id],
    );
    return {
      jobId: job.id,
      status: "published",
      articleId: job.article_id,
      revisionId: revRes.rows[0]?.current_revision ?? null,
      resumedFromCheckpoint: false,
      idempotentReplay: true,
      attempts: Number(job.attempts),
      reviewAttempts: Number(job.review_attempts),
      errors: [],
    };
  }

  if (job.status === "rejected") {
    return {
      jobId: job.id,
      status: "rejected",
      articleId: null,
      revisionId: null,
      resumedFromCheckpoint: false,
      idempotentReplay: true,
      attempts: Number(job.attempts),
      reviewAttempts: Number(job.review_attempts),
      errors: job.last_error ? [job.last_error] : ["Job already rejected"],
    };
  }

  const brief: EditorialBrief = job.brief;
  const artifact: JobCheckpointArtifact = job.artifact ? { ...job.artifact } : {};
  let attempts = Number(job.attempts);
  let reviewAttempts = Number(job.review_attempts);
  const resumedFromCheckpoint = Boolean(artifact.draft);

  // Stage 1: Researched — verify sources present
  const verifiedSources: SourceEvidence[] =
    artifact.verified_sources && artifact.verified_sources.length > 0
      ? artifact.verified_sources
      : brief.sources;

  if (!verifiedSources || verifiedSources.length === 0) {
    await updateJobWithFencing(db, {
      jobId: job.id,
      fencingToken,
      status: "rejected",
      lastError: "No verified sources available for brief",
      now,
    });
    return {
      jobId: job.id,
      status: "rejected",
      articleId: null,
      revisionId: null,
      resumedFromCheckpoint,
      idempotentReplay: false,
      attempts,
      reviewAttempts,
      errors: ["No verified sources available for brief"],
    };
  }

  artifact.verified_sources = verifiedSources;
  if (!artifact.draft) {
    await updateJobWithFencing(db, {
      jobId: job.id,
      fencingToken,
      status: "researched",
      artifact,
      now,
    });
  }

  const knownConceptIds = await loadKnownConcepts(db);
  const existingCorpus = await loadExistingCorpus(db);

  // Repair loop: max 2 repairs / 3 total author attempts per brief
  while (true) {
    // Stage 2: Author -> Drafted (skip re-authoring if resuming from a saved draft checkpoint!)
    if (!artifact.draft) {
      if (attempts >= PIPELINE_LIMITS.MAX_AUTHOR_ATTEMPTS) {
        const msg = `Exceeded maximum author attempts (${PIPELINE_LIMITS.MAX_AUTHOR_ATTEMPTS})`;
        await updateJobWithFencing(db, {
          jobId: job.id,
          fencingToken,
          status: "rejected",
          artifact,
          attempts,
          reviewAttempts,
          lastError: msg,
          now,
        });
        return {
          jobId: job.id,
          status: "rejected",
          articleId: null,
          revisionId: null,
          resumedFromCheckpoint,
          idempotentReplay: false,
          attempts,
          reviewAttempts,
          errors: [msg],
        };
      }

      attempts += 1;
      let draft: ArticlePayload;
      try {
        draft = await options.author.draftArticle(brief);
      } catch (err) {
        const errMsg = redactString(err instanceof Error ? err.message : "Author failed");
        if (attempts >= PIPELINE_LIMITS.MAX_AUTHOR_ATTEMPTS) {
          await updateJobWithFencing(db, {
            jobId: job.id,
            fencingToken,
            status: "rejected",
            artifact,
            attempts,
            reviewAttempts,
            lastError: errMsg,
            now,
          });
          return {
            jobId: job.id,
            status: "rejected",
            articleId: null,
            revisionId: null,
            resumedFromCheckpoint,
            idempotentReplay: false,
            attempts,
            reviewAttempts,
            errors: [errMsg],
          };
        }
        continue;
      }

      artifact.draft = draft;
      artifact.author_provider = options.author.id;
      artifact.drafted_at = now.toISOString();
      artifact.draft_attempt = attempts;

      // Checkpoint draft artifact BEFORE validation/review/publish (G02)
      await updateJobWithFencing(db, {
        jobId: job.id,
        fencingToken,
        status: "drafted",
        artifact,
        attempts,
        reviewAttempts,
        now,
      });

      if (options.crashAfterStage === "drafted") {
        throw new SimulatedCrashError("drafted");
      }
    }

    const draft = artifact.draft;
    const authorProvider = artifact.author_provider ?? options.author.id;

    // Stage 3: Validating — Deterministic Gate (G04)
    let gateResult = artifact.gate;
    if (!gateResult || !gateResult.passed) {
      await updateJobWithFencing(db, {
        jobId: job.id,
        fencingToken,
        status: "validating",
        artifact,
        attempts,
        reviewAttempts,
        now,
      });

      const gate = runDeterministicGate(draft, {
        verifiedSources,
        knownConceptIds,
        existingCorpus,
        distinctAngleRationale:
          options.distinctAngleRationale ?? artifact.distinct_angle_rationale ?? null,
      });

      gateResult = {
        passed: gate.passed,
        fingerprint: gate.fingerprint,
        title_fingerprint: gate.titleFingerprint,
        objective_fingerprint: gate.objectiveFingerprint,
        max_jaccard: gate.maxJaccardSimilarity,
        errors: gate.errors,
        warnings: gate.warnings,
      };
      artifact.gate = gateResult;

      if (!gate.passed) {
        if (attempts < PIPELINE_LIMITS.MAX_AUTHOR_ATTEMPTS) {
          // Clear draft so next in-process repair attempt generates a fresh draft while retaining the active lease
          delete artifact.draft;
          delete artifact.gate;
          await updateJobWithFencing(db, {
            jobId: job.id,
            fencingToken,
            status: "leased",
            artifact,
            attempts,
            reviewAttempts,
            lastError: gate.errors.join("; "),
            now,
          });
          continue;
        }

        await updateJobWithFencing(db, {
          jobId: job.id,
          fencingToken,
          status: "rejected",
          artifact,
          attempts,
          reviewAttempts,
          lastError: gate.errors.join("; "),
          now,
        });
        return {
          jobId: job.id,
          status: "rejected",
          articleId: null,
          revisionId: null,
          resumedFromCheckpoint,
          idempotentReplay: false,
          attempts,
          reviewAttempts,
          errors: gate.errors,
        };
      }
    }

    // Stage 4: Independent Reviewer (G05)
    let reviewVerdict = artifact.review;
    let evaluatedReview = reviewVerdict
      ? evaluateReviewVerdict(reviewVerdict, {
          authorProviderId: authorProvider,
          verifiedSources,
        })
      : null;

    if (!reviewVerdict || !evaluatedReview?.approved) {
      await updateJobWithFencing(db, {
        jobId: job.id,
        fencingToken,
        status: "review_pending",
        artifact,
        attempts,
        reviewAttempts,
        now,
      });

      if (!options.reviewer) {
        const msg = "Independent reviewer unavailable; job quarantined (never auto-approved)";
        await updateJobWithFencing(db, {
          jobId: job.id,
          fencingToken,
          status: "quarantined",
          artifact,
          attempts,
          reviewAttempts,
          lastError: msg,
          now,
        });
        await db.query(
          `INSERT INTO audit_events (action, actor, details, created_at)
           VALUES ('job.quarantined', 'pipeline_worker', $1::jsonb, $2)`,
          [JSON.stringify({ job_id: job.id, reason: "reviewer_unavailable" }), now.toISOString()],
        );
        return {
          jobId: job.id,
          status: "quarantined",
          articleId: null,
          revisionId: null,
          resumedFromCheckpoint,
          idempotentReplay: false,
          attempts,
          reviewAttempts,
          errors: [msg],
        };
      }

      if (reviewAttempts >= PIPELINE_LIMITS.MAX_REVIEW_ATTEMPTS) {
        const msg = `Exceeded maximum reviewer attempts (${PIPELINE_LIMITS.MAX_REVIEW_ATTEMPTS})`;
        await updateJobWithFencing(db, {
          jobId: job.id,
          fencingToken,
          status: "rejected",
          artifact,
          attempts,
          reviewAttempts,
          lastError: msg,
          now,
        });
        return {
          jobId: job.id,
          status: "rejected",
          articleId: null,
          revisionId: null,
          resumedFromCheckpoint,
          idempotentReplay: false,
          attempts,
          reviewAttempts,
          errors: [msg],
        };
      }

      reviewAttempts += 1;
      try {
        reviewVerdict = await options.reviewer.reviewArticle(draft, verifiedSources);
      } catch (err) {
        const isUnavailable = err instanceof ProviderUnavailableError;
        const msg = redactString(
          err instanceof Error ? err.message : "Reviewer provider unavailable",
        );
        await updateJobWithFencing(db, {
          jobId: job.id,
          fencingToken,
          status: "quarantined",
          artifact,
          attempts,
          reviewAttempts,
          lastError: msg,
          now,
        });
        await db.query(
          `INSERT INTO audit_events (action, actor, details, created_at)
           VALUES ('job.quarantined', 'pipeline_worker', $1::jsonb, $2)`,
          [
            JSON.stringify({
              job_id: job.id,
              reason: isUnavailable ? err.reasonCode : "reviewer_error",
              provider: options.reviewer.id,
            }),
            now.toISOString(),
          ],
        );
        return {
          jobId: job.id,
          status: "quarantined",
          articleId: null,
          revisionId: null,
          resumedFromCheckpoint,
          idempotentReplay: false,
          attempts,
          reviewAttempts,
          errors: [msg],
        };
      }

      evaluatedReview = evaluateReviewVerdict(reviewVerdict, {
        authorProviderId: authorProvider,
        verifiedSources,
      });
      artifact.review = reviewVerdict;
      artifact.reviewed_at = now.toISOString();

      if (!evaluatedReview.approved) {
        if (
          evaluatedReview.disposition === "revise" &&
          attempts < PIPELINE_LIMITS.MAX_AUTHOR_ATTEMPTS &&
          reviewAttempts < PIPELINE_LIMITS.MAX_REVIEW_ATTEMPTS
        ) {
          delete artifact.draft;
          delete artifact.gate;
          delete artifact.review;
          await updateJobWithFencing(db, {
            jobId: job.id,
            fencingToken,
            status: "leased",
            artifact,
            attempts,
            reviewAttempts,
            lastError: evaluatedReview.reasons.join("; "),
            now,
          });
          continue;
        }

        await updateJobWithFencing(db, {
          jobId: job.id,
          fencingToken,
          status: "rejected",
          artifact,
          attempts,
          reviewAttempts,
          lastError: evaluatedReview.reasons.join("; "),
          now,
        });
        return {
          jobId: job.id,
          status: "rejected",
          articleId: null,
          revisionId: null,
          resumedFromCheckpoint,
          idempotentReplay: false,
          attempts,
          reviewAttempts,
          errors: evaluatedReview.reasons,
        };
      }

      // Stage 5: Approved checkpoint
      await updateJobWithFencing(db, {
        jobId: job.id,
        fencingToken,
        status: "approved",
        artifact,
        attempts,
        reviewAttempts,
        now,
      });

      if (options.crashAfterStage === "approved") {
        throw new SimulatedCrashError("approved");
      }
    }

    // Stage 6: Transactional Publish (G01 + G02)
    const staleAfter =
      draft.category === "discovery"
        ? options.staleAfterForDiscovery ?? new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000)
        : null;

    const pubResult = await publishApprovedJobTx(db, {
      jobId: job.id,
      fencingToken,
      draft,
      authorProvider,
      review: reviewVerdict,
      reviewScore: evaluatedReview.computedScore,
      fingerprint: gateResult.fingerprint,
      titleFingerprint: gateResult.title_fingerprint,
      objectiveFingerprint: gateResult.objective_fingerprint,
      verifiedSources,
      generationDay,
      timezone: options.timezone,
      dailyFirstPublicationsCap: options.dailyFirstPublicationsCap,
      staleAfter,
      now,
    });

    if (!pubResult.published) {
      return {
        jobId: job.id,
        status: "retry_wait",
        articleId: null,
        revisionId: null,
        resumedFromCheckpoint,
        idempotentReplay: false,
        attempts,
        reviewAttempts,
        errors: [pubResult.reason ?? "Publication deferred"],
      };
    }

    if (options.crashAfterStage === "published") {
      throw new SimulatedCrashError("published");
    }

    return {
      jobId: job.id,
      status: "published",
      articleId: pubResult.articleId,
      revisionId: pubResult.revisionId,
      resumedFromCheckpoint,
      idempotentReplay: pubResult.idempotentReplay,
      attempts,
      reviewAttempts,
      errors: [],
    };
  }
}

/**
 * Convenience helper to enqueue a brief (enforcing daily brief start cap) and immediately execute it.
 */
export async function enqueueAndRunBrief(
  db: DbClient,
  params: {
    briefKey: string;
    brief: EditorialBrief;
    timezone: string;
    dailyBriefsCap?: number;
    dailyFirstPublicationsCap?: number;
    author: AuthorProvider;
    reviewer: ReviewerProvider | null;
    now?: Date;
    crashAfterStage?: CrashAfterStage;
  },
): Promise<{
  claimed: boolean;
  claimReason?: string;
  result?: RunPipelineJobResult;
}> {
  const now = params.now ?? new Date();
  const generationDay = getLocalDay(now, params.timezone);
  const claim = await claimNewBriefJob(db, {
    briefKey: params.briefKey,
    brief: params.brief,
    generationDay,
    timezone: params.timezone,
    dailyCap: params.dailyBriefsCap,
  });

  if (!claim.granted || !claim.jobId) {
    return {
      claimed: false,
      claimReason: claim.reason,
    };
  }

  const result = await runPipelineJob(db, claim.jobId, {
    author: params.author,
    reviewer: params.reviewer,
    timezone: params.timezone,
    dailyFirstPublicationsCap: params.dailyFirstPublicationsCap,
    now,
    crashAfterStage: params.crashAfterStage,
  });

  return {
    claimed: true,
    result,
  };
}
