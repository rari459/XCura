import { z } from "zod";

export const CS_DOMAINS = [
  "cpu",
  "memory",
  "os",
  "concurrency",
  "linux",
  "networking",
  "storage",
  "distributed",
  "system_design",
  "performance",
  "reliability",
  "language_systems",
] as const;

export type CsDomain = (typeof CS_DOMAINS)[number];

export const ELIGIBLE_PROVIDERS = [
  "codex_cli",
  "claude_code",
  "gemini_free_api",
] as const;

export type EligibleProvider = (typeof ELIGIBLE_PROVIDERS)[number];

export const HARD_LIMITS = {
  MAX_DAILY_FEED: 100,
  MAX_DAILY_NEW_BRIEFS: 25,
  MAX_DAILY_FIRST_PUBLICATIONS: 25,
  PAID_INFERENCE_BUDGET_USD: 0,
  PAID_FALLBACK: false,
} as const;

export function isValidIanaTimezone(tz: string): boolean {
  if (!tz || tz.trim() !== tz) {
    return false;
  }
  try {
    // Reject non-canonical offsets like "+05:00" when an IANA identifier is expected
    if (/^[+-]\d{2}:?\d{2}$/.test(tz)) {
      return false;
    }
    const formatter = new Intl.DateTimeFormat("en-US", { timeZone: tz });
    const resolved = formatter.resolvedOptions().timeZone;
    return typeof resolved === "string" && resolved.length > 0;
  } catch {
    return false;
  }
}

const domainWeightValue = z
  .number()
  .finite()
  .min(0, "Domain weight must be non-negative");

export const domainWeightsSchema = z
  .object({
    cpu: domainWeightValue,
    memory: domainWeightValue,
    os: domainWeightValue,
    concurrency: domainWeightValue,
    linux: domainWeightValue,
    networking: domainWeightValue,
    storage: domainWeightValue,
    distributed: domainWeightValue,
    system_design: domainWeightValue,
    performance: domainWeightValue,
    reliability: domainWeightValue,
    language_systems: domainWeightValue,
  })
  .strict();

export const xcuraConfigSchema = z
  .object({
    cs_share: z.number().finite().min(0).max(1),
    fundamentals_within_cs: z.number().finite().min(0).max(1),
    reinforcement_share: z.number().finite().min(0).max(1),
    domain_weights: domainWeightsSchema,
    difficulty: z.union([
      z.literal("adaptive"),
      z.number().int().min(1).max(5),
    ]),
    assessments: z.boolean(),
    recommendation_explanations: z.boolean(),
    daily_feed_max: z
      .number()
      .int()
      .min(1)
      .max(HARD_LIMITS.MAX_DAILY_FEED, `daily_feed_max cannot exceed ${HARD_LIMITS.MAX_DAILY_FEED}`),
    daily_new_briefs_max: z
      .number()
      .int()
      .min(1)
      .max(
        HARD_LIMITS.MAX_DAILY_NEW_BRIEFS,
        `daily_new_briefs_max cannot exceed ${HARD_LIMITS.MAX_DAILY_NEW_BRIEFS}`,
      ),
    daily_first_publications_max: z
      .number()
      .int()
      .min(1)
      .max(
        HARD_LIMITS.MAX_DAILY_FIRST_PUBLICATIONS,
        `daily_first_publications_max cannot exceed ${HARD_LIMITS.MAX_DAILY_FIRST_PUBLICATIONS}`,
      ),
    unseen_reserve_target: z.number().int().min(0),
    providers: z.array(z.enum(ELIGIBLE_PROVIDERS)),
    paid_inference_budget_usd: z.literal(HARD_LIMITS.PAID_INFERENCE_BUDGET_USD, {
      error: "paid_inference_budget_usd must be strictly 0 ($0 paid inference hard constraint)",
    }),
    paid_fallback: z.literal(HARD_LIMITS.PAID_FALLBACK, {
      error: "paid_fallback must be strictly false (no paid fallback hard constraint)",
    }),
    timezone: z.string().refine(isValidIanaTimezone, {
      message: "timezone must be a valid IANA timezone identifier",
    }),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    const weightSum = Object.values(cfg.domain_weights).reduce((acc, n) => acc + n, 0);
    if (cfg.cs_share > 0 && weightSum <= 0) {
      ctx.addIssue({
        code: "custom",
        path: ["domain_weights"],
        message: "domain_weights sum must be > 0 when cs_share > 0",
      });
    }
  });

export type XcuraConfig = z.infer<typeof xcuraConfigSchema>;
