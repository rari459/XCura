import path from "node:path";
import { fileURLToPath } from "node:url";

import { getPipelinePauseState } from "@/lib/admin/service";
import { loadConfig, type XcuraConfig } from "@/lib/config";
import type { EligibleProvider } from "@/lib/config/schema";
import { ensureDbReady } from "@/lib/db/bootstrap";
import { checkDbReadiness, createDbClient } from "@/lib/db/client";
import type { DbClient } from "@/lib/db/types";
import { planEditorialBriefs } from "@/lib/pipeline/planner";
import { runPipelineJob } from "@/lib/pipeline/runner";
import {
  CLI_PROVIDER_PRIORITY,
  createCliProviderTransport,
  createDefaultProviderFleetConfig,
  createMockProviderSuite,
  listProviderStates,
  RealProviderAdapter,
  selectAuthorProvider,
  selectIndependentReviewerProvider,
  type CliProviderTransportOptions,
  type GeminiBillingStatus,
  type ProviderExecutionTransport,
  type ProviderFleetConfig,
} from "@/lib/providers";
import { redactString } from "@/lib/security/redact";
import {
  claimNextRunnableJob,
  computeBoundedBackoffMs,
  scheduleJobRetryOrFail,
  StaleFencingTokenError,
  writeJobWithFencing,
} from "./lease";
import { runSchedulerCatchUp, type SchedulerCatchUpReport } from "./scheduler";

export interface WorkerCliOptions {
  once?: boolean;
  mock?: boolean;
  dryRun?: boolean;
  forceSchedule?: boolean;
  requirePostgres?: boolean;
  maxJobs?: number;
  now?: Date;
  db?: DbClient;
  config?: XcuraConfig;
  fleetConfig?: ProviderFleetConfig;
  providerTransport?: ProviderExecutionTransport;
  cliTransportOptions?: CliProviderTransportOptions;
}

/**
 * Resolves the execution transport for non-mock worker cycles.
 * Defaults to `CliProviderTransport` across the NeurOs 3-provider CLI pool
 * (`gemini_free_api -> codex_cli -> claude_code`) with G03 test guard & S03 env isolation.
 */
export function resolveWorkerProviderTransport(
  options: Pick<WorkerCliOptions, "providerTransport" | "cliTransportOptions"> = {},
): ProviderExecutionTransport {
  return options.providerTransport ?? createCliProviderTransport(options.cliTransportOptions);
}

/**
 * Resolves the static operator fleet configuration for CLI worker invocations.
 * Strictly fail-closed by default: when env vars are unset, all providers stay
 * `enabled: false`, `gemini_free_api.billingStatus` is `"unknown"`, and
 * `paidFallback` is immutably `false`.
 *
 * Explicit operator opt-in:
 * - `XCURA_ENABLED_PROVIDERS`: comma-separated subset of
 *   `gemini_free_api,codex_cli,claude_code` (unknown values are ignored).
 * - `XCURA_GEMINI_BILLING_STATUS`: strictly exact match `"free_only_verified"`
 *   unlocks Gemini's free-only billing check; `"billing_enabled"` maps to
 *   `"billing_enabled"`; any other value stays `"unknown"` (fail-closed).
 */
export function resolveWorkerFleetConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ProviderFleetConfig {
  const fleet = createDefaultProviderFleetConfig();
  const validProviders = new Set<EligibleProvider>(CLI_PROVIDER_PRIORITY);

  const rawEnabled = env.XCURA_ENABLED_PROVIDERS;
  if (typeof rawEnabled === "string" && rawEnabled.trim().length > 0) {
    for (const token of rawEnabled.split(",")) {
      const normalized = token.trim();
      if (validProviders.has(normalized as EligibleProvider)) {
        const provider = normalized as EligibleProvider;
        fleet[provider] = {
          ...fleet[provider],
          enabled: true,
          paidFallback: false,
        };
      }
    }
  }

  const rawBillingStatus = env.XCURA_GEMINI_BILLING_STATUS;
  const geminiBillingStatus: GeminiBillingStatus =
    rawBillingStatus === "free_only_verified"
      ? "free_only_verified"
      : rawBillingStatus === "billing_enabled"
        ? "billing_enabled"
        : "unknown";

  fleet.gemini_free_api = {
    ...fleet.gemini_free_api,
    billingStatus: geminiBillingStatus,
    paidFallback: false,
  };

  return fleet;
}

