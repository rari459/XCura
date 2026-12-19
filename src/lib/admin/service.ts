import crypto from "node:crypto";
import { z } from "zod";

import { ApiError } from "@/lib/api/errors";
import { HARD_LIMITS, type XcuraConfig } from "@/lib/config/schema";
import { checkDbReadiness } from "@/lib/db/client";
import type { DbClient, DbTxClient } from "@/lib/db/types";
import { getLocalDay } from "@/lib/feed/calendar";
import { claimNewBriefJob } from "@/lib/pipeline/caps";
import { runDeterministicGate } from "@/lib/pipeline/gate";
import { buildBriefTupleKey, planEditorialBriefs } from "@/lib/pipeline/planner";
import { evaluateReviewVerdict } from "@/lib/pipeline/reviewer";
import { withdrawArticle } from "@/lib/pipeline/revisions";
import { PIPELINE_LIMITS, type JobStatus } from "@/lib/pipeline/types";
import { listProviderStates } from "@/lib/providers/state";
import type { EditorialBrief, ReviewVerdict, SourceEvidence } from "@/lib/providers/types";
import type { ArticleCategory, ArticleFormat, ArticlePayload } from "@/lib/schemas/article";
import { redactSensitiveData, redactString } from "@/lib/security/redact";
import { CURATED_SOURCE_CATALOG } from "@/lib/sources/catalog";
import { isSafeExternalUrl } from "@/lib/ui/sanitize";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const VALID_JOB_STATUSES: readonly JobStatus[] = [
  "queued",
  "leased",
  "researched",
  "drafted",
  "validating",
  "review_pending",
  "approved",
  "published",
  "retry_wait",
  "rejected",
  "quarantined",
];

export interface PipelinePauseState {
  generation_paused: boolean;
  reason: string | null;
  updated_by: string | null;
  updated_at: string | null;
}

export async function writeAdminAuditEvent(
  db: DbTxClient,
  action: string,
  actor: string,
  details: Record<string, unknown>,
  now: Date = new Date(),
): Promise<void> {
  await db.query(
    `INSERT INTO audit_events (action, actor, details, created_at)
     VALUES ($1, $2, $3::jsonb, $4)`,
    [action, actor, JSON.stringify(redactSensitiveData(details)), now.toISOString()],
  );
}

export async function getPipelinePauseState(db: DbClient): Promise<PipelinePauseState> {
  const res = await db.query<{
    paused: boolean;
    reason: string | null;
    updated_by: string | null;
    updated_at: string | null;
  }>(
    `SELECT paused, reason, updated_by, updated_at
     FROM pipeline_controls
     WHERE key = 'generation'`,
  );
  const row = res.rows[0];
  return {
    generation_paused: Boolean(row?.paused ?? false),
    reason: row?.reason ?? null,
    updated_by: row?.updated_by ?? null,
    updated_at: row?.updated_at ? new Date(row.updated_at).toISOString() : null,
  };
}

export const pauseRequestSchema = z
  .object({
    paused: z.boolean(),
    reason: z.string().max(300).nullable().optional(),
  })
  .strict();

