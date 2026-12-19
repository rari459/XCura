import type { EligibleProvider } from "@/lib/config/schema";
import type { DbClient } from "@/lib/db/types";
import { redactSensitiveData, redactString } from "@/lib/security/redact";
import { ProviderUnavailableError } from "./types";

export type GeminiBillingStatus = "free_only_verified" | "billing_enabled" | "unknown";

export interface ProviderOperatorConfig {
  provider: EligibleProvider;
  enabled: boolean;
  paidFallback: false;
  dailyAttemptCap: number;
  billingStatus?: GeminiBillingStatus;
}

export type ProviderFleetConfig = Record<EligibleProvider, ProviderOperatorConfig>;

export const PROVIDER_LIMITS = {
  DEFAULT_DAILY_ATTEMPT_CAP: {
    codex_cli: 20,
    claude_code: 20,
    gemini_free_api: 25,
  } as const satisfies Record<EligibleProvider, number>,
  MAX_DAILY_ATTEMPT_CAP: 50,
  MIN_COOLDOWN_SECONDS: 60,
  MAX_COOLDOWN_SECONDS: 24 * 60 * 60,
  MAX_CONSECUTIVE_TRANSIENT_FAILURES: 3,
} as const;

export function createDefaultProviderFleetConfig(): ProviderFleetConfig {
  return {
    codex_cli: {
      provider: "codex_cli",
      enabled: false,
      paidFallback: false,
      dailyAttemptCap: PROVIDER_LIMITS.DEFAULT_DAILY_ATTEMPT_CAP.codex_cli,
    },
    claude_code: {
      provider: "claude_code",
      enabled: false,
      paidFallback: false,
      dailyAttemptCap: PROVIDER_LIMITS.DEFAULT_DAILY_ATTEMPT_CAP.claude_code,
    },
    gemini_free_api: {
      provider: "gemini_free_api",
      enabled: false,
      paidFallback: false,
      dailyAttemptCap: PROVIDER_LIMITS.DEFAULT_DAILY_ATTEMPT_CAP.gemini_free_api,
      billingStatus: "unknown",
    },
  };
}

export function isTestEnvironment(): boolean {
  return (
    process.env.VITEST === "true" ||
    process.env.NODE_ENV === "test" ||
    typeof process.env.VITEST_WORKER_ID === "string"
  );
}

/**
 * G03: Real outbound network/CLI transport is strictly blocked in tests and CI.
 * Tests must supply an explicit mock or simulated transport.
 */
export function assertOutboundTransportAllowed(
  provider: EligibleProvider | string,
  transportKind: "cli_exec" | "http_fetch",
  options: { isSimulatedTransport?: boolean } = {},
): void {
  if (options.isSimulatedTransport) {
    return;
  }
  if (isTestEnvironment()) {
    throw new ProviderUnavailableError(
      provider,
      "OUTBOUND_TRANSPORT_BLOCKED_IN_TEST",
      `Blocked real ${transportKind} outbound transport for provider "${provider}" in test environment.`,
    );
  }
}

export interface ProviderProbeResponse {
  available: boolean;
  authenticated: boolean;
  policyAllowed: boolean;
  /** Required for gemini_free_api: must be strictly false to pass fail-closed billing check */
  billingEnabled?: boolean | null;
  /** Required for gemini_free_api: must be strictly true to pass fail-closed free-tier check */
  freeTierOnly?: boolean | null;
  version?: string;
  details?: Record<string, unknown>;
  error?: string;
}

export interface ProviderProbeTransport {
  readonly isSimulated: boolean;
  probe(provider: EligibleProvider, config: ProviderOperatorConfig): Promise<ProviderProbeResponse>;
}

export interface ProviderCapabilityEvidence {
  verified: boolean;
  provider: EligibleProvider;
  probed_at: string;
  policy_allowed: boolean;
  authenticated: boolean;
  billing_disabled: boolean;
  free_tier_only: boolean;
  paid_fallback: false;
  version?: string;
  reason_code: string;
  details?: Record<string, unknown>;
}

export interface ProviderProbeOutcome {
  provider: EligibleProvider;
  status: "ready" | "disabled" | "auth_failed" | "billing_blocked";
  verified: boolean;
  reasonCode: string;
  evidence: ProviderCapabilityEvidence;
}

function sanitizeErrorSummary(message: string): string {
  // Redact secrets and truncate to avoid leaking prompt/article content (S03)
  return redactString(message).replace(/\s+/g, " ").trim().slice(0, 240);
}

/**
 * Runs a fail-closed capability probe for an eligible provider and persists redacted
 * capability evidence into `provider_state`.
 */