export interface WorkerRunSummary {
  status: "ok" | "degraded";
  mode: "mock" | "dry_run_mock" | "dry_run" | "real_fail_closed";
  paused: boolean;
  dbReady: boolean;
  dbEngine: string;
  curriculumCount: number;
  plannedBriefs: number;
  jobsProcessed: number;
  jobsPublished: number;
  jobsDeferredOrQuarantined: number;
  recoveredExpiredLeases: number;
  providersReady: number;
  paidInferenceBudgetUsd: 0;
  paidFallback: false;
  scheduler?: SchedulerCatchUpReport;
  errors: string[];
}

export function parseWorkerCliArgs(argv: readonly string[]): WorkerCliOptions {
  let once = false;
  let mock = false;
  let dryRun = false;
  let forceSchedule = false;
  let requirePostgres = false;
  let maxJobs = 3;

  for (const arg of argv) {
    if (arg === "--once") {
      once = true;
    } else if (arg === "--mock") {
      mock = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--force-schedule") {
      forceSchedule = true;
    } else if (arg === "--require-postgres") {
      requirePostgres = true;
    } else if (arg.startsWith("--max-jobs=")) {
      const parsed = Number(arg.slice("--max-jobs=".length));
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 25) {
        maxJobs = parsed;
      }
    }
  }

  const options: WorkerCliOptions = { mock, dryRun, forceSchedule, maxJobs };
  if (once) {
    options.once = true;
  }
  if (requirePostgres) {
    options.requirePostgres = true;
  }
  return options;
}

/**
 * Runs a single standalone worker cycle (compatible with `npm run worker:run`,
 * `npm run worker:run -- --once --mock --dry-run`, and `neuros.yaml`'s
 * `daily_content_pipeline` workflow with the NeurOs service off).
 *
 * - `--once`: explicitly executes a single bounded worker cycle and exits.
 * - `--dry-run`: checks DB readiness and previews editorial plan without mutating articles/caps.
 * - `--mock`: runs full catch-up + job processing deterministically using mock providers.
 * - `--require-postgres` (or `XCURA_REQUIRE_POSTGRES=true`): fails closed when `DATABASE_URL` is
 *   unset/empty or resolves to a non-PostgreSQL engine instead of falling back to ephemeral PGlite.
 * - default (no `--mock`): strictly fail-closed real providers (`$0` paid inference, `paid_fallback: false`).
 */
