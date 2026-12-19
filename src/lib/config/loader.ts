import fs from "node:fs";
import path from "node:path";

import { xcuraConfigSchema, type XcuraConfig } from "./schema";

export function defaultDefaultsPath(): string {
  return path.join(process.cwd(), "seed", "defaults.json");
}

function parseEnvNumber(raw: string | undefined, key: string): number | undefined {
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    throw new Error(`Invalid numeric value for ${key}`);
  }
  return num;
}

function parseEnvBoolean(raw: string | undefined, key: string): boolean | undefined {
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  throw new Error(`Invalid boolean value for ${key}`);
}

export function loadDefaultConfig(defaultsPath?: string): XcuraConfig {
  const raw =
    defaultsPath !== undefined
      ? fs.readFileSync(/*turbopackIgnore: true*/ defaultsPath, "utf8")
      : fs.readFileSync(path.join(process.cwd(), "seed", "defaults.json"), "utf8");
  const parsed: unknown = JSON.parse(raw);
  return xcuraConfigSchema.parse(parsed);
}

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
  defaultsPath?: string,
): XcuraConfig {
  const base = loadDefaultConfig(defaultsPath);

  const merged: Record<string, unknown> = { ...base };

  const paidBudget = parseEnvNumber(
    env.XCURA_PAID_INFERENCE_BUDGET_USD,
    "XCURA_PAID_INFERENCE_BUDGET_USD",
  );
  if (paidBudget !== undefined) {
    merged.paid_inference_budget_usd = paidBudget;
  }

  const paidFallback = parseEnvBoolean(env.XCURA_PAID_FALLBACK, "XCURA_PAID_FALLBACK");
  if (paidFallback !== undefined) {
    merged.paid_fallback = paidFallback;
  }

  const dailyFeedMax = parseEnvNumber(env.XCURA_DAILY_FEED_MAX, "XCURA_DAILY_FEED_MAX");
  if (dailyFeedMax !== undefined) {
    merged.daily_feed_max = dailyFeedMax;
  }

  const dailyBriefsMax = parseEnvNumber(
    env.XCURA_DAILY_NEW_BRIEFS_MAX,
    "XCURA_DAILY_NEW_BRIEFS_MAX",
  );
  if (dailyBriefsMax !== undefined) {
    merged.daily_new_briefs_max = dailyBriefsMax;
  }

  const dailyPubsMax = parseEnvNumber(
    env.XCURA_DAILY_FIRST_PUBLICATIONS_MAX,
    "XCURA_DAILY_FIRST_PUBLICATIONS_MAX",
  );
  if (dailyPubsMax !== undefined) {
    merged.daily_first_publications_max = dailyPubsMax;
  }

  const reserveTarget = parseEnvNumber(
    env.XCURA_UNSEEN_RESERVE_TARGET,
    "XCURA_UNSEEN_RESERVE_TARGET",
  );
  if (reserveTarget !== undefined) {
    merged.unseen_reserve_target = reserveTarget;
  }

  if (env.XCURA_TIMEZONE !== undefined && env.XCURA_TIMEZONE.trim() !== "") {
    merged.timezone = env.XCURA_TIMEZONE.trim();
  }

  return xcuraConfigSchema.parse(merged);
}

/**
 * Explicitly allowlisted public configuration safe to serialize to client components.
 * Never includes environment secrets, connection strings, or provider credentials.
 */
export function toPublicConfig(config: XcuraConfig): Pick<
  XcuraConfig,
  | "cs_share"
  | "fundamentals_within_cs"
  | "reinforcement_share"
  | "domain_weights"
  | "difficulty"
  | "assessments"
  | "recommendation_explanations"
  | "daily_feed_max"
  | "timezone"
> {
  return {
    cs_share: config.cs_share,
    fundamentals_within_cs: config.fundamentals_within_cs,
    reinforcement_share: config.reinforcement_share,
    domain_weights: { ...config.domain_weights },
    difficulty: config.difficulty,
    assessments: config.assessments,
    recommendation_explanations: config.recommendation_explanations,
    daily_feed_max: config.daily_feed_max,
    timezone: config.timezone,
  };
}

const SECRET_PATTERNS = [
  /postgres(?:ql)?:\/\/[^\s"']+/gi,
  /(?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*[^\s"',;]+/gi,
  /\bsk-[A-Za-z0-9_-]{10,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
];

export function redactSecrets(input: string): string {
  let output = input;
  for (const pattern of SECRET_PATTERNS) {
    output = output.replace(pattern, "[REDACTED]");
  }
  return output;
}
