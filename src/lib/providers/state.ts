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

  const state = await getProviderState(db, provider);
  if (!state) {
    return {
      eligible: false,
      reasonCode: "PROVIDER_UNVERIFIED_FAIL_CLOSED",
      attemptsToday: 0,
      dailyAttemptCap: effectiveCap,
    };
  }

  const attemptsToday = state.attempts_day === options.generationDay ? state.attempts_today : 0;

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

  const current = await getProviderState(db, provider);
  const nextFailures = (current?.consecutive_failures ?? 0) + 1;

  if (failure.kind === "auth_failure") {
    await db.query(
      `UPDATE provider_state
       SET status = 'auth_failed',
           cooldown_until = NULL,
           consecutive_failures = $2,
           last_error = $3,
           updated_at = $4
       WHERE provider = $1`,
      [provider, nextFailures, safeError, nowIso],
    );
    return { status: "auth_failed", cooldownUntil: null };
  }

  if (failure.kind === "billing_ambiguity") {
    await db.query(
      `UPDATE provider_state
       SET status = 'billing_blocked',
           cooldown_until = NULL,
           consecutive_failures = $2,
           last_error = $3,
           updated_at = $4
       WHERE provider = $1`,
      [provider, nextFailures, safeError, nowIso],
    );
    return { status: "billing_blocked", cooldownUntil: null };
  }

  if (failure.kind === "rate_limit") {
    const rawSeconds =
      typeof failure.retryAfterSeconds === "number" && Number.isFinite(failure.retryAfterSeconds)
        ? failure.retryAfterSeconds
        : Math.min(3600, PROVIDER_LIMITS.MIN_COOLDOWN_SECONDS * 2 ** Math.min(6, nextFailures - 1));
    const boundedSeconds = Math.min(
      PROVIDER_LIMITS.MAX_COOLDOWN_SECONDS,
      Math.max(PROVIDER_LIMITS.MIN_COOLDOWN_SECONDS, Math.ceil(rawSeconds)),
    );
    const cooldownUntil = new Date(now.getTime() + boundedSeconds * 1000).toISOString();

    await db.query(
      `UPDATE provider_state
       SET status = 'cooldown',
           cooldown_until = $2,
           consecutive_failures = $3,
           last_error = $4,
           updated_at = $5
       WHERE provider = $1`,
      [provider, cooldownUntil, nextFailures, safeError, nowIso],
    );
    return { status: "cooldown", cooldownUntil };
  }

  // Transient failure: enter bounded cooldown after consecutive threshold
  if (nextFailures >= PROVIDER_LIMITS.MAX_CONSECUTIVE_TRANSIENT_FAILURES) {
    const backoffSeconds = Math.min(
      30 * 60,
      300 * 2 ** Math.min(4, nextFailures - PROVIDER_LIMITS.MAX_CONSECUTIVE_TRANSIENT_FAILURES),
    );
    const cooldownUntil = new Date(now.getTime() + backoffSeconds * 1000).toISOString();
    await db.query(
      `UPDATE provider_state
       SET status = 'cooldown',
           cooldown_until = $2,
           consecutive_failures = $3,
           last_error = $4,
           updated_at = $5
       WHERE provider = $1`,
      [provider, cooldownUntil, nextFailures, safeError, nowIso],
    );
    return { status: "cooldown", cooldownUntil };
  }

  await db.query(
    `UPDATE provider_state
     SET consecutive_failures = $2,
         last_error = $3,
         updated_at = $4
     WHERE provider = $1`,
    [provider, nextFailures, safeError, nowIso],
  );
  return { status: current?.status ?? "ready", cooldownUntil: current?.cooldown_until ?? null };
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
