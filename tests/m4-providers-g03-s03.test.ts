import { afterEach, describe, expect, it } from "vitest";

import { GET as getAdminHealth } from "@/app/api/admin/health/route";
import { createSessionForUser, createUserAccount } from "@/lib/auth";
import { getDbClient, resetDbClient } from "@/lib/db";
import { ensureDbReady } from "@/lib/db/bootstrap";
import {
  checkProviderEligibility,
  claimProviderAttempt,
  createClaudeCodeAdapter,
  createCodexCliAdapter,
  createDefaultProviderFleetConfig,
  createGeminiFreeApiAdapter,
  createMockProviderSuite,
  getProviderState,
  ProviderTransportError,
  ProviderUnavailableError,
  recordProviderFailure,
  runProviderCapabilityProbe,
  selectAuthorProvider,
  selectIndependentReviewerProvider,
  selectResearchPlannerProvider,
  type ProviderExecutionTransport,
  type ProviderProbeTransport,
} from "@/lib/providers";
import { REDACTED_VALUE } from "@/lib/security/redact";

const TIMEZONE = "America/Los_Angeles";
const NOW = new Date("2026-12-20T18:00:00.000Z");

describe("M4 Provider Capability Probes, Fail-Closed Adapters, Routing & Redaction (G03, S03)", () => {
  afterEach(async () => {
    await resetDbClient();
  });

  it("G03: fails closed by default, forbids paid_fallback, and blocks real outbound transport in tests", async () => {
    await resetDbClient();
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });

    const fleet = createDefaultProviderFleetConfig();
    const unprobed = await checkProviderEligibility(db, "codex_cli", fleet.codex_cli, {
      generationDay: "2026-12-20",
      now: NOW,
    });
    expect(unprobed.eligible).toBe(false);
    expect(unprobed.reasonCode).toBe("OPERATOR_DISABLED");

    // Disabled operator config fails closed on probe
    const disabledProbe = await runProviderCapabilityProbe(db, "codex_cli", fleet.codex_cli, {
      now: NOW,
    });
    expect(disabledProbe.status).toBe("disabled");
    expect(disabledProbe.verified).toBe(false);

    // paidFallback !== false is strictly forbidden
    const illegalPaidConfig = {
      ...fleet.codex_cli,
      enabled: true,
      paidFallback: true as unknown as false,
    };
    await expect(
      runProviderCapabilityProbe(db, "codex_cli", illegalPaidConfig, { now: NOW }),
    ).rejects.toMatchObject({
      reasonCode: "PAID_FALLBACK_FORBIDDEN",
    });

    // Real (non-simulated) outbound probe transport is blocked in Vitest
    const enabledCodex = { ...fleet.codex_cli, enabled: true };
    const realProbeTransport: ProviderProbeTransport = {
      isSimulated: false,
      async probe() {
        return { available: true, authenticated: true, policyAllowed: true };
      },
    };
    await expect(
      runProviderCapabilityProbe(db, "codex_cli", enabledCodex, {
        transport: realProbeTransport,
        now: NOW,
      }),
    ).rejects.toMatchObject({
      reasonCode: "OUTBOUND_TRANSPORT_BLOCKED_IN_TEST",
    });

    // Omitting probe transport when enabled also blocks real outbound transport in Vitest
    await expect(
      runProviderCapabilityProbe(db, "codex_cli", enabledCodex, { now: NOW }),
    ).rejects.toMatchObject({
      reasonCode: "OUTBOUND_TRANSPORT_BLOCKED_IN_TEST",
    });
  });

  it("G03: Gemini adapter fails closed on billing ambiguity or billing-enabled responses", async () => {
    await resetDbClient();
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });

    const fleet = createDefaultProviderFleetConfig();

    // 1. Ambiguous operator config (billingStatus: "unknown") -> billing_blocked before transport
    const ambiguousProbe = await runProviderCapabilityProbe(
      db,
      "gemini_free_api",
      { ...fleet.gemini_free_api, enabled: true, billingStatus: "unknown" },
      { now: NOW },
    );
    expect(ambiguousProbe.status).toBe("billing_blocked");
    expect(ambiguousProbe.reasonCode).toBe("GEMINI_BILLING_AMBIGUOUS_OR_ENABLED");

    // 2. Operator claims free_only_verified, but probe reports billingEnabled: true -> billing_blocked
    const billingEnabledTransport: ProviderProbeTransport = {
      isSimulated: true,
      async probe() {
        return {
          available: true,
          authenticated: true,
          policyAllowed: true,
          billingEnabled: true,
          freeTierOnly: false,
        };
      },
    };
    const verifiedConfig = {
      ...fleet.gemini_free_api,
      enabled: true,
      billingStatus: "free_only_verified" as const,
    };
    const billingProbe = await runProviderCapabilityProbe(db, "gemini_free_api", verifiedConfig, {
      transport: billingEnabledTransport,
      now: NOW,
    });
    expect(billingProbe.status).toBe("billing_blocked");
    expect(billingProbe.verified).toBe(false);

    const elig = await checkProviderEligibility(db, "gemini_free_api", verifiedConfig, {
      generationDay: "2026-12-20",
      now: NOW,
    });
    expect(elig.eligible).toBe(false);
    expect(elig.reasonCode).toBe("GEMINI_BILLING_AMBIGUOUS_OR_ENABLED");

    // 3. Unambiguous free-only probe succeeds
    const freeOnlyTransport: ProviderProbeTransport = {
      isSimulated: true,
      async probe() {
        return {
          available: true,
          authenticated: true,
          policyAllowed: true,
          billingEnabled: false,
          freeTierOnly: true,
          version: "gemini-free-probe-1",
        };
      },
    };
    const readyProbe = await runProviderCapabilityProbe(db, "gemini_free_api", verifiedConfig, {
      transport: freeOnlyTransport,
      now: NOW,
    });
    expect(readyProbe.status).toBe("ready");
    expect(readyProbe.verified).toBe(true);
    expect(readyProbe.evidence.billing_disabled).toBe(true);
    expect(readyProbe.evidence.free_tier_only).toBe(true);
  });

  it("G03: enforces daily attempt caps, Retry-After cooldowns, auth failure halts, and blocks real execution transport", async () => {
    await resetDbClient();
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });

    const fleet = createDefaultProviderFleetConfig();
    const codexConfig = { ...fleet.codex_cli, enabled: true, dailyAttemptCap: 2 };
    const simProbe: ProviderProbeTransport = {
      isSimulated: true,
      async probe() {
        return { available: true, authenticated: true, policyAllowed: true, version: "codex-0.1" };
      },
    };
    const probeRes = await runProviderCapabilityProbe(db, "codex_cli", codexConfig, {
      transport: simProbe,
      now: NOW,
    });
    expect(probeRes.status).toBe("ready");

    const mockSuite = createMockProviderSuite();
    const brief = (await mockSuite.planner.planBriefs({
      available_brief_slots: 1,
      unseen_reserve_count: 0,
      unseen_reserve_target: 10,
      candidate_concepts: [
        {
          id: "cs.systems.cpu_caches",
          domain: "systems",
          title: "CPU Caches",
          classification: "fundamental",
        },
      ],
    }))[0]!;

    // Real (non-simulated) execution transport is blocked in tests
    const realExecTransport: ProviderExecutionTransport = {
      isSimulated: false,
      draftArticle: () => mockSuite.author.draftArticle(brief),
      reviewArticle: (_p, article, evidence) => mockSuite.reviewer.reviewArticle(article, evidence),
    };
    const blockedAdapter = createCodexCliAdapter({
      db,
      operatorConfig: codexConfig,
      timezone: TIMEZONE,
      transport: realExecTransport,
      now: () => NOW,
    });
    await expect(blockedAdapter.draftArticle(brief)).rejects.toMatchObject({
      reasonCode: "OUTBOUND_TRANSPORT_BLOCKED_IN_TEST",
    });

    // Simulated execution succeeds up to dailyAttemptCap = 2, then rejects
    const simExecTransport: ProviderExecutionTransport = {
      isSimulated: true,
      draftArticle: () => mockSuite.author.draftArticle(brief),
      reviewArticle: (_p, article, evidence) => mockSuite.reviewer.reviewArticle(article, evidence),
    };
    const adapter = createCodexCliAdapter({
      db,
      operatorConfig: codexConfig,
      timezone: TIMEZONE,
      transport: simExecTransport,
      now: () => NOW,
    });

    const draft1 = await adapter.draftArticle(brief);
    expect(draft1.primary_concept).toBe("cs.systems.cpu_caches");
    const draft2 = await adapter.draftArticle(brief);
    expect(draft2.primary_concept).toBe("cs.systems.cpu_caches");

    await expect(adapter.draftArticle(brief)).rejects.toMatchObject({
      reasonCode: "PROVIDER_DAILY_ATTEMPT_CAP_REACHED",
    });

    // Rate limit respects Retry-After cooldown
    const claudeConfig = { ...fleet.claude_code, enabled: true, dailyAttemptCap: 5 };
    await runProviderCapabilityProbe(db, "claude_code", claudeConfig, {
      transport: simProbe,
      now: NOW,
    });
    const rateLimitedAdapter = createClaudeCodeAdapter({
      db,
      operatorConfig: claudeConfig,
      timezone: TIMEZONE,
      transport: {
        isSimulated: true,
        async draftArticle() {
          throw new ProviderTransportError("rate_limit", "429 too many requests", 180);
        },
        async reviewArticle() {
          throw new ProviderTransportError("rate_limit", "429 too many requests", 180);
        },
      },
      now: () => NOW,
    });

    await expect(rateLimitedAdapter.draftArticle(brief)).rejects.toBeInstanceOf(
      ProviderUnavailableError,
    );
    const claudeState = await getProviderState(db, "claude_code");
    expect(claudeState?.status).toBe("cooldown");
    expect(claudeState?.cooldown_until).toBe(new Date(NOW.getTime() + 180_000).toISOString());

    const cooldownCheck = await checkProviderEligibility(db, "claude_code", claudeConfig, {
      generationDay: "2026-12-20",
      now: new Date(NOW.getTime() + 60_000),
    });
    expect(cooldownCheck.eligible).toBe(false);
    expect(cooldownCheck.reasonCode).toBe("PROVIDER_IN_COOLDOWN");
    expect(cooldownCheck.retryAfterSeconds).toBe(120);

    // Auth failure halts provider immediately until re-probed
    const geminiConfig = {
      ...fleet.gemini_free_api,
      enabled: true,
      billingStatus: "free_only_verified" as const,
    };
    await runProviderCapabilityProbe(db, "gemini_free_api", geminiConfig, {
      transport: {
        isSimulated: true,
        async probe() {
          return {
            available: true,
            authenticated: true,
            policyAllowed: true,
            billingEnabled: false,
            freeTierOnly: true,
          };
        },
      },
      now: NOW,
    });

    const authFailAdapter = createGeminiFreeApiAdapter({
      db,
      operatorConfig: geminiConfig,
      timezone: TIMEZONE,
      transport: {
        isSimulated: true,
        async draftArticle() {
          throw new ProviderTransportError("auth_failure", "401 unauthorized");
        },
        async reviewArticle() {
          throw new ProviderTransportError("auth_failure", "401 unauthorized");
        },
      },
      now: () => NOW,
    });

    await expect(authFailAdapter.draftArticle(brief)).rejects.toMatchObject({
      reasonCode: "PROVIDER_AUTH_FAILURE",
    });
    const geminiState = await getProviderState(db, "gemini_free_api");
    expect(geminiState?.status).toBe("auth_failed");

    const afterAuthFail = await checkProviderEligibility(db, "gemini_free_api", geminiConfig, {
      generationDay: "2026-12-20",
      now: new Date(NOW.getTime() + 3_600_000),
    });
    expect(afterAuthFail.eligible).toBe(false);
    expect(afterAuthFail.reasonCode).toBe("PROVIDER_AUTH_FAILED");
  });

  it("G03: routes Codex for CS, Claude for discovery, Gemini for research/planning, and enforces independent reviewer", async () => {
    await resetDbClient();
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });

    const fleet = createDefaultProviderFleetConfig();
    fleet.codex_cli.enabled = true;
    fleet.claude_code.enabled = true;
    fleet.gemini_free_api.enabled = true;
    fleet.gemini_free_api.billingStatus = "free_only_verified";

    const simProbe: ProviderProbeTransport = {
      isSimulated: true,
      async probe() {
        return {
          available: true,
          authenticated: true,
          policyAllowed: true,
          billingEnabled: false,
          freeTierOnly: true,
        };
      },
    };

    for (const p of ["codex_cli", "claude_code", "gemini_free_api"] as const) {
      await runProviderCapabilityProbe(db, p, fleet[p], { transport: simProbe, now: NOW });
    }

    const csChoice = await selectAuthorProvider(db, "cs_fundamentals", fleet, {
      timezone: TIMEZONE,
      now: NOW,
    });
    expect(csChoice.selected).toBe("codex_cli");

    const discoveryChoice = await selectAuthorProvider(db, "discovery", fleet, {
      timezone: TIMEZONE,
      now: NOW,
    });
    expect(discoveryChoice.selected).toBe("claude_code");

    const researchChoice = await selectResearchPlannerProvider(db, fleet, {
      timezone: TIMEZONE,
      now: NOW,
    });
    expect(researchChoice.selected).toBe("gemini_free_api");

    // Independent reviewer must strictly differ from author
    const reviewerForCodex = await selectIndependentReviewerProvider(
      db,
      "codex_cli",
      "cs_fundamentals",
      fleet,
      { timezone: TIMEZONE, now: NOW },
    );
    expect(reviewerForCodex.selected).toBe("claude_code");

    // When Codex enters cooldown, CS falls over to alternate eligible provider (Claude)
    await recordProviderFailure(
      db,
      "codex_cli",
      { kind: "rate_limit", message: "429", retryAfterSeconds: 300 },
      { now: NOW },
    );
    const csFallback = await selectAuthorProvider(db, "cs_fundamentals", fleet, {
      timezone: TIMEZONE,
      now: NOW,
    });
    expect(csFallback.selected).toBe("claude_code");

    // If only one provider remains eligible, independent reviewer returns null (defer/quarantine)
    fleet.gemini_free_api.enabled = false;
    const noIndependentReviewer = await selectIndependentReviewerProvider(
      db,
      "claude_code",
      "discovery",
      fleet,
      { timezone: TIMEZONE, now: NOW },
    );
    expect(noIndependentReviewer.selected).toBeNull();
  });

  it("S03: never persists or serializes provider credentials in provider_state or /api/admin/health", async () => {
    await resetDbClient();
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });

    const secretApiKey = "sk-proj-supersecret1234567890abcdef";
    const secretGeminiKey = "AIzaSyD9876543210abcdefghijklmnop";
    const secretBearer = "Bearer topsecret_token_value_9999";

    const fleet = createDefaultProviderFleetConfig();
    fleet.codex_cli.enabled = true;

    await runProviderCapabilityProbe(db, "codex_cli", fleet.codex_cli, {
      transport: {
        isSimulated: true,
        async probe() {
          return {
            available: false,
            authenticated: false,
            policyAllowed: true,
            error: `Auth failed with ${secretApiKey} and ${secretBearer} and ${secretGeminiKey}`,
            details: {
              api_key: secretApiKey,
              authorization: secretBearer,
              note: `leaked ${secretGeminiKey}`,
            },
          };
        },
      },
      now: NOW,
    });

    const state = await getProviderState(db, "codex_cli");
    const serializedState = JSON.stringify(state);
    expect(serializedState).not.toContain(secretApiKey);
    expect(serializedState).not.toContain(secretGeminiKey);
    expect(serializedState).not.toContain(secretBearer);
    expect(serializedState).toContain(REDACTED_VALUE);

    // Owner calls GET /api/admin/health and confirms no credentials leak in API response
    const owner = await createUserAccount(db, {
      email: "owner-s03@example.com",
      password: "OwnerPassword123!",
      role: "owner",
    });
    const session = await createSessionForUser(db, owner.id);
    const res = await getAdminHealth(
      new Request("http://127.0.0.1/api/admin/health", {
        headers: { cookie: `xcura_session=${session.token}` },
      }),
    );
    expect(res.status).toBe(200);
    const bodyText = await res.text();
    expect(bodyText).not.toContain(secretApiKey);
    expect(bodyText).not.toContain(secretGeminiKey);
    expect(bodyText).not.toContain(secretBearer);
    const body = JSON.parse(bodyText);
    expect(body.ai_providers.paid_inference_enabled).toBe(false);
    expect(body.ai_providers.paid_fallback).toBe(false);
    expect(body.ai_providers.states.length).toBeGreaterThanOrEqual(1);
  });

  it("M4 hardening: atomically enforces daily attempt cap under concurrent claims and upserts provider failures", async () => {
    await resetDbClient();
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });

    const fleet = createDefaultProviderFleetConfig();
    const codexConfig = { ...fleet.codex_cli, enabled: true, dailyAttemptCap: 2 };

    await runProviderCapabilityProbe(db, "codex_cli", codexConfig, {
      transport: {
        isSimulated: true,
        async probe() {
          return { available: true, authenticated: true, policyAllowed: true };
        },
      },
      now: NOW,
    });

    // 5 concurrent attempt claims against dailyAttemptCap = 2 -> exactly 2 succeed
    const claimResults = await Promise.all(
      Array.from({ length: 5 }, () =>
        claimProviderAttempt(db, "codex_cli", codexConfig, {
          generationDay: "2026-12-20",
          now: NOW,
        }),
      ),
    );
    const granted = claimResults.filter((r) => r.claimed);
    const rejected = claimResults.filter((r) => !r.claimed);
    expect(granted.length).toBe(2);
    expect(rejected.length).toBe(3);
    expect(rejected.every((r) => r.reasonCode === "PROVIDER_DAILY_ATTEMPT_CAP_REACHED")).toBe(true);

    const codexState = await getProviderState(db, "codex_cli");
    expect(codexState?.attempts_today).toBe(2);

    // recordProviderFailure upserts cleanly when no provider_state row exists yet
    const beforeMissing = await getProviderState(db, "claude_code");
    expect(beforeMissing).toBeNull();

    const firstFail = await recordProviderFailure(
      db,
      "claude_code",
      { kind: "transient", message: "initial timeout" },
      { now: NOW },
    );
    expect(firstFail.status).toBe("unverified");
    expect(firstFail.cooldownUntil).toBeNull();

    // Concurrent transient failures increment consecutive_failures atomically without lost updates
    await Promise.all([
      recordProviderFailure(db, "claude_code", { kind: "transient", message: "timeout 2" }, { now: NOW }),
      recordProviderFailure(db, "claude_code", { kind: "transient", message: "timeout 3" }, { now: NOW }),
      recordProviderFailure(db, "claude_code", { kind: "transient", message: "timeout 4" }, { now: NOW }),
    ]);

    const claudeAfter = await getProviderState(db, "claude_code");
    expect(claudeAfter?.consecutive_failures).toBe(4);
    expect(claudeAfter?.status).toBe("cooldown");
    expect(claudeAfter?.cooldown_until).not.toBeNull();

    // Rate limit without explicit Retry-After upserts on missing row too
    const geminiRateLimit = await recordProviderFailure(
      db,
      "gemini_free_api",
      { kind: "rate_limit", message: "429 quota" },
      { now: NOW },
    );
    expect(geminiRateLimit.status).toBe("cooldown");
    expect(geminiRateLimit.cooldownUntil).not.toBeNull();
    const geminiState = await getProviderState(db, "gemini_free_api");
    expect(geminiState?.consecutive_failures).toBe(1);
    expect(geminiState?.status).toBe("cooldown");
  });
});
