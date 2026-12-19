import type { EligibleProvider } from "@/lib/config/schema";
import type { DbClient } from "@/lib/db/types";
import { getLocalDay } from "@/lib/feed/calendar";
import type { ArticleCategory } from "@/lib/schemas/article";
import type { ProviderFleetConfig } from "./policy";
import { checkProviderEligibility } from "./state";

export const AUTHOR_ROUTING_PREFERENCES: Readonly<Record<ArticleCategory, readonly EligibleProvider[]>> = {
  cs_fundamentals: ["codex_cli", "claude_code", "gemini_free_api"],
  cs_applied: ["codex_cli", "claude_code", "gemini_free_api"],
  discovery: ["claude_code", "gemini_free_api", "codex_cli"],
};

export const RESEARCH_PLANNING_PREFERENCES: readonly EligibleProvider[] = [
  "gemini_free_api",
  "claude_code",
  "codex_cli",
];

export interface ProviderRoutingDecision {
  selected: EligibleProvider | null;
  checked: Array<{
    provider: EligibleProvider;
    eligible: boolean;
    reasonCode: string;
  }>;
}

async function pickFirstEligible(
  db: DbClient,
  order: readonly EligibleProvider[],
  fleetConfig: ProviderFleetConfig,
  options: {
    timezone: string;
    now?: Date;
    excludeProvider?: string;
    allowedProviders?: readonly EligibleProvider[];
  },
): Promise<ProviderRoutingDecision> {
  const now = options.now ?? new Date();
  const generationDay = getLocalDay(now, options.timezone);
  const allowedSet = options.allowedProviders ? new Set(options.allowedProviders) : null;
  const checked: ProviderRoutingDecision["checked"] = [];

  for (const provider of order) {
    if (options.excludeProvider && provider === options.excludeProvider) {
      checked.push({
        provider,
        eligible: false,
        reasonCode: "EXCLUDED_NON_INDEPENDENT",
      });
      continue;
    }

    if (allowedSet && !allowedSet.has(provider)) {
      checked.push({
        provider,
        eligible: false,
        reasonCode: "NOT_IN_CONFIGURED_PROVIDERS",
      });
      continue;
    }

    const opConfig = fleetConfig[provider];
    const res = await checkProviderEligibility(db, provider, opConfig, { generationDay, now });
    checked.push({
      provider,
      eligible: res.eligible,
      reasonCode: res.reasonCode,
    });
    if (res.eligible) {
      return { selected: provider, checked };
    }
  }

  return { selected: null, checked };
}

/**
 * Selects the preferred eligible authoring provider for the given category:
 * - CS (`cs_fundamentals`, `cs_applied`): Codex CLI -> Claude Code -> Gemini Free
 * - Discovery: Claude Code -> Gemini Free -> Codex CLI
 * Never falls back to any paid provider.
 */
export async function selectAuthorProvider(
  db: DbClient,
  category: ArticleCategory,
  fleetConfig: ProviderFleetConfig,
  options: {
    timezone: string;
    now?: Date;
    allowedProviders?: readonly EligibleProvider[];
  },
): Promise<ProviderRoutingDecision> {
  return pickFirstEligible(db, AUTHOR_ROUTING_PREFERENCES[category], fleetConfig, options);
}

/**
 * Selects an independent reviewer provider strictly different from `authorProviderId`.
 * Returns `selected: null` when no distinct eligible provider is available so the pipeline
 * defers/quarantines rather than self-reviewing or auto-approving.
 */
export async function selectIndependentReviewerProvider(
  db: DbClient,
  authorProviderId: string,
  category: ArticleCategory,
  fleetConfig: ProviderFleetConfig,
  options: {
    timezone: string;
    now?: Date;
    allowedProviders?: readonly EligibleProvider[];
  },
): Promise<ProviderRoutingDecision> {
  return pickFirstEligible(db, AUTHOR_ROUTING_PREFERENCES[category], fleetConfig, {
    ...options,
    excludeProvider: authorProviderId,
  });
}

/**
 * Selects the preferred eligible provider for research & planning:
 * Gemini Free -> Claude Code -> Codex CLI.
 */
export async function selectResearchPlannerProvider(
  db: DbClient,
  fleetConfig: ProviderFleetConfig,
  options: {
    timezone: string;
    now?: Date;
    allowedProviders?: readonly EligibleProvider[];
  },
): Promise<ProviderRoutingDecision> {
  return pickFirstEligible(db, RESEARCH_PLANNING_PREFERENCES, fleetConfig, options);
}
