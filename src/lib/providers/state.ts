import type { EligibleProvider } from "@/lib/config/schema";
import type { DbClient } from "@/lib/db/types";
import { redactSensitiveData, redactString } from "@/lib/security/redact";
import {
  PROVIDER_LIMITS,
  type ProviderCapabilityEvidence,
  type ProviderOperatorConfig,
} from "./policy";

export type ProviderHealthStatus =
  | "ready"
  | "disabled"
  | "cooldown"
  | "auth_failed"
  | "billing_blocked"
  | "unverified";

export interface ProviderStateRecord {
  provider: EligibleProvider;
  status: ProviderHealthStatus;
  cooldown_until: string | null;
  capability_evidence: ProviderCapabilityEvidence | null;
  consecutive_failures: number;
  attempts_today: number;
  attempts_day: string | null;
  last_error: string | null;
  last_probe_at: string | null;
  updated_at: string;
}

export interface ProviderEligibilityResult {
  eligible: boolean;
  reasonCode: string;
  retryAfterSeconds?: number;
  attemptsToday: number;
  dailyAttemptCap: number;
}

export interface ProviderAttemptClaimResult extends ProviderEligibilityResult {
  claimed: boolean;
}

export type ProviderFailureKind =
  | "auth_failure"
  | "rate_limit"
  | "billing_ambiguity"
  | "transient";

export interface ProviderFailureInput {
  kind: ProviderFailureKind;
  message: string;
  retryAfterSeconds?: number;
}

function toIsoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
}

function sanitizeProviderRow(row: Record<string, unknown>): ProviderStateRecord {
  const evidence = row.capability_evidence
    ? (redactSensitiveData(row.capability_evidence) as ProviderCapabilityEvidence)
    : null;
  const lastError =
    typeof row.last_error === "string" ? redactString(row.last_error).slice(0, 240) : null;

  return {
    provider: row.provider as EligibleProvider,
    status: (row.status as ProviderHealthStatus) ?? "unverified",
    cooldown_until: toIsoOrNull(row.cooldown_until),
    capability_evidence: evidence,
    consecutive_failures: Number(row.consecutive_failures ?? 0),
    attempts_today: Number(row.attempts_today ?? 0),
    attempts_day: row.attempts_day ? String(row.attempts_day).slice(0, 10) : null,
    last_error: lastError,
    last_probe_at: toIsoOrNull(row.last_probe_at),
    updated_at: toIsoOrNull(row.updated_at) ?? new Date().toISOString(),
  };
}

export async function getProviderState(
  db: DbClient,
  provider: EligibleProvider,
): Promise<ProviderStateRecord | null> {
  const res = await db.query<Record<string, unknown>>(
    `SELECT provider, status, cooldown_until, capability_evidence,
            consecutive_failures, attempts_today, attempts_day::text AS attempts_day,
            last_error, last_probe_at, updated_at
     FROM provider_state
     WHERE provider = $1`,
    [provider],
  );
  const row = res.rows[0];
  return row ? sanitizeProviderRow(row) : null;
}

export async function listProviderStates(db: DbClient): Promise<ProviderStateRecord[]> {
  const res = await db.query<Record<string, unknown>>(
    `SELECT provider, status, cooldown_until, capability_evidence,
            consecutive_failures, attempts_today, attempts_day::text AS attempts_day,
            last_error, last_probe_at, updated_at
     FROM provider_state
     ORDER BY provider ASC`,
  );
  return res.rows.map(sanitizeProviderRow);
}

