import { CS_DOMAINS, isValidIanaTimezone, type CsDomain } from "@/lib/config/schema";
import type { AllocationPreview, UserPreferences } from "./types";

export const CS_DOMAIN_LABELS: Record<CsDomain, string> = {
  cpu: "CPU & Architecture",
  memory: "Memory & Caches",
  os: "Operating Systems",
  concurrency: "Concurrency",
  linux: "Linux Internals",
  networking: "Networking",
  storage: "Storage & Databases",
  distributed: "Distributed Systems",
  system_design: "System Design",
  performance: "Performance",
  reliability: "Reliability",
  language_systems: "Language Systems",
};

export const DISCOVERY_DOMAINS = [
  "physics",
  "biology",
  "neuroscience",
  "economics",
  "history",
  "mathematics",
  "philosophy",
  "geopolitics",
  "materials",
  "engineering",
  "medicine",
  "complex_systems",
] as const;

export const COMMON_TIMEZONES = [
  "America/Los_Angeles",
  "America/Denver",
  "America/Chicago",
  "America/New_York",
  "UTC",
  "Europe/London",
  "Europe/Berlin",
  "Asia/Tokyo",
  "Asia/Singapore",
  "Australia/Sydney",
] as const;

export const DEFAULT_USER_PREFERENCES: UserPreferences = {
  cs_share: 0.75,
  fundamentals_within_cs: 0.6,
  reinforcement_share: 0.1,
  domain_weights: {
    cpu: 7,
    memory: 13,
    os: 15,
    concurrency: 15,
    linux: 5,
    networking: 5,
    storage: 5,
    distributed: 13,
    system_design: 15,
    performance: 3,
    reliability: 2,
    language_systems: 2,
  },
  difficulty: "adaptive",
  assessments: true,
  recommendation_explanations: true,
  timezone: "America/Los_Angeles",
  theme: "system",
};

export interface PreferencesValidationResult {
  valid: boolean;
  errors: string[];
}

export function validateUserPreferences(prefs: UserPreferences): PreferencesValidationResult {
  const errors: string[] = [];

  if (!Number.isFinite(prefs.cs_share) || prefs.cs_share < 0 || prefs.cs_share > 1) {
    errors.push("CS share must be between 0% and 100%.");
  }
  if (
    !Number.isFinite(prefs.fundamentals_within_cs) ||
    prefs.fundamentals_within_cs < 0 ||
    prefs.fundamentals_within_cs > 1
  ) {
    errors.push("Fundamentals within CS must be between 0% and 100%.");
  }
  if (
    !Number.isFinite(prefs.reinforcement_share) ||
    prefs.reinforcement_share < 0 ||
    prefs.reinforcement_share > 1
  ) {
    errors.push("Reinforcement share must be between 0% and 100%.");
  }

  let domainSum = 0;
  for (const domain of CS_DOMAINS) {
    const val = prefs.domain_weights[domain];
    if (!Number.isFinite(val) || val < 0) {
      errors.push(`Domain weight for ${CS_DOMAIN_LABELS[domain]} must be a non-negative number.`);
    } else {
      domainSum += val;
    }
  }

  if (prefs.cs_share > 0 && domainSum <= 0) {
    errors.push(
      "At least one CS domain must have a weight greater than 0 when CS share is above 0%.",
    );
  }

  if (
    prefs.difficulty !== "adaptive" &&
    (!Number.isInteger(prefs.difficulty) || prefs.difficulty < 1 || prefs.difficulty > 5)
  ) {
    errors.push("Difficulty must be adaptive or an integer from 1 to 5.");
  }

  if (!isValidIanaTimezone(prefs.timezone)) {
    errors.push("Timezone must be a valid IANA timezone identifier (for example, America/Los_Angeles).");
  }

  if (prefs.theme !== "system" && prefs.theme !== "light" && prefs.theme !== "dark") {
    errors.push("Theme must be system, light, or dark.");
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Largest-remainder allocation matching docs/DESIGN.md:
 * For default 100 slots (cs_share=0.75, fundamentals_within_cs=0.6):
 * 45 fundamentals, 30 applied, 25 discovery; 10 reinforcement (included within totals).
 */
export function computeAllocationPreview(
  prefs: UserPreferences,
  totalSlots: number = 100,
): AllocationPreview {
  const safeTotal = Math.max(0, Math.floor(totalSlots));
  const csShare = Math.min(1, Math.max(0, prefs.cs_share));
  const fundWithinCs = Math.min(1, Math.max(0, prefs.fundamentals_within_cs));
  const reinfShare = Math.min(1, Math.max(0, prefs.reinforcement_share));

  const rawTargets = [
    { key: "fundamentals" as const, exact: safeTotal * csShare * fundWithinCs },
    { key: "applied" as const, exact: safeTotal * csShare * (1 - fundWithinCs) },
    { key: "discovery" as const, exact: safeTotal * (1 - csShare) },
  ];

  const floors = rawTargets.map((item) => ({
    key: item.key,
    floor: Math.floor(item.exact),
    remainder: item.exact - Math.floor(item.exact),
  }));

  let remainderSlots = safeTotal - floors.reduce((sum, item) => sum + item.floor, 0);

  // Deterministic tie-breaking by original bucket order: fundamentals -> applied -> discovery
  const byRemainder = [...floors].sort((a, b) => b.remainder - a.remainder);
  for (let i = 0; i < byRemainder.length && remainderSlots > 0; i += 1) {
    const entry = byRemainder[i];
    if (entry) {
      entry.floor += 1;
      remainderSlots -= 1;
    }
  }

  const slotMap = new Map(byRemainder.map((item) => [item.key, item.floor]));
  const csFundamentalsSlots = slotMap.get("fundamentals") ?? 0;
  const csAppliedSlots = slotMap.get("applied") ?? 0;
  const discoverySlots = slotMap.get("discovery") ?? 0;
  const reinforcementSlots = Math.round(safeTotal * reinfShare);

  const weightSum = CS_DOMAINS.reduce((acc, d) => acc + Math.max(0, prefs.domain_weights[d] ?? 0), 0);
  const domainShares = {} as Record<CsDomain, number>;
  for (const domain of CS_DOMAINS) {
    const w = Math.max(0, prefs.domain_weights[domain] ?? 0);
    domainShares[domain] = weightSum > 0 && csShare > 0 ? w / weightSum : 0;
  }

  return {
    totalSlots: safeTotal,
    csFundamentalsSlots,
    csAppliedSlots,
    discoverySlots,
    reinforcementSlots,
    domainShares,
  };
}