export async function setPipelinePauseState(
  db: DbClient,
  rawBody: unknown,
  options: { actorUserId: string; requestId: string; now?: Date },
): Promise<PipelinePauseState> {
  const parsed = pauseRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    throw new ApiError(400, "VALIDATION_ERROR", "Invalid pause payload. Expected { paused: boolean, reason?: string }.", {
      issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    });
  }

  const now = options.now ?? new Date();
  const reason = parsed.data.reason?.trim() ? redactString(parsed.data.reason.trim()) : null;

  await db.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO pipeline_controls (key, paused, reason, updated_by, updated_at)
       VALUES ('generation', $1, $2, $3, $4)
       ON CONFLICT (key) DO UPDATE
         SET paused = EXCLUDED.paused,
             reason = EXCLUDED.reason,
             updated_by = EXCLUDED.updated_by,
             updated_at = EXCLUDED.updated_at`,
      [parsed.data.paused, reason, options.actorUserId, now.toISOString()],
    );

    await writeAdminAuditEvent(
      tx,
      parsed.data.paused ? "admin.pipeline.paused" : "admin.pipeline.resumed",
      options.actorUserId,
      {
        request_id: options.requestId,
        paused: parsed.data.paused,
        reason,
      },
      now,
    );
  });

  return {
    generation_paused: parsed.data.paused,
    reason,
    updated_by: options.actorUserId,
    updated_at: now.toISOString(),
  };
}

export async function getAdminHealthSnapshot(
  db: DbClient,
  config: XcuraConfig,
  options: { now?: Date } = {},
) {
  const now = options.now ?? new Date();
  const generationDay = getLocalDay(now, config.timezone);

  const [readiness, statsRes, categoryRes, domainRes, capRes, jobStatusRes, expiredRes, providers, pauseState] =
    await Promise.all([
      checkDbReadiness(db),
      db.query<{
        published_articles: string;
        draft_articles: string;
        archived_articles: string;
        withdrawn_articles: string;
        total_concepts: string;
        total_users: string;
      }>(
        `SELECT
           (SELECT COUNT(*)::text FROM articles WHERE status = 'published') AS published_articles,
           (SELECT COUNT(*)::text FROM articles WHERE status = 'draft') AS draft_articles,
           (SELECT COUNT(*)::text FROM articles WHERE status = 'archived') AS archived_articles,
           (SELECT COUNT(*)::text FROM articles WHERE status = 'withdrawn') AS withdrawn_articles,
           (SELECT COUNT(*)::text FROM concepts) AS total_concepts,
           (SELECT COUNT(*)::text FROM app_users) AS total_users`,
      ),
      db.query<{ category: ArticleCategory; cnt: string }>(
        `SELECT category, COUNT(*)::text AS cnt
         FROM articles
         WHERE status = 'published'
         GROUP BY category`,
      ),
      db.query<{ domain: string; cnt: string }>(
        `SELECT domain, COUNT(*)::text AS cnt
         FROM articles
         WHERE status = 'published'
         GROUP BY domain
         ORDER BY domain ASC`,
      ),
      db.query<{
        briefs_started: number;
        first_publications: number;
        revision_jobs_started: number;
      }>(
        `SELECT briefs_started, first_publications, revision_jobs_started
         FROM generation_days
         WHERE day = $1`,
        [generationDay],
      ),
      db.query<{ status: string; cnt: string }>(
        `SELECT status, COUNT(*)::text AS cnt
         FROM jobs
         GROUP BY status`,
      ),
      db.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM jobs
         WHERE status IN ('leased', 'researched', 'drafted', 'validating', 'review_pending', 'approved')
           AND lease_until IS NOT NULL
           AND lease_until <= $1`,
        [now.toISOString()],
      ),
      listProviderStates(db),
      getPipelinePauseState(db),
    ]);

  const stats = statsRes.rows[0];
  const publishedCount = Number(stats?.published_articles ?? 0);

  const byCategory: Record<ArticleCategory, number> = {
    cs_fundamentals: 0,
    cs_applied: 0,
    discovery: 0,
  };
  for (const row of categoryRes.rows) {
    byCategory[row.category] = Number(row.cnt);
  }

  const byDomain: Record<string, number> = {};
  for (const row of domainRes.rows) {
    byDomain[row.domain] = Number(row.cnt);
  }

  const capRow = capRes.rows[0];
  const jobCounts: Record<string, number> = {};
  for (const row of jobStatusRes.rows) {
    jobCounts[row.status] = Number(row.cnt);
  }

  return {
    status: readiness.ready ? ("ok" as const) : ("degraded" as const),
    db: { ready: readiness.ready, engine: readiness.engine },
    paused: pauseState,
    library: {
      published_articles: publishedCount,
      draft_articles: Number(stats?.draft_articles ?? 0),
      archived_articles: Number(stats?.archived_articles ?? 0),
      withdrawn_articles: Number(stats?.withdrawn_articles ?? 0),
      total_concepts: Number(stats?.total_concepts ?? 0),
      total_users: Number(stats?.total_users ?? 0),
    },
    reserve: {
      total_published: publishedCount,
      target: config.unseen_reserve_target,
      by_category: byCategory,
      by_domain: byDomain,
      daily_caps: {
        day: generationDay,
        timezone: config.timezone,
        briefs_started: Number(capRow?.briefs_started ?? 0),
        briefs_cap: Math.min(config.daily_new_briefs_max, HARD_LIMITS.MAX_DAILY_NEW_BRIEFS),
        first_publications: Number(capRow?.first_publications ?? 0),
        first_publications_cap: Math.min(
          config.daily_first_publications_max,
          HARD_LIMITS.MAX_DAILY_FIRST_PUBLICATIONS,
        ),
        revision_jobs_started: Number(capRow?.revision_jobs_started ?? 0),
        revision_jobs_cap: PIPELINE_LIMITS.MAX_DAILY_REVISION_JOBS,
      },
    },
    jobs_summary: {
      by_status: jobCounts,
      expired_leases: Number(expiredRes.rows[0]?.cnt ?? 0),
    },
    ai_providers: {
      status: providers.some((p) => p.status === "ready")
        ? ("probed_ready" as const)
        : ("offline_standalone" as const),
      paid_inference_enabled: false as const,
      paid_fallback: false as const,
      states: providers.map((p) => ({
        provider: p.provider,
        status: p.status,
        cooldown_until: p.cooldown_until,
        attempts_today: p.attempts_today,
        attempts_day: p.attempts_day,
        consecutive_failures: p.consecutive_failures,
        verified: p.capability_evidence?.verified === true,
        capability_evidence: p.capability_evidence ? redactSensitiveData(p.capability_evidence) : null,
        last_probe_at: p.last_probe_at,
        last_error: p.last_error ? redactString(p.last_error) : null,
      })),
    },
    quota_cost: {
      paid_inference_budget_usd: config.paid_inference_budget_usd,
      paid_fallback: config.paid_fallback,
      estimated_cost_usd: "unknown" as const,
      provider_quota_remaining: "unknown" as const,
      billing_telemetry_available: false as const,
      note: "Authoritative provider quota and cost telemetry are unavailable; reported explicitly as unknown rather than invented.",
    },
  };
}