function checkStaticOperatorConfig(
  provider: EligibleProvider,
  operatorConfig: ProviderOperatorConfig,
  effectiveCap: number,
): ProviderEligibilityResult | null {
  if ((operatorConfig as { paidFallback?: unknown }).paidFallback !== false) {
    return {
      eligible: false,
      reasonCode: "PAID_FALLBACK_FORBIDDEN",
      attemptsToday: 0,
      dailyAttemptCap: effectiveCap,
    };
  }

  if (!operatorConfig.enabled) {
    return {
      eligible: false,
      reasonCode: "OPERATOR_DISABLED",
      attemptsToday: 0,
      dailyAttemptCap: effectiveCap,
    };
  }

  if (provider === "gemini_free_api" && operatorConfig.billingStatus !== "free_only_verified") {
    return {
      eligible: false,
      reasonCode: "GEMINI_BILLING_AMBIGUOUS_OR_ENABLED",
      attemptsToday: 0,
      dailyAttemptCap: effectiveCap,
    };
  }

  return null;
}

function evaluateProviderStateEligibility(
  provider: EligibleProvider,
  state: ProviderStateRecord | null,
  effectiveCap: number,
  generationDay: string,
  now: Date,
): ProviderEligibilityResult {
  if (!state) {
    return {
      eligible: false,
      reasonCode: "PROVIDER_UNVERIFIED_FAIL_CLOSED",
      attemptsToday: 0,
      dailyAttemptCap: effectiveCap,
    };
  }

  const attemptsToday = state.attempts_day === generationDay ? state.attempts_today : 0;

  if (state.status === "auth_failed") {
    return {
      eligible: false,
      reasonCode: "PROVIDER_AUTH_FAILED",
      attemptsToday,
      dailyAttemptCap: effectiveCap,
    };
  }

  if (state.status === "billing_blocked") {
    return {
      eligible: false,
      reasonCode: "GEMINI_BILLING_AMBIGUOUS_OR_ENABLED",
      attemptsToday,
      dailyAttemptCap: effectiveCap,
    };
  }

  if (state.status === "disabled" || state.status === "unverified") {
    return {
      eligible: false,
      reasonCode: "PROVIDER_DISABLED",
      attemptsToday,
      dailyAttemptCap: effectiveCap,
    };
  }

  const evidence = state.capability_evidence;
  if (!evidence || evidence.verified !== true) {
    return {
      eligible: false,
      reasonCode: "PROVIDER_UNVERIFIED_FAIL_CLOSED",
      attemptsToday,
      dailyAttemptCap: effectiveCap,
    };
  }

  if (
    provider === "gemini_free_api" &&
    (evidence.billing_disabled !== true || evidence.free_tier_only !== true)
  ) {
    return {
      eligible: false,
      reasonCode: "GEMINI_BILLING_AMBIGUOUS_OR_ENABLED",
      attemptsToday,
      dailyAttemptCap: effectiveCap,
    };
  }

  if (state.status === "cooldown") {
    const cooldownMs = state.cooldown_until ? new Date(state.cooldown_until).getTime() : NaN;
    if (!Number.isFinite(cooldownMs)) {
      return {
        eligible: false,
        reasonCode: "PROVIDER_IN_COOLDOWN",
        attemptsToday,
        dailyAttemptCap: effectiveCap,
      };
    }
    if (cooldownMs > now.getTime()) {
      const retryAfterSeconds = Math.max(1, Math.ceil((cooldownMs - now.getTime()) / 1000));
      return {
        eligible: false,
        reasonCode: "PROVIDER_IN_COOLDOWN",
        retryAfterSeconds,
        attemptsToday,
        dailyAttemptCap: effectiveCap,
      };
    }
  } else if (state.cooldown_until) {
    const cooldownMs = new Date(state.cooldown_until).getTime();
    if (Number.isFinite(cooldownMs) && cooldownMs > now.getTime()) {
      const retryAfterSeconds = Math.max(1, Math.ceil((cooldownMs - now.getTime()) / 1000));
      return {
        eligible: false,
        reasonCode: "PROVIDER_IN_COOLDOWN",
        retryAfterSeconds,
        attemptsToday,
        dailyAttemptCap: effectiveCap,
      };
    }
  }

  if (attemptsToday >= effectiveCap) {
    return {
      eligible: false,
      reasonCode: "PROVIDER_DAILY_ATTEMPT_CAP_REACHED",
      attemptsToday,
      dailyAttemptCap: effectiveCap,
    };
  }

  return {
    eligible: true,
    reasonCode: "ELIGIBLE",
    attemptsToday,
    dailyAttemptCap: effectiveCap,
  };
}

