import type { EligibleProvider } from "@/lib/config/schema";
import type { DbClient } from "@/lib/db/types";
import { getLocalDay } from "@/lib/feed/calendar";
import { validateArticlePayload, type ArticlePayload } from "@/lib/schemas/article";
import { redactString } from "@/lib/security/redact";
import {
  assertOutboundTransportAllowed,
  type ProviderOperatorConfig,
} from "./policy";
import {
  checkProviderEligibility,
  claimProviderAttempt,
  recordProviderFailure,
  recordProviderSuccess,
  type ProviderFailureKind,
} from "./state";
import {
  ProviderUnavailableError,
  type AuthorProvider,
  type EditorialBrief,
  type ReviewerProvider,
  type ReviewVerdict,
  type SourceEvidence,
} from "./types";

export class ProviderTransportError extends Error {
  public readonly kind: ProviderFailureKind;
  public readonly retryAfterSeconds?: number;

  constructor(kind: ProviderFailureKind, message: string, retryAfterSeconds?: number) {
    super(redactString(message));
    this.name = "ProviderTransportError";
    this.kind = kind;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface ProviderExecutionTransport {
  readonly isSimulated: boolean;
  draftArticle(provider: EligibleProvider, brief: EditorialBrief): Promise<ArticlePayload>;
  reviewArticle(
    provider: EligibleProvider,
    article: ArticlePayload,
    evidence: readonly SourceEvidence[],
  ): Promise<ReviewVerdict>;
}

export interface RealProviderAdapterOptions {
  db: DbClient;
  provider: EligibleProvider;
  operatorConfig: ProviderOperatorConfig;
  timezone: string;
  transport?: ProviderExecutionTransport;
  now?: () => Date;
}

function classifyTransportError(err: unknown): {
  kind: ProviderFailureKind;
  message: string;
  retryAfterSeconds?: number;
} {
  if (err instanceof ProviderTransportError) {
    return {
      kind: err.kind,
      message: err.message,
      retryAfterSeconds: err.retryAfterSeconds,
    };
  }

  const raw = err instanceof Error ? err.message : "Provider execution failed";
  const lower = raw.toLowerCase();

  if (
    lower.includes("401") ||
    lower.includes("403") ||
    lower.includes("unauthorized") ||
    lower.includes("invalid api key") ||
    lower.includes("auth")
  ) {
    return { kind: "auth_failure", message: "Provider authentication error" };
  }

  if (
    lower.includes("billing") ||
    lower.includes("paid tier") ||
    lower.includes("payment required")
  ) {
    return { kind: "billing_ambiguity", message: "Provider billing check failed" };
  }

  if (lower.includes("429") || lower.includes("rate limit") || lower.includes("quota")) {
    const match = raw.match(/retry[-_ ]?after[:=\s]+(\d+)/i);
    const retryAfterSeconds = match ? Number(match[1]) : undefined;
    return {
      kind: "rate_limit",
      message: "Provider rate limited",
      retryAfterSeconds:
        typeof retryAfterSeconds === "number" && Number.isFinite(retryAfterSeconds)
          ? retryAfterSeconds
          : undefined,
    };
  }

  return { kind: "transient", message: "Provider execution failed" };
}

/**
 * Offline authoring & reviewing adapter for `codex_cli`, `claude_code`, and `gemini_free_api`.
 * Strictly fail-closed:
 * - Requires operatorConfig.enabled === true and paidFallback === false
 * - Requires verified capability probe persisted in `provider_state`
 * - Enforces Gemini free-only / billing-disabled verification
 * - Enforces per-provider daily attempt caps, Retry-After cooldowns, and auth-failure halts
 * - Blocks real outbound transport in test/CI environments (G03)
 * - Redacts all errors & credentials (S03)
 */
export class RealProviderAdapter implements AuthorProvider, ReviewerProvider {
  public readonly id: EligibleProvider;
  public readonly isMock = false;

  private readonly db: DbClient;
  private readonly operatorConfig: ProviderOperatorConfig;
  private readonly timezone: string;
  private readonly transport?: ProviderExecutionTransport;
  private readonly nowFn: () => Date;

  constructor(options: RealProviderAdapterOptions) {
    this.id = options.provider;
    this.db = options.db;
    this.operatorConfig = options.operatorConfig;
    this.timezone = options.timezone;
    this.transport = options.transport;
    this.nowFn = options.now ?? (() => new Date());
  }

  private async assertReadyAndConsumeAttempt(): Promise<Date> {
    const now = this.nowFn();
    const generationDay = getLocalDay(now, this.timezone);

    if ((this.operatorConfig as { paidFallback?: unknown }).paidFallback !== false) {
      throw new ProviderUnavailableError(
        this.id,
        "PAID_FALLBACK_FORBIDDEN",
        `Provider "${this.id}" rejected: paid_fallback must be strictly false.`,
      );
    }

    if (!this.transport || !this.transport.isSimulated) {
      const precheck = await checkProviderEligibility(this.db, this.id, this.operatorConfig, {
        generationDay,
        now,
      });
      if (!precheck.eligible) {
        throw new ProviderUnavailableError(
          this.id,
          precheck.reasonCode,
          `Provider "${this.id}" is unavailable (${precheck.reasonCode}).`,
        );
      }

      assertOutboundTransportAllowed(
        this.id,
        this.id === "gemini_free_api" ? "http_fetch" : "cli_exec",
        { isSimulatedTransport: false },
      );

      if (!this.transport) {
        throw new ProviderUnavailableError(
          this.id,
          "NO_CONFIGURED_TRANSPORT",
          `Provider "${this.id}" has no execution transport configured; failing closed.`,
        );
      }
    }

    const attemptClaim = await claimProviderAttempt(this.db, this.id, this.operatorConfig, {
      generationDay,
      now,
    });
    if (!attemptClaim.claimed) {
      throw new ProviderUnavailableError(
        this.id,
        attemptClaim.reasonCode,
        `Provider "${this.id}" is unavailable (${attemptClaim.reasonCode}).`,
      );
    }

    return now;
  }

  async draftArticle(brief: EditorialBrief): Promise<ArticlePayload> {
    const now = await this.assertReadyAndConsumeAttempt();
    try {
      const rawDraft = await this.transport!.draftArticle(this.id, brief);
      const validation = validateArticlePayload(rawDraft);
      if (!validation.valid) {
        throw new ProviderTransportError(
          "transient",
          `Provider "${this.id}" produced schema-invalid article`,
        );
      }
      await recordProviderSuccess(this.db, this.id, { now });
      return validation.data;
    } catch (err: unknown) {
      if (err instanceof ProviderUnavailableError) {
        throw err;
      }
      const classified = classifyTransportError(err);
      await recordProviderFailure(this.db, this.id, classified, { now });
      throw new ProviderUnavailableError(
        this.id,
        `PROVIDER_${classified.kind.toUpperCase()}`,
        redactString(`Provider "${this.id}" failed (${classified.kind}): ${classified.message}`),
      );
    }
  }

  async reviewArticle(
    article: ArticlePayload,
    evidence: readonly SourceEvidence[],
  ): Promise<ReviewVerdict> {
    const now = await this.assertReadyAndConsumeAttempt();
    try {
      const verdict = await this.transport!.reviewArticle(this.id, article, evidence);
      await recordProviderSuccess(this.db, this.id, { now });
      return {
        ...verdict,
        provider: this.id,
      };
    } catch (err: unknown) {
      if (err instanceof ProviderUnavailableError) {
        throw err;
      }
      const classified = classifyTransportError(err);
      await recordProviderFailure(this.db, this.id, classified, { now });
      throw new ProviderUnavailableError(
        this.id,
        `PROVIDER_${classified.kind.toUpperCase()}`,
        redactString(`Provider "${this.id}" review failed (${classified.kind}): ${classified.message}`),
      );
    }
  }
}

export function createCodexCliAdapter(
  options: Omit<RealProviderAdapterOptions, "provider">,
): RealProviderAdapter {
  return new RealProviderAdapter({ ...options, provider: "codex_cli" });
}

export function createClaudeCodeAdapter(
  options: Omit<RealProviderAdapterOptions, "provider">,
): RealProviderAdapter {
  return new RealProviderAdapter({ ...options, provider: "claude_code" });
}

export function createGeminiFreeApiAdapter(
  options: Omit<RealProviderAdapterOptions, "provider">,
): RealProviderAdapter {
  return new RealProviderAdapter({ ...options, provider: "gemini_free_api" });
}