export async function runWorkerCycle(options: WorkerCliOptions = {}): Promise<WorkerRunSummary> {
  const requirePostgres =
    options.requirePostgres ??
    process.env.XCURA_REQUIRE_POSTGRES?.trim().toLowerCase() === "true";

  if (requirePostgres && !options.db && !process.env.DATABASE_URL?.trim()) {
    throw new Error(
      "DATABASE_URL is required when --require-postgres / XCURA_REQUIRE_POSTGRES is enabled (refusing to fall back to ephemeral PGlite).",
    );
  }

  const config = options.config ?? loadConfig();
  if (
    (config.paid_inference_budget_usd as number) !== 0 ||
    (config.paid_fallback as boolean) !== false
  ) {
    throw new Error(
      "Worker refused to run: paid_inference_budget_usd must be 0 and paid_fallback must be false.",
    );
  }
  const now = options.now ?? new Date();
  const ownsDb = !options.db;
  const db = options.db ?? createDbClient();
  const maxJobs = options.maxJobs ?? 3;
  const mock = options.mock ?? false;
  const dryRun = options.dryRun ?? false;
  const errors: string[] = [];

  try {
    if (requirePostgres && db.engine !== "postgres") {
      throw new Error(
        `PostgreSQL database engine is required when --require-postgres / XCURA_REQUIRE_POSTGRES is enabled (got "${db.engine}").`,
      );
    }

    await ensureDbReady(db, { seedIfEmpty: true });
    const readiness = await checkDbReadiness(db);
    const conceptCountRes = await db.query<{ cnt: string }>("SELECT COUNT(*)::text AS cnt FROM concepts");
    const curriculumCount = Number(conceptCountRes.rows[0]?.cnt ?? 0);
    const providerStates = await listProviderStates(db);
    const providersReady = providerStates.filter((p) => p.status === "ready").length;
    const pauseState = await getPipelinePauseState(db);

    if (dryRun) {
      const previewPlan = pauseState.generation_paused
        ? { planned: [] }
        : await planEditorialBriefs(db, config, {
            now,
            maxBatchSize: Math.max(1, maxJobs),
          });
      return {
        status: readiness.ready ? "ok" : "degraded",
        mode: mock ? "dry_run_mock" : "dry_run",
        paused: pauseState.generation_paused,
        dbReady: readiness.ready,
        dbEngine: readiness.engine,
        curriculumCount,
        plannedBriefs: previewPlan.planned.length,
        jobsProcessed: 0,
        jobsPublished: 0,
        jobsDeferredOrQuarantined: 0,
        recoveredExpiredLeases: 0,
        providersReady,
        paidInferenceBudgetUsd: config.paid_inference_budget_usd,
        paidFallback: config.paid_fallback,
        errors,
      };
    }

    if (pauseState.generation_paused) {
      return {
        status: readiness.ready ? "ok" : "degraded",
        mode: mock ? "mock" : "real_fail_closed",
        paused: true,
        dbReady: readiness.ready,
        dbEngine: readiness.engine,
        curriculumCount,
        plannedBriefs: 0,
        jobsProcessed: 0,
        jobsPublished: 0,
        jobsDeferredOrQuarantined: 0,
        recoveredExpiredLeases: 0,
        providersReady,
        paidInferenceBudgetUsd: config.paid_inference_budget_usd,
        paidFallback: config.paid_fallback,
        errors,
      };
    }

    let jobsProcessed = 0;
    let jobsPublished = 0;
    let jobsDeferredOrQuarantined = 0;
    let recoveredExpiredLeases = 0;
    let pausedMidCycle = false;

    const drainJobs = async (): Promise<Record<string, unknown>> => {
      const drainNow = options.now ?? new Date();
      const fleetConfig = options.fleetConfig ?? resolveWorkerFleetConfig();
      const mockSuite = mock ? createMockProviderSuite() : null;
      const providerTransport = mock ? null : resolveWorkerProviderTransport(options);
      const allowedProviders = CLI_PROVIDER_PRIORITY.filter((provider) =>
        config.providers.includes(provider),
      );

      for (let i = 0; i < maxJobs; i += 1) {
        const currentPause = await getPipelinePauseState(db);
        if (currentPause.generation_paused) {
          pausedMidCycle = true;
          break;
        }
        const claim = await claimNextRunnableJob(db, { now: drainNow });
        if (!claim.claimed || !claim.job) {
          break;
        }
        if (claim.recoveredExpiredLease) {
          recoveredExpiredLeases += 1;
        }

        const job = claim.job;
        try {
          if (mockSuite) {
            const outcome = await runPipelineJob(db, job.id, {
              author: mockSuite.author,
              reviewer: mockSuite.reviewer,
              timezone: config.timezone,
              dailyFirstPublicationsCap: config.daily_first_publications_max,
              now: drainNow,
              fencingToken: claim.fencingToken,
            });
            jobsProcessed += 1;
            if (outcome.status === "published") {
              jobsPublished += 1;
            } else if (outcome.status === "quarantined" || outcome.status === "retry_wait") {
              jobsDeferredOrQuarantined += 1;
            }
          } else {
            const authorChoice = await selectAuthorProvider(db, job.brief.category, fleetConfig, {
              timezone: config.timezone,
              now: drainNow,
              allowedProviders,
            });
            if (!authorChoice.selected) {
              const deferUntil = new Date(drainNow.getTime() + computeBoundedBackoffMs(0));
              await writeJobWithFencing(db, {
                jobId: job.id,
                fencingToken: claim.fencingToken!,
                status: "retry_wait",
                lastError: "No eligible verified provider available (fail-closed)",
                availableAt: deferUntil,
                clearLease: true,
                now: drainNow,
              });
              jobsDeferredOrQuarantined += 1;
              continue;
            }

            const effectiveAuthorProvider =
              job.artifact?.draft && job.artifact.author_provider
                ? job.artifact.author_provider
                : authorChoice.selected;

            const reviewerChoice = await selectIndependentReviewerProvider(
              db,
              effectiveAuthorProvider,
              job.brief.category,
              fleetConfig,
              {
                timezone: config.timezone,
                now: drainNow,
                allowedProviders,
              },
            );

            const authorAdapter = new RealProviderAdapter({
              db,
              provider: authorChoice.selected,
              operatorConfig: fleetConfig[authorChoice.selected],
              timezone: config.timezone,
              transport: providerTransport!,
              now: () => drainNow,
            });

            const reviewerProvider =
              reviewerChoice.selected && reviewerChoice.selected !== effectiveAuthorProvider
                ? reviewerChoice.selected
                : null;

            const reviewerAdapter = reviewerProvider
              ? new RealProviderAdapter({
                  db,
                  provider: reviewerProvider,
                  operatorConfig: fleetConfig[reviewerProvider],
                  timezone: config.timezone,
                  transport: providerTransport!,
                  now: () => drainNow,
                })
              : null;

            const outcome = await runPipelineJob(db, job.id, {
              author: authorAdapter,
              reviewer: reviewerAdapter,
              timezone: config.timezone,
              dailyFirstPublicationsCap: config.daily_first_publications_max,
              now: drainNow,
              fencingToken: claim.fencingToken,
            });
            jobsProcessed += 1;
            if (outcome.status === "published") {
              jobsPublished += 1;
            } else if (outcome.status === "quarantined" || outcome.status === "retry_wait") {
              jobsDeferredOrQuarantined += 1;
            }
          }
        } catch (err: unknown) {
          const safeError = redactString(
            err instanceof Error ? err.message : "Job execution failed",
          );
          errors.push(safeError);
          if (claim.fencingToken !== undefined) {
            try {
              await scheduleJobRetryOrFail(db, {
                jobId: job.id,
                fencingToken: claim.fencingToken,
                currentAttempts: job.attempts,
                errorMessage: safeError,
                now: drainNow,
              });
            } catch (retryErr: unknown) {
              if (!(retryErr instanceof StaleFencingTokenError)) {
                errors.push(
                  redactString(
                    retryErr instanceof Error ? retryErr.message : "Failed to schedule job retry",
                  ),
                );
              }
            }
          }
          jobsDeferredOrQuarantined += 1;
        }
      }

      return {
        jobs_processed: jobsProcessed,
        jobs_published: jobsPublished,
        jobs_deferred_or_quarantined: jobsDeferredOrQuarantined,
        recovered_expired_leases: recoveredExpiredLeases,
        paused: pausedMidCycle,
      };
    };

    const scheduler = await runSchedulerCatchUp(db, config, {
      now,
      forceRun: options.forceSchedule ?? mock,
      maxBatchSize: Math.max(1, maxJobs),
    });

    await drainJobs();

    const finalProviderStates = await listProviderStates(db);
    const finalProvidersReady = finalProviderStates.filter((p) => p.status === "ready").length;

    const plannerWindow = scheduler.windows.find((w) => w.jobName === "planner");
    const plannedBriefs = Number(plannerWindow?.summary.planned_count ?? 0);

    return {
      status: readiness.ready && errors.length === 0 ? "ok" : "degraded",
      mode: mock ? "mock" : "real_fail_closed",
      paused: pausedMidCycle,
      dbReady: readiness.ready,
      dbEngine: readiness.engine,
      curriculumCount,
      plannedBriefs,
      jobsProcessed,
      jobsPublished,
      jobsDeferredOrQuarantined,
      recoveredExpiredLeases,
      providersReady: finalProvidersReady,
      paidInferenceBudgetUsd: config.paid_inference_budget_usd,
      paidFallback: config.paid_fallback,
      scheduler,
      errors,
    };
  } finally {
    if (ownsDb) {
      await db.close();
    }
  }
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  const cliOptions = parseWorkerCliArgs(process.argv.slice(2));
  runWorkerCycle(cliOptions)
    .then((summary) => {
      process.stdout.write(JSON.stringify(summary) + "\n");
      if (summary.status !== "ok") {
        process.exitCode = 1;
      }
    })
    .catch((err: unknown) => {
      const message = redactString(err instanceof Error ? err.message : "Worker run failed");
      process.stderr.write(`Worker error: ${message}\n`);
      process.exitCode = 1;
    });
}