export async function checkProviderEligibility(
  db: DbClient,
  provider: EligibleProvider,
  operatorConfig: ProviderOperatorConfig,
  options: {
    generationDay: string;
    now?: Date;
  },
): Promise<ProviderEligibilityResult> {
  const now = options.now ?? new Date();
  const effectiveCap = Math.min(
    Math.max(1, operatorConfig.dailyAttemptCap),
    PROVIDER_LIMITS.MAX_DAILY_ATTEMPT_CAP,
  );

  const staticReject = checkStaticOperatorConfig(provider, operatorConfig, effectiveCap);
  if (staticReject) {
    return staticReject;
  }

  const state = await getProviderState(db, provider);
  return evaluateProviderStateEligibility(provider, state, effectiveCap, options.generationDay, now);
}

/**
 * Atomically checks provider eligibility and consumes one daily attempt slot
 * inside a transaction (`SELECT ... FOR UPDATE` + conditional `UPDATE ... WHERE`)
 * so concurrent workers cannot race past `dailyAttemptCap`.
 */
export async function claimProviderAttempt(
  db: DbClient,
  provider: EligibleProvider,
  operatorConfig: ProviderOperatorConfig,
  options: {
    generationDay: string;
    now?: Date;
  },
): Promise<ProviderAttemptClaimResult> {
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const effectiveCap = Math.min(
    Math.max(1, operatorConfig.dailyAttemptCap),
    PROVIDER_LIMITS.MAX_DAILY_ATTEMPT_CAP,
  );

  const staticReject = checkStaticOperatorConfig(provider, operatorConfig, effectiveCap);
  if (staticReject) {
    return { ...staticReject, claimed: false };
  }

  return db.transaction(async (tx) => {
    const lockedRes = await tx.query<Record<string, unknown>>(
      `SELECT provider, status, cooldown_until, capability_evidence,
              consecutive_failures, attempts_today, attempts_day::text AS attempts_day,
              last_error, last_probe_at, updated_at
       FROM provider_state
       WHERE provider = $1
       FOR UPDATE`,
      [provider],
    );
    const state = lockedRes.rows[0] ? sanitizeProviderRow(lockedRes.rows[0]) : null;
    const eligibility = evaluateProviderStateEligibility(
      provider,
      state,
      effectiveCap,
      options.generationDay,
      now,
    );
    if (!eligibility.eligible) {
      return { ...eligibility, claimed: false };
    }

    const updatedRes = await tx.query<{ attempts_today: number }>(
      `UPDATE provider_state
       SET attempts_today = CASE WHEN attempts_day = $2::date THEN attempts_today + 1 ELSE 1 END,
           attempts_day = $2::date,
           updated_at = $3
       WHERE provider = $1
         AND (CASE WHEN attempts_day = $2::date THEN attempts_today ELSE 0 END) < $4
       RETURNING attempts_today`,
      [provider, options.generationDay, nowIso, effectiveCap],
    );

    if (updatedRes.rows.length === 0) {
      return {
        eligible: false,
        claimed: false,
        reasonCode: "PROVIDER_DAILY_ATTEMPT_CAP_REACHED",
        attemptsToday: effectiveCap,
        dailyAttemptCap: effectiveCap,
      };
    }

    return {
      eligible: true,
      claimed: true,
      reasonCode: "ELIGIBLE",
      attemptsToday: Number(updatedRes.rows[0]?.attempts_today ?? eligibility.attemptsToday + 1),
      dailyAttemptCap: effectiveCap,
    };
  });
}