export async function listAdminJobsAndArticles(
  db: DbClient,
  options: { status?: string | null; limit?: number } = {},
) {
  const limit = Math.max(1, Math.min(100, options.limit ?? 50));
  const statusFilter = options.status?.trim() || null;

  if (statusFilter && !VALID_JOB_STATUSES.includes(statusFilter as JobStatus)) {
    throw new ApiError(400, "VALIDATION_ERROR", `Invalid job status filter: ${statusFilter}`);
  }

  const jobsQuery = statusFilter
    ? db.query<{
        id: string;
        brief_key: string;
        status: string;
        job_kind: string;
        generation_day: string | null;
        brief: EditorialBrief;
        attempts: number;
        review_attempts: number;
        lease_until: string | null;
        fencing_token: string | number;
        available_at: string;
        article_id: string | null;
        last_error: string | null;
        created_at: string;
        updated_at: string;
      }>(
        `SELECT id, brief_key, status, job_kind, generation_day::text AS generation_day,
                brief, attempts, review_attempts, lease_until, fencing_token,
                available_at, article_id, last_error, created_at, updated_at
         FROM jobs
         WHERE status = $1
         ORDER BY updated_at DESC, created_at DESC
         LIMIT $2`,
        [statusFilter, limit],
      )
    : db.query<{
        id: string;
        brief_key: string;
        status: string;
        job_kind: string;
        generation_day: string | null;
        brief: EditorialBrief;
        attempts: number;
        review_attempts: number;
        lease_until: string | null;
        fencing_token: string | number;
        available_at: string;
        article_id: string | null;
        last_error: string | null;
        created_at: string;
        updated_at: string;
      }>(
        `SELECT id, brief_key, status, job_kind, generation_day::text AS generation_day,
                brief, attempts, review_attempts, lease_until, fencing_token,
                available_at, article_id, last_error, created_at, updated_at
         FROM jobs
         ORDER BY updated_at DESC, created_at DESC
         LIMIT $1`,
        [limit],
      );

  const [jobsRes, articlesRes, auditRes] = await Promise.all([
    jobsQuery,
    db.query<{
      id: string;
      status: string;
      category: string;
      domain: string;
      concept_id: string | null;
      current_revision: string | null;
      withdrawal_reason: string | null;
      first_published_at: string | null;
      title: string | null;
      version: number | null;
      quality_score: string | number | null;
    }>(
      `SELECT a.id, a.status, a.category, a.domain, a.concept_id,
              a.current_revision, a.withdrawal_reason, a.first_published_at,
              r.payload->>'title' AS title, r.version, r.quality_score
       FROM articles a
       LEFT JOIN revisions r ON r.id = a.current_revision
       ORDER BY COALESCE(a.first_published_at, a.created_at) DESC
       LIMIT 50`,
    ),
    db.query<{
      id: string | number;
      action: string;
      actor: string;
      details: Record<string, unknown>;
      created_at: string;
    }>(
      `SELECT id, action, actor, details, created_at
       FROM audit_events
       ORDER BY id DESC
       LIMIT 25`,
    ),
  ]);

  return {
    jobs: jobsRes.rows.map((row) => ({
      id: row.id,
      brief_key: row.brief_key,
      status: row.status,
      job_kind: row.job_kind,
      generation_day: row.generation_day,
      category: row.brief?.category ?? null,
      domain: row.brief?.domain ?? null,
      primary_concept: row.brief?.primary_concept ?? null,
      format: row.brief?.format ?? null,
      attempts: Number(row.attempts),
      review_attempts: Number(row.review_attempts),
      lease_until: row.lease_until ? new Date(row.lease_until).toISOString() : null,
      fencing_token: Number(row.fencing_token),
      available_at: new Date(row.available_at).toISOString(),
      article_id: row.article_id,
      last_error: row.last_error ? redactString(row.last_error) : null,
      created_at: new Date(row.created_at).toISOString(),
      updated_at: new Date(row.updated_at).toISOString(),
    })),
    articles: articlesRes.rows.map((row) => ({
      id: row.id,
      status: row.status,
      category: row.category,
      domain: row.domain,
      concept_id: row.concept_id,
      current_revision: row.current_revision,
      title: row.title ?? "(untitled)",
      version: row.version !== null ? Number(row.version) : null,
      quality_score: row.quality_score !== null ? Number(row.quality_score) : null,
      withdrawal_reason: row.withdrawal_reason,
      first_published_at: row.first_published_at
        ? new Date(row.first_published_at).toISOString()
        : null,
    })),
    recent_audit_events: auditRes.rows.map((row) => ({
      id: Number(row.id),
      action: row.action,
      actor: row.actor,
      details: redactSensitiveData(row.details),
      created_at: new Date(row.created_at).toISOString(),
    })),
  };
}

