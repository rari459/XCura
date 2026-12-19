import { describe, expect, it } from "vitest";

import {
  loadConfig,
  loadDefaultConfig,
  redactSecrets,
  toPublicConfig,
  xcuraConfigSchema,
} from "@/lib/config";

describe("xcura config validation & hard constraints", () => {
  it("loads and validates seed/defaults.json with domain weights summing to 100", () => {
    const cfg = loadDefaultConfig();
    expect(cfg.paid_inference_budget_usd).toBe(0);
    expect(cfg.paid_fallback).toBe(false);
    expect(cfg.daily_feed_max).toBe(100);
    expect(cfg.daily_new_briefs_max).toBe(25);
    expect(cfg.daily_first_publications_max).toBe(25);
    expect(cfg.timezone).toBe("America/Los_Angeles");

    const weightSum = Object.values(cfg.domain_weights).reduce((a, b) => a + b, 0);
    expect(weightSum).toBe(100);
  });

  it("rejects non-zero paid inference budget via schema and env", () => {
    const base = loadDefaultConfig();
    expect(() =>
      xcuraConfigSchema.parse({ ...base, paid_inference_budget_usd: 1 }),
    ).toThrow(/paid_inference_budget_usd/);

    expect(() =>
      loadConfig({ XCURA_PAID_INFERENCE_BUDGET_USD: "5" }),
    ).toThrow(/paid_inference_budget_usd/);
  });

  it("rejects paid_fallback=true via schema and env", () => {
    const base = loadDefaultConfig();
    expect(() =>
      xcuraConfigSchema.parse({ ...base, paid_fallback: true }),
    ).toThrow(/paid_fallback/);

    expect(() => loadConfig({ XCURA_PAID_FALLBACK: "true" })).toThrow(/paid_fallback/);
  });

  it("rejects cap violations for daily feed, briefs, and first publications", () => {
    expect(() => loadConfig({ XCURA_DAILY_FEED_MAX: "101" })).toThrow(/daily_feed_max/);
    expect(() => loadConfig({ XCURA_DAILY_NEW_BRIEFS_MAX: "26" })).toThrow(
      /daily_new_briefs_max/,
    );
    expect(() => loadConfig({ XCURA_DAILY_FIRST_PUBLICATIONS_MAX: "26" })).toThrow(
      /daily_first_publications_max/,
    );
  });

  it("rejects negative domain weights and all-zero weights when cs_share > 0", () => {
    const base = loadDefaultConfig();

    expect(() =>
      xcuraConfigSchema.parse({
        ...base,
        domain_weights: { ...base.domain_weights, cpu: -1 },
      }),
    ).toThrow();

    const zeroWeights = Object.fromEntries(
      Object.keys(base.domain_weights).map((k) => [k, 0]),
    );
    expect(() =>
      xcuraConfigSchema.parse({
        ...base,
        cs_share: 0.5,
        domain_weights: zeroWeights,
      }),
    ).toThrow(/domain_weights/);

    // When cs_share === 0 (100% discovery), zero CS weights are permitted
    const discoveryOnly = xcuraConfigSchema.parse({
      ...base,
      cs_share: 0,
      domain_weights: zeroWeights,
    });
    expect(discoveryOnly.cs_share).toBe(0);
  });

  it("rejects invalid IANA timezones and accepts valid ones", () => {
    expect(() => loadConfig({ XCURA_TIMEZONE: "Mars/Olympus" })).toThrow(/timezone/);
    expect(() => loadConfig({ XCURA_TIMEZONE: "+05:00" })).toThrow(/timezone/);

    const valid = loadConfig({ XCURA_TIMEZONE: "UTC" });
    expect(valid.timezone).toBe("UTC");
  });

  it("exposes only allowlisted public config and redacts secrets", () => {
    const cfg = loadDefaultConfig();
    const pub = toPublicConfig(cfg);
    expect(Object.keys(pub)).not.toContain("providers");
    expect(Object.keys(pub)).not.toContain("paid_inference_budget_usd");

    const redacted = redactSecrets(
      "failed connecting to postgres://user:pass@host:5432/db with api_key=sk-1234567890abcdef",
    );
    expect(redacted).not.toContain("pass@host");
    expect(redacted).not.toContain("sk-1234567890abcdef");
  });
});