export async function recordProviderAttempt(
  db: DbClient,
  provider: EligibleProvider,
  options: { generationDay: string; now?: Date },
): Promise<{ attemptsToday: number }> {
  const nowIso = (options.now ?? new Date()).toISOString();
  const res = await db.query<{ attempts_today: number }>(
    `UPDATE provider_state
     SET attempts_today = CASE WHEN attempts_day = $2::date THEN attempts_today + 1 ELSE 1 END,
         attempts_day = $2::date,
         updated_at = $3
     WHERE provider = $1
     RETURNING attempts_today`,
    [provider, options.generationDay, nowIso],
  );
  return { attemptsToday: Number(res.rows[0]?.attempts_today ?? 1) };
}

export async function recordProviderSuccess(
  db: DbClient,
  provider: EligibleProvider,
  options: { now?: Date } = {},
): Promise<void> {
  const nowIso = (options.now ?? new Date()).toISOString();
  await db.query(
    `UPDATE provider_state
     SET status = 'ready',
         cooldown_until = NULL,
         consecutive_failures = 0,
         last_error = NULL,
         updated_at = $2
     WHERE provider = $1`,
    [provider, nowIso],
  );
}

/**
 * Persists provider failure outcomes with strict S03 redaction:
 * - auth_failure -> stops provider immediately (`auth_failed`) until re-probed
 * - billing_ambiguity -> disables provider immediately (`billing_blocked`)
 * - rate_limit -> respects Retry-After header/seconds with bounded cooldown
 * - transient -> increments consecutive failures; enters bounded cooldown after threshold
 */