export async function retryAdminJob(
  db: DbClient,
  options: { jobId: string; actorUserId: string; requestId: string; now?: Date },
) {
  if (!UUID_REGEX.test(options.jobId)) {
    throw new ApiError(400, "VALIDATION_ERROR", "Job ID must be a valid UUID.");
  }

  const now = options.now ?? new Date();

  return db.transaction(async (tx) => {
    const existingRes = await tx.query<{
      id: string;
      status: string;
      fencing_token: string | number;
      lease_until: string | null;
      attempts: number;
    }>(
      `SELECT id, status, fencing_token, lease_until, attempts
       FROM jobs
       WHERE id = $1
       FOR UPDATE`,
      [options.jobId],
    );

    const job = existingRes.rows[0];
    if (!job) {
      throw new ApiError(404, "NOT_FOUND", `Job not found: ${options.jobId}`);
    }

    if (job.status === "published") {
      throw new ApiError(409, "CONFLICT", "Cannot retry a job that is already published.");
    }

    const activeLease =
      job.lease_until !== null && new Date(job.lease_until).getTime() > now.getTime();
    if (
      activeLease &&
      ["leased", "researched", "drafted", "validating", "review_pending", "approved"].includes(
        job.status,
      )
    ) {
      throw new ApiError(
        409,
        "CONFLICT",
        "Job currently has an active worker lease; wait for lease expiry before retrying.",
      );
    }

    const nextToken = Number(job.fencing_token) + 1;
    await tx.query(
      `UPDATE jobs
       SET status = 'queued',
           available_at = $1,
           lease_until = NULL,
           last_error = NULL,
           fencing_token = $2,
           updated_at = $1
       WHERE id = $3`,
      [now.toISOString(), nextToken, options.jobId],
    );

    await tx.query(
      `INSERT INTO audit_events (action, actor, details, created_at)
       VALUES ('admin.job.retry', $1, $2::jsonb, $3)`,
      [
        options.actorUserId,
        JSON.stringify({
          request_id: options.requestId,
          job_id: options.jobId,
          previous_status: job.status,
          fencing_token: nextToken,
        }),
        now.toISOString(),
      ],
    );

    return {
      job_id: options.jobId,
      previous_status: job.status,
      status: "queued" as const,
      fencing_token: nextToken,
      available_at: now.toISOString(),
    };
  });
}

