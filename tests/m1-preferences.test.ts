import { describe, expect, it } from "vitest";

import { CS_DOMAINS } from "@/lib/config/schema";
import {
  computeAllocationPreview,
  DEFAULT_USER_PREFERENCES,
  validateUserPreferences,
} from "@/lib/ui/preferences";

describe("M1 preferences & allocation preview", () => {
  it("computes 45 fundamentals, 30 applied, 25 discovery, and 10 reinforcement for default 100 slots", () => {
    const preview = computeAllocationPreview(DEFAULT_USER_PREFERENCES, 100);
    expect(preview.csFundamentalsSlots).toBe(45);
    expect(preview.csAppliedSlots).toBe(30);
    expect(preview.discoverySlots).toBe(25);
    expect(preview.reinforcementSlots).toBe(10);
    expect(
      preview.csFundamentalsSlots + preview.csAppliedSlots + preview.discoverySlots,
    ).toBe(100);

    const domainShareSum = Object.values(preview.domainShares).reduce((a, b) => a + b, 0);
    expect(domainShareSum).toBeCloseTo(1, 6);
  });

  it("rejects invalid all-zero CS domain weights when CS share > 0", () => {
    const allZeroDomains = Object.fromEntries(
      CS_DOMAINS.map((d) => [d, 0]),
    ) as typeof DEFAULT_USER_PREFERENCES.domain_weights;

    const result = validateUserPreferences({
      ...DEFAULT_USER_PREFERENCES,
      cs_share: 0.75,
      domain_weights: allZeroDomains,
    });

    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("At least one CS domain"))).toBe(true);
  });

  it("allows all-zero CS domain weights only when CS share is 0%", () => {
    const allZeroDomains = Object.fromEntries(
      CS_DOMAINS.map((d) => [d, 0]),
    ) as typeof DEFAULT_USER_PREFERENCES.domain_weights;

    const result = validateUserPreferences({
      ...DEFAULT_USER_PREFERENCES,
      cs_share: 0,
      domain_weights: allZeroDomains,
    });

    expect(result.valid).toBe(true);
  });

  it("rejects invalid IANA timezones", () => {
    const result = validateUserPreferences({
      ...DEFAULT_USER_PREFERENCES,
      timezone: "Mars/Olympus_Mons",
    });
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("IANA timezone"))).toBe(true);
  });
});