export async function runProviderCapabilityProbe(
  db: DbClient,
  provider: EligibleProvider,
  config: ProviderOperatorConfig,
  options: {
    transport?: ProviderProbeTransport;
    now?: Date;
  } = {},
): Promise<ProviderProbeOutcome> {
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();

  // Hard constraint: zero paid fallback
  if ((config as { paidFallback?: unknown }).paidFallback !== false) {
    const evidence: ProviderCapabilityEvidence = {
      verified: false,
      provider,
      probed_at: nowIso,
      policy_allowed: false,
      authenticated: false,
      billing_disabled: false,
      free_tier_only: false,
      paid_fallback: false,
      reason_code: "PAID_FALLBACK_FORBIDDEN",
    };
    await persistProbeState(db, provider, "disabled", evidence, "Paid fallback is strictly forbidden", nowIso);
    throw new ProviderUnavailableError(
      provider,
      "PAID_FALLBACK_FORBIDDEN",
      `Provider "${provider}" rejected: paid_fallback must be strictly false.`,
    );
  }

  // Fail closed when operator has not explicitly enabled the provider
  if (!config.enabled) {
    const evidence: ProviderCapabilityEvidence = {
      verified: false,
      provider,
      probed_at: nowIso,
      policy_allowed: false,
      authenticated: false,
      billing_disabled: provider !== "gemini_free_api",
      free_tier_only: provider !== "gemini_free_api",
      paid_fallback: false,
      reason_code: "OPERATOR_DISABLED",
    };
    await persistProbeState(db, provider, "disabled", evidence, null, nowIso);
    return {
      provider,
      status: "disabled",
      verified: false,
      reasonCode: "OPERATOR_DISABLED",
      evidence,
    };
  }

  // Gemini fail-closed pre-check before even probing transport
  if (provider === "gemini_free_api" && config.billingStatus !== "free_only_verified") {
    const evidence: ProviderCapabilityEvidence = {
      verified: false,
      provider,
      probed_at: nowIso,
      policy_allowed: false,
      authenticated: false,
      billing_disabled: false,
      free_tier_only: false,
      paid_fallback: false,
      reason_code: "GEMINI_BILLING_AMBIGUOUS_OR_ENABLED",
    };
    await persistProbeState(
      db,
      provider,
      "billing_blocked",
      evidence,
      "Gemini free-only billing status not verified; disabled fail-closed.",
      nowIso,
    );
    return {
      provider,
      status: "billing_blocked",
      verified: false,
      reasonCode: "GEMINI_BILLING_AMBIGUOUS_OR_ENABLED",
      evidence,
    };
  }

  if (!options.transport) {
    assertOutboundTransportAllowed(provider, provider === "gemini_free_api" ? "http_fetch" : "cli_exec", {
      isSimulatedTransport: false,
    });
    const evidence: ProviderCapabilityEvidence = {
      verified: false,
      provider,
      probed_at: nowIso,
      policy_allowed: false,
      authenticated: false,
      billing_disabled: provider !== "gemini_free_api",
      free_tier_only: provider !== "gemini_free_api",
      paid_fallback: false,
      reason_code: "NO_PROBE_TRANSPORT",
    };
    await persistProbeState(
      db,
      provider,
      "disabled",
      evidence,
      "No capability probe transport configured; failing closed.",
      nowIso,
    );
    return {
      provider,
      status: "disabled",
      verified: false,
      reasonCode: "NO_PROBE_TRANSPORT",
      evidence,
    };
  }

  if (!options.transport.isSimulated) {
    assertOutboundTransportAllowed(provider, provider === "gemini_free_api" ? "http_fetch" : "cli_exec", {
      isSimulatedTransport: false,
    });
  }

  let response: ProviderProbeResponse;
  try {
    response = await options.transport.probe(provider, config);
  } catch (err: unknown) {
    const rawMsg = err instanceof Error ? err.message : "Capability probe failed";
    const safeError = sanitizeErrorSummary(rawMsg);
    const evidence: ProviderCapabilityEvidence = {
      verified: false,
      provider,
      probed_at: nowIso,
      policy_allowed: false,
      authenticated: false,
      billing_disabled: false,
      free_tier_only: false,
      paid_fallback: false,
      reason_code: "PROBE_EXECUTION_FAILED",
    };
    await persistProbeState(db, provider, "disabled", evidence, safeError, nowIso);
    return {
      provider,
      status: "disabled",
      verified: false,
      reasonCode: "PROBE_EXECUTION_FAILED",
      evidence,
    };
  }

  const safeDetails = response.details
    ? (redactSensitiveData(response.details) as Record<string, unknown>)
    : undefined;

  // Gemini billing verification must be unambiguously free-only & billing-disabled
  if (provider === "gemini_free_api") {
    const billingUnambiguouslyDisabled =
      response.billingEnabled === false && response.freeTierOnly === true;
    if (!billingUnambiguouslyDisabled) {
      const evidence: ProviderCapabilityEvidence = {
        verified: false,
        provider,
        probed_at: nowIso,
        policy_allowed: false,
        authenticated: Boolean(response.authenticated),
        billing_disabled: false,
        free_tier_only: false,
        paid_fallback: false,
        version: response.version ? redactString(response.version) : undefined,
        reason_code: "GEMINI_BILLING_AMBIGUOUS_OR_ENABLED",
        details: safeDetails,
      };
      await persistProbeState(
        db,
        provider,
        "billing_blocked",
        evidence,
        "Gemini billing check failed or was ambiguous; disabled fail-closed.",
        nowIso,
      );
      return {
        provider,
        status: "billing_blocked",
        verified: false,
        reasonCode: "GEMINI_BILLING_AMBIGUOUS_OR_ENABLED",
        evidence,
      };
    }
  }

  if (!response.authenticated) {
    const safeError = sanitizeErrorSummary(response.error ?? "Provider authentication failed");
    const evidence: ProviderCapabilityEvidence = {
      verified: false,
      provider,
      probed_at: nowIso,
      policy_allowed: Boolean(response.policyAllowed),
      authenticated: false,
      billing_disabled: provider !== "gemini_free_api" || response.billingEnabled === false,
      free_tier_only: provider !== "gemini_free_api" || response.freeTierOnly === true,
      paid_fallback: false,
      version: response.version ? redactString(response.version) : undefined,
      reason_code: "PROVIDER_AUTH_FAILED",
      details: safeDetails,
    };
    await persistProbeState(db, provider, "auth_failed", evidence, safeError, nowIso);
    return {
      provider,
      status: "auth_failed",
      verified: false,
      reasonCode: "PROVIDER_AUTH_FAILED",
      evidence,
    };
  }

  if (!response.available || !response.policyAllowed) {
    const reasonCode = !response.policyAllowed ? "PROVIDER_POLICY_DENIED" : "PROVIDER_UNAVAILABLE";
    const safeError = sanitizeErrorSummary(response.error ?? `Provider unavailable (${reasonCode})`);
    const evidence: ProviderCapabilityEvidence = {
      verified: false,
      provider,
      probed_at: nowIso,
      policy_allowed: Boolean(response.policyAllowed),
      authenticated: true,
      billing_disabled: provider !== "gemini_free_api" || response.billingEnabled === false,
      free_tier_only: provider !== "gemini_free_api" || response.freeTierOnly === true,
      paid_fallback: false,
      version: response.version ? redactString(response.version) : undefined,
      reason_code: reasonCode,
      details: safeDetails,
    };
    await persistProbeState(db, provider, "disabled", evidence, safeError, nowIso);
    return {
      provider,
      status: "disabled",
      verified: false,
      reasonCode,
      evidence,
    };
  }

  const evidence: ProviderCapabilityEvidence = {
    verified: true,
    provider,
    probed_at: nowIso,
    policy_allowed: true,
    authenticated: true,
    billing_disabled: true,
    free_tier_only: true,
    paid_fallback: false,
    version: response.version ? redactString(response.version) : undefined,
    reason_code: "VERIFIED_READY",
    details: safeDetails,
  };

  await persistProbeState(db, provider, "ready", evidence, null, nowIso);
  return {
    provider,
    status: "ready",
    verified: true,
    reasonCode: "VERIFIED_READY",
    evidence,
  };
}