const manualSourceSchema = z
  .object({
    id: z.string().min(1).max(64).default("s1"),
    url: z
      .string()
      .url()
      .refine((v) => isSafeExternalUrl(v), { message: "Source URL must use https://" }),
    title: z.string().min(1).max(300),
    section: z.string().min(1).max(300).default("Overview"),
    evidence_id: z.string().min(1).max(128).optional(),
    excerpt: z.string().min(1).max(2000),
  })
  .strict();

const manualBriefDirectSchema = z
  .object({
    mode: z.literal("custom").optional(),
    category: z.enum(["cs_fundamentals", "cs_applied", "discovery"]),
    domain: z.string().min(1).max(80),
    primary_concept: z.string().min(1).max(120).nullable().optional(),
    related_concepts: z.array(z.string().min(1).max(120)).max(8).optional(),
    format: z
      .enum([
        "visual_explainer",
        "engineering_case_study",
        "code_intuition",
        "simulation",
        "interview_question",
        "comparison",
        "frontier_discovery",
        "puzzle",
      ])
      .optional(),
    difficulty: z.number().int().min(1).max(5).default(2),
    depth_level: z.number().int().min(1).max(5).default(2),
    learning_objectives: z.array(z.string().min(4).max(300)).min(1).max(5),
    angle: z.string().min(2).max(120).default("manual-operator-brief"),
    sources: z.array(manualSourceSchema).max(6).optional(),
  })
  .strict();

const manualBriefPlanNextSchema = z
  .object({
    mode: z.literal("plan_next"),
    count: z.number().int().min(1).max(HARD_LIMITS.MAX_DAILY_NEW_BRIEFS).default(1),
    allow_freshness_gap_override: z.boolean().optional(),
  })
  .strict();