export async function recordProviderFailure(
  db: DbClient,
  provider: EligibleProvider,
  failure: ProviderFailureInput,
  options: { now?: Date } = {},
): Promise<{ status: ProviderHealthStatus; cooldownUntil: string | null }> {
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const safeError = redactString(failure.message).replace(/\s+/g, " ").trim().slice(0, 240);

  if (failure.kind === "auth_failure") {
    await db.query(
      `INSERT INTO provider_state (
         provider, status, cooldown_until, consecutive_failures, last_error, updated_at
       )
       VALUES ($1, 'auth_failed', NULL, 1, $2, $3)
       ON CONFLICT (provider) DO UPDATE
       SET status = 'auth_failed',
           cooldown_until = NULL,
           consecutive_failures = provider_state.consecutive_failures + 1,
           last_error = EXCLUDED.last_error,
           updated_at = EXCLUDED.updated_at`,
      [provider, safeError, nowIso],
    );
    return { status: "auth_failed", cooldownUntil: null };
  }

  if (failure.kind === "billing_ambiguity") {
    await db.query(
      `INSERT INTO provider_state (
         provider, status, cooldown_until, consecutive_failures, last_error, updated_at
       )
       VALUES ($1, 'billing_blocked', NULL, 1, $2, $3)
       ON CONFLICT (provider) DO UPDATE
       SET status = 'billing_blocked',
           cooldown_until = NULL,
           consecutive_failures = provider_state.consecutive_failures + 1,
           last_error = EXCLUDED.last_error,
           updated_at = EXCLUDED.updated_at`,
      [provider, safeError, nowIso],
    );
    return { status: "billing_blocked", cooldownUntil: null };
  }

  if (failure.kind === "rate_limit") {
    if (
      typeof failure.retryAfterSeconds === "number" &&
      Number.isFinite(failure.retryAfterSeconds)
    ) {
      const boundedSeconds = Math.min(
        PROVIDER_LIMITS.MAX_COOLDOWN_SECONDS,
        Math.max(PROVIDER_LIMITS.MIN_COOLDOWN_SECONDS, Math.ceil(failure.retryAfterSeconds)),
      );
      const cooldownUntil = new Date(now.getTime() + boundedSeconds * 1000).toISOString();

      await db.query(
        `INSERT INTO provider_state (
           provider, status, cooldown_until, consecutive_failures, last_error, updated_at
         )
         VALUES ($1, 'cooldown', $2, 1, $3, $4)
         ON CONFLICT (provider) DO UPDATE
         SET status = 'cooldown',
             cooldown_until = EXCLUDED.cooldown_until,
             consecutive_failures = provider_state.consecutive_failures + 1,
             last_error = EXCLUDED.last_error,
             updated_at = EXCLUDED.updated_at`,
        [provider, cooldownUntil, safeError, nowIso],
      );
      return { status: "cooldown", cooldownUntil };
    }

    const initialCooldown = new Date(
      now.getTime() + PROVIDER_LIMITS.MIN_COOLDOWN_SECONDS * 1000,
    ).toISOString();
    const res = await db.query<{ status: ProviderHealthStatus; cooldown_until: unknown }>(
      `INSERT INTO provider_state (
         provider, status, cooldown_until, consecutive_failures, last_error, updated_at
       )
       VALUES ($1, 'cooldown', $2, 1, $3, $4)
       ON CONFLICT (provider) DO UPDATE
       SET status = 'cooldown',
           cooldown_until = $4::timestamptz + (
             interval '1 second' * LEAST(
               $6::integer,
               GREATEST(
                 $5::integer,
                 LEAST(
                   3600,
                   $5::integer * POWER(2, LEAST(6, provider_state.consecutive_failures))::integer
                 )
               )
             )
           ),
           consecutive_failures = provider_state.consecutive_failures + 1,
           last_error = EXCLUDED.last_error,
           updated_at = EXCLUDED.updated_at
       RETURNING status, cooldown_until`,
      [
        provider,
        initialCooldown,
        safeError,
        nowIso,
        PROVIDER_LIMITS.MIN_COOLDOWN_SECONDS,
        PROVIDER_LIMITS.MAX_COOLDOWN_SECONDS,
      ],
    );
    const row = res.rows[0];
    return {
      status: "cooldown",
      cooldownUntil: toIsoOrNull(row?.cooldown_until) ?? initialCooldown,
    };
  }

  // Transient failure: atomically increment consecutive_failures and enter bounded cooldown after threshold
  const res = await db.query<{ status: ProviderHealthStatus; cooldown_until: unknown }>(
    `INSERT INTO provider_state (
       provider, status, cooldown_until, consecutive_failures, last_error, updated_at
     )
     VALUES ($1, 'unverified', NULL, 1, $2, $3)
     ON CONFLICT (provider) DO UPDATE
     SET status = CASE
           WHEN provider_state.consecutive_failures + 1 >= $4::integer THEN 'cooldown'
           ELSE provider_state.status
         END,
         cooldown_until = CASE
           WHEN provider_state.consecutive_failures + 1 >= $4::integer THEN
             $3::timestamptz + (
               interval '1 second' * LEAST(
                 1800,
                 300 * POWER(
                   2,
                   LEAST(4, (provider_state.consecutive_failures + 1) - $4::integer)
                 )::integer
               )
             )
           ELSE provider_state.cooldown_until
         END,
         consecutive_failures = provider_state.consecutive_failures + 1,
         last_error = EXCLUDED.last_error,
         updated_at = EXCLUDED.updated_at
     RETURNING status, cooldown_until`,
    [provider, safeError, nowIso, PROVIDER_LIMITS.MAX_CONSECUTIVE_TRANSIENT_FAILURES],
  );
  const row = res.rows[0];
  return {
    status: row?.status ?? "unverified",
    cooldownUntil: toIsoOrNull(row?.cooldown_until),
  };
}

/**
 * Releases providers whose cooldown window has elapsed (only if capability evidence is verified).
 */
export async function releaseExpiredCooldowns(
  db: DbClient,
  options: { now?: Date } = {},
): Promise<EligibleProvider[]> {
  const nowIso = (options.now ?? new Date()).toISOString();
  const res = await db.query<{ provider: EligibleProvider }>(
    `UPDATE provider_state
     SET status = 'ready',
         cooldown_until = NULL,
         updated_at = $1
     WHERE status = 'cooldown'
       AND cooldown_until IS NOT NULL
       AND cooldown_until <= $1
       AND (capability_evidence->>'verified')::boolean = true
     RETURNING provider`,
    [nowIso],
  );
  return res.rows.map((r) => r.provider);
}