async function persistProbeState(
  db: DbClient,
  provider: EligibleProvider,
  status: "ready" | "disabled" | "auth_failed" | "billing_blocked",
  evidence: ProviderCapabilityEvidence,
  lastError: string | null,
  nowIso: string,
): Promise<void> {
  const safeEvidence = redactSensitiveData(evidence);
  const safeError = lastError ? sanitizeErrorSummary(lastError) : null;

  await db.query(
    `INSERT INTO provider_state (
       provider, status, cooldown_until, capability_evidence,
       consecutive_failures, last_error, last_probe_at, updated_at
     )
     VALUES ($1, $2, NULL, $3::jsonb, 0, $4, $5, $5)
     ON CONFLICT (provider) DO UPDATE
       SET status = EXCLUDED.status,
           cooldown_until = CASE WHEN EXCLUDED.status = 'ready' THEN NULL ELSE provider_state.cooldown_until END,
           capability_evidence = EXCLUDED.capability_evidence,
           consecutive_failures = CASE WHEN EXCLUDED.status = 'ready' THEN 0 ELSE provider_state.consecutive_failures END,
           last_error = EXCLUDED.last_error,
           last_probe_at = EXCLUDED.last_probe_at,
           updated_at = EXCLUDED.updated_at`,
    [provider, status, JSON.stringify(safeEvidence), safeError, nowIso],
  );
}