export async function createManualBrief(
  db: DbClient,
  config: XcuraConfig,
  rawBody: unknown,
  options: { actorUserId: string; requestId: string; now?: Date },
) {
  const now = options.now ?? new Date();
  const generationDay = getLocalDay(now, config.timezone);
  const dailyCap = Math.min(config.daily_new_briefs_max, HARD_LIMITS.MAX_DAILY_NEW_BRIEFS);

  if (
    rawBody &&
    typeof rawBody === "object" &&
    (rawBody as { mode?: unknown }).mode === "plan_next"
  ) {
    const parsedPlan = manualBriefPlanNextSchema.safeParse(rawBody);
    if (!parsedPlan.success) {
      throw new ApiError(400, "VALIDATION_ERROR", "Invalid plan_next brief request.", {
        issues: parsedPlan.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
      });
    }

    const plan = await planEditorialBriefs(db, config, {
      now,
      maxBatchSize: parsedPlan.data.count,
      allowFreshnessGapOverride: parsedPlan.data.allow_freshness_gap_override ?? true,
    });

    if (plan.stoppedReason === "daily_cap_reached") {
      await writeAdminAuditEvent(
        db,
        "admin.brief.rejected",
        options.actorUserId,
        {
          request_id: options.requestId,
          mode: "plan_next",
          reason: "daily_brief_cap_reached",
          generation_day: generationDay,
        },
        now,
      );
      throw new ApiError(429, "RATE_LIMITED", "Daily 25/day new brief cap reached.", {
        generation_day: generationDay,
        daily_cap: dailyCap,
        retry_after_seconds: 3600,
      });
    }

    const created: Array<{ job_id: string; brief_key: string; domain: string; category: string }> = [];
    let briefsStartedToday = dailyCap - plan.remainingDailyCap;
    let hitDailyCap = false;

    for (const item of plan.planned) {
      const claim = await claimNewBriefJob(db, {
        briefKey: item.briefKey,
        brief: item.brief,
        generationDay,
        timezone: config.timezone,
        dailyCap,
      });
      briefsStartedToday = claim.briefsStartedToday;
      if (claim.granted && claim.jobId) {
        created.push({
          job_id: claim.jobId,
          brief_key: item.briefKey,
          domain: item.brief.domain,
          category: item.brief.category,
        });
      } else if (claim.reason === "daily_brief_cap_reached") {
        hitDailyCap = true;
        break;
      }
    }

    if (hitDailyCap && created.length === 0) {
      await writeAdminAuditEvent(
        db,
        "admin.brief.rejected",
        options.actorUserId,
        {
          request_id: options.requestId,
          mode: "plan_next",
          reason: "daily_brief_cap_reached",
          generation_day: generationDay,
        },
        now,
      );
      throw new ApiError(429, "RATE_LIMITED", "Daily 25/day new brief cap reached.", {
        generation_day: generationDay,
        daily_cap: dailyCap,
        retry_after_seconds: 3600,
      });
    }

    await writeAdminAuditEvent(
      db,
      "admin.brief.created",
      options.actorUserId,
      {
        request_id: options.requestId,
        mode: "plan_next",
        generation_day: generationDay,
        created_count: created.length,
        job_ids: created.map((c) => c.job_id),
        briefs_started_today: briefsStartedToday,
      },
      now,
    );

    return {
      mode: "plan_next" as const,
      generation_day: generationDay,
      created,
      briefs_started_today: briefsStartedToday,
      daily_cap: dailyCap,
    };
  }

  const parsed = manualBriefDirectSchema.safeParse(rawBody);
  if (!parsed.success) {
    throw new ApiError(400, "VALIDATION_ERROR", "Invalid manual brief payload.", {
      issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    });
  }

  const data = parsed.data;
  const primaryConcept = data.primary_concept ?? null;
  if (data.category !== "discovery") {
    if (!primaryConcept) {
      throw new ApiError(
        400,
        "VALIDATION_ERROR",
        "primary_concept is required for CS fundamentals and CS applied briefs.",
      );
    }
    const conceptRes = await db.query<{ id: string }>(
      `SELECT id FROM concepts WHERE id = $1`,
      [primaryConcept],
    );
    if (conceptRes.rows.length === 0) {
      throw new ApiError(
        400,
        "VALIDATION_ERROR",
        `Unknown primary_concept: ${primaryConcept}`,
      );
    }
  }

  const defaultRoot =
    data.category === "discovery"
      ? CURATED_SOURCE_CATALOG.find((c) => c.id === "arxiv") ?? CURATED_SOURCE_CATALOG[0]!
      : CURATED_SOURCE_CATALOG.find((c) => c.id === "ostep") ?? CURATED_SOURCE_CATALOG[0]!;

  const sources: SourceEvidence[] =
    data.sources && data.sources.length > 0
      ? data.sources.map((s, idx) => ({
          id: s.id || `s${idx + 1}`,
          url: s.url,
          title: s.title,
          section: s.section,
          evidence_id:
            s.evidence_id ??
            `ev-${crypto.createHash("sha256").update(`${s.url}|${s.excerpt}`).digest("hex").slice(0, 12)}`,
          excerpt: s.excerpt,
        }))
      : [
          {
            id: "s1",
            url: defaultRoot.baseUrl,
            title: defaultRoot.name,
            section: data.learning_objectives[0] ?? data.domain,
            evidence_id: `ev-${crypto
              .createHash("sha256")
              .update(`${defaultRoot.baseUrl}|${primaryConcept ?? data.domain}|${data.learning_objectives[0]}`)
              .digest("hex")
              .slice(0, 12)}`,
            excerpt: `Curated reference root (${defaultRoot.publisher}) for ${data.learning_objectives[0]}.`,
          },
        ];

  const briefKey = buildBriefTupleKey({
    conceptId: primaryConcept,
    objective: data.learning_objectives[0]!,
    depthLevel: data.depth_level,
    angle: data.angle,
  });

  const format: ArticleFormat =
    data.format ??
    (data.category === "discovery"
      ? "frontier_discovery"
      : data.category === "cs_fundamentals"
        ? "visual_explainer"
        : "engineering_case_study");

  const brief: EditorialBrief = {
    brief_id: `brief-${briefKey.slice(0, 12)}`,
    category: data.category,
    domain: data.domain,
    primary_concept: primaryConcept,
    related_concepts: data.related_concepts ?? [],
    format,
    difficulty: data.difficulty,
    depth_level: data.depth_level,
    learning_objectives: data.learning_objectives,
    angle: data.angle,
    sources,
  };

  const claim = await claimNewBriefJob(db, {
    briefKey,
    brief,
    generationDay,
    timezone: config.timezone,
    dailyCap,
  });

  if (!claim.granted) {
    await writeAdminAuditEvent(
      db,
      "admin.brief.rejected",
      options.actorUserId,
      {
        request_id: options.requestId,
        brief_key: briefKey,
        reason: claim.reason ?? "unknown",
        generation_day: generationDay,
      },
      now,
    );

    if (claim.reason === "daily_brief_cap_reached") {
      throw new ApiError(429, "RATE_LIMITED", "Daily 25/day new brief cap reached.", {
        generation_day: generationDay,
        briefs_started_today: claim.briefsStartedToday,
        daily_cap: claim.dailyCap,
        retry_after_seconds: 3600,
      });
    }

    throw new ApiError(409, "CONFLICT", "An identical brief_key already exists.", {
      brief_key: briefKey,
      existing_job_id: claim.jobId ?? null,
      existing_status: claim.status ?? null,
    });
  }

  await writeAdminAuditEvent(
    db,
    "admin.brief.created",
    options.actorUserId,
    {
      request_id: options.requestId,
      mode: "custom",
      job_id: claim.jobId,
      brief_key: briefKey,
      category: data.category,
      domain: data.domain,
      primary_concept: primaryConcept,
      generation_day: generationDay,
      briefs_started_today: claim.briefsStartedToday,
    },
    now,
  );

  return {
    mode: "custom" as const,
    job_id: claim.jobId!,
    brief_key: briefKey,
    status: "queued" as const,
    generation_day: generationDay,
    briefs_started_today: claim.briefsStartedToday,
    daily_cap: claim.dailyCap,
  };
}

export const withdrawArticleRequestSchema = z
  .object({
    action: z.enum(["withdraw", "revalidate"]).default("withdraw"),
    reason: z.string().min(3).max(500).optional(),
  })
  .strict();

export async function withdrawOrRevalidateAdminArticle(
  db: DbClient,
  rawBody: unknown,
  options: { articleId: string; actorUserId: string; requestId: string; now?: Date },
) {
  if (!UUID_REGEX.test(options.articleId)) {
    throw new ApiError(400, "VALIDATION_ERROR", "Article ID must be a valid UUID.");
  }

  const parsed = withdrawArticleRequestSchema.safeParse(rawBody ?? {});
  if (!parsed.success) {
    throw new ApiError(400, "VALIDATION_ERROR", "Invalid article withdraw/revalidate payload.", {
      issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    });
  }

  const now = options.now ?? new Date();
  if (parsed.data.action === "withdraw") {
    const reason = parsed.data.reason?.trim();
    if (!reason || reason.length < 3) {
      throw new ApiError(
        400,
        "VALIDATION_ERROR",
        "A withdrawal reason (at least 3 characters) is required.",
      );
    }

    try {
      const result = await withdrawArticle(db, {
        articleId: options.articleId,
        reason: redactString(reason),
        actor: options.actorUserId,
        now,
      });
      return {
        action: "withdraw" as const,
        article_id: result.articleId,
        previous_status: result.previousStatus,
        status: result.status,
        withdrawn_at: result.withdrawnAt,
      };
    } catch (err: unknown) {
      if (err instanceof Error && err.message.startsWith("Article not found:")) {
        throw new ApiError(404, "NOT_FOUND", err.message);
      }
      throw err;
    }
  }

  // action === "revalidate": run deterministic gate & review check on current revision
  const articleRes = await db.query<{
    id: string;
    status: string;
    current_revision: string | null;
    payload: ArticlePayload | null;
    author_provider: string | null;
    review: ReviewVerdict | null;
  }>(
    `SELECT a.id, a.status, a.current_revision, r.payload, r.author_provider, r.review
     FROM articles a
     LEFT JOIN revisions r ON r.id = a.current_revision
     WHERE a.id = $1`,
    [options.articleId],
  );
  const row = articleRes.rows[0];
  if (!row) {
    throw new ApiError(404, "NOT_FOUND", `Article not found: ${options.articleId}`);
  }
  if (!row.current_revision || !row.payload) {
    throw new ApiError(409, "CONFLICT", "Article has no current revision to revalidate.");
  }

  const [conceptsRes, sourcesRes] = await Promise.all([
    db.query<{ id: string }>("SELECT id FROM concepts"),
    db.query<{
      url: string;
      title: string;
      evidence: { evidence_id?: string; section?: string; excerpt?: string };
    }>(
      `SELECT s.url, s.title, s.evidence
       FROM revision_sources rs
       JOIN sources s ON s.id = rs.source_id
       WHERE rs.revision_id = $1`,
      [row.current_revision],
    ),
  ]);

  const knownConceptIds = new Set(conceptsRes.rows.map((c) => c.id));
  const verifiedSources: SourceEvidence[] = sourcesRes.rows.map((s, idx) => ({
    id: `s${idx + 1}`,
    url: s.url,
    title: s.title,
    section: s.evidence?.section ?? s.title,
    evidence_id: s.evidence?.evidence_id ?? `ev-${idx + 1}`,
    excerpt: s.evidence?.excerpt ?? s.title,
  }));

  // If revision had inline sources without revision_sources rows (e.g. seeded fixtures), synthesize evidence from payload.sources for gate check
  const effectiveSources: SourceEvidence[] =
    verifiedSources.length > 0
      ? verifiedSources
      : (row.payload.sources ?? []).map((s) => ({
          id: s.id,
          url: s.url,
          title: s.title,
          section: s.section,
          evidence_id: s.evidence_id,
          excerpt: `${s.title} — ${s.section}`,
        }));

  const gate = runDeterministicGate(row.payload, {
    verifiedSources: effectiveSources,
    knownConceptIds,
    existingCorpus: [],
  });

  const hasStructuredReview =
    row.review !== null &&
    typeof row.review === "object" &&
    "scores" in row.review &&
    row.review.scores !== null &&
    typeof row.review.scores === "object" &&
    Array.isArray(row.review.hard_failures) &&
    Array.isArray(row.review.evidence_ids) &&
    typeof row.review.provider === "string";

  const reviewCheck =
    hasStructuredReview && row.author_provider
      ? evaluateReviewVerdict(row.review!, {
          authorProviderId: row.author_provider,
          verifiedSources: effectiveSources,
        })
      : null;

  await writeAdminAuditEvent(
    db,
    "admin.article.revalidated",
    options.actorUserId,
    {
      request_id: options.requestId,
      article_id: options.articleId,
      revision_id: row.current_revision,
      status: row.status,
      gate_passed: gate.passed,
      gate_error_count: gate.errors.length,
      review_approved: reviewCheck?.approved ?? null,
    },
    now,
  );

  return {
    action: "revalidate" as const,
    article_id: options.articleId,
    revision_id: row.current_revision,
    status: row.status,
    gate_passed: gate.passed,
    gate_errors: gate.errors,
    gate_warnings: gate.warnings,
    review_approved: reviewCheck?.approved ?? null,
    review_score: reviewCheck?.computedScore ?? null,
    review_reasons: reviewCheck?.reasons ?? [],
  };
}
