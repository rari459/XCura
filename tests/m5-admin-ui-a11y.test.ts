import fs from "node:fs";
import path from "node:path";

import axe from "axe-core";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import type { Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AdminDashboard, type AdminDashboardProps } from "@/components/admin/AdminDashboard";

const SAMPLE_HEALTH: NonNullable<AdminDashboardProps["initialHealth"]> = {
  status: "ok",
  db: { ready: true, engine: "pglite" },
  paused: {
    generation_paused: false,
    reason: null,
    updated_by: "system",
    updated_at: "2026-12-19T21:00:00.000Z",
  },
  library: {
    published_articles: 12,
    draft_articles: 1,
    archived_articles: 0,
    withdrawn_articles: 1,
    total_concepts: 178,
    total_users: 2,
  },
  reserve: {
    total_published: 12,
    target: 50,
    by_category: { cs_fundamentals: 6, cs_applied: 4, discovery: 2 },
    by_domain: { os: 4, distributed: 4, storage: 2, energy_physics: 2 },
    daily_caps: {
      day: "2026-12-19",
      timezone: "America/Los_Angeles",
      briefs_started: 3,
      briefs_cap: 25,
      first_publications: 2,
      first_publications_cap: 25,
      revision_jobs_started: 0,
      revision_jobs_cap: 10,
    },
  },
  jobs_summary: {
    by_status: { queued: 1, quarantined: 1, published: 2 },
    expired_leases: 0,
  },
  ai_providers: {
    status: "offline_standalone",
    paid_inference_enabled: false,
    paid_fallback: false,
    states: [
      {
        provider: "codex_cli",
        status: "unverified",
        cooldown_until: null,
        attempts_today: 0,
        attempts_day: "2026-12-19",
        consecutive_failures: 0,
        verified: false,
        capability_evidence: { verified: false, auth_mode: "cli_oauth", billing_tier: "unknown" },
        last_probe_at: null,
        last_error: null,
      },
    ],
  },
  quota_cost: {
    paid_inference_budget_usd: 0,
    paid_fallback: false,
    estimated_cost_usd: "unknown",
    provider_quota_remaining: "unknown",
    billing_telemetry_available: false,
    note: "Authoritative provider quota and cost telemetry are unavailable; reported explicitly as unknown rather than invented.",
  },
};

const SAMPLE_JOBS: NonNullable<AdminDashboardProps["initialJobsData"]> = {
  jobs: [
    {
      id: "00000000-0000-4000-8000-000000000001",
      brief_key: "brief-demo-quarantined",
      status: "quarantined",
      job_kind: "new_brief",
      generation_day: "2026-12-19",
      category: "cs_fundamentals",
      domain: "os",
      primary_concept: "virtual-memory",
      format: "visual_explainer",
      attempts: 1,
      review_attempts: 0,
      lease_until: null,
      fencing_token: 2,
      available_at: "2026-12-19T20:00:00.000Z",
      article_id: null,
      last_error: "No independent reviewer available",
      created_at: "2026-12-19T19:00:00.000Z",
      updated_at: "2026-12-19T20:00:00.000Z",
    },
  ],
  articles: [
    {
      id: "00000000-0000-4000-8000-000000000001",
      status: "published",
      category: "cs_fundamentals",
      domain: "os",
      concept_id: "virtual-memory",
      current_revision: "00000000-0000-4000-8000-000000000001",
      title: "Page Tables and TLB Misses",
      version: 1,
      quality_score: 92,
      withdrawal_reason: null,
      first_published_at: "2026-12-19T18:00:00.000Z",
    },
  ],
  recent_audit_events: [
    {
      id: 1,
      action: "admin.health.read",
      actor: "owner-1",
      details: { request_id: "req-1" },
      created_at: "2026-12-19T21:00:00.000Z",
    },
  ],
};

async function runAxeOnMarkup(markup: string, title = "xcura Admin") {
  const dom = new JSDOM(
    `<!DOCTYPE html><html lang="en"><head><title>${title}</title></head><body>${markup}</body></html>`,
    { pretendToBeVisual: true, url: "http://127.0.0.1:3000/admin" },
  );

  // JSDOM cannot compute canvas-based color contrast; full contrast is verified in Playwright Chromium (tests/e2e/m5-admin.spec.ts).
  const results = await axe.run(dom.window.document.documentElement as unknown as Element, {
    rules: {
      "color-contrast": { enabled: false },
    },
  });

  dom.window.close();
  return results;
}

describe("M5c — Admin Dashboard UI & axe-core accessibility (U01, O01)", () => {
  it("passes axe-core on unauthenticated owner sign-in gate", async () => {
    const html = renderToStaticMarkup(
      React.createElement(AdminDashboard, { initialAuthState: "unauthenticated" }),
    );
    expect(html).toContain("Owner Sign In Required");
    const results = await runAxeOnMarkup(html, "xcura Admin — Sign In");
    expect(results.violations, JSON.stringify(results.violations, null, 2)).toEqual([]);
  });

  it("passes axe-core on 403 non-owner access denied view", async () => {
    const html = renderToStaticMarkup(
      React.createElement(AdminDashboard, { initialAuthState: "forbidden" }),
    );
    expect(html).toContain("403 — Owner Role Required");
    const results = await runAxeOnMarkup(html, "xcura Admin — Forbidden");
    expect(results.violations, JSON.stringify(results.violations, null, 2)).toEqual([]);
  });

  it("passes axe-core on authenticated owner dashboard and renders reserve, capability evidence, unknown quota/cost, and controls", async () => {
    const html = renderToStaticMarkup(
      React.createElement(AdminDashboard, {
        initialAuthState: "owner",
        initialHealth: SAMPLE_HEALTH,
        initialJobsData: SAMPLE_JOBS,
      }),
    );

    expect(html).toContain("System Health &amp; Pause Control");
    expect(html).toContain("Reserve by Bucket &amp; Daily Caps");
    expect(html).toContain("Provider Health &amp; Quota / Cost");
    expect(html).toContain("Capability Evidence");
    expect(html).toContain("auth_mode=cli_oauth");
    expect(html).toContain("unknown");
    expect(html).toContain("Pause Generation");
    expect(html).toContain("Enqueue Brief");
    expect(html).toContain("Validate &amp; Import Artifact");
    expect(html).toContain("Page Tables and TLB Misses");
    expect(html).toContain("Withdraw");

    const results = await runAxeOnMarkup(html, "xcura Admin — Dashboard");
    expect(results.violations, JSON.stringify(results.violations, null, 2)).toEqual([]);
  });

  it("defines responsive admin layout styles with overflow-safe tables in globals.css", () => {
    const css = fs.readFileSync(path.join(process.cwd(), "src/app/globals.css"), "utf8");
    expect(css).toContain(".admin-grid");
    expect(css).toContain(".admin-table-wrap");
    expect(css).toContain("overflow-x: auto");
  });
});

interface AdminDomHarness {
  dom: JSDOM;
  container: HTMLDivElement;
  root: Root;
  cleanup: () => Promise<void>;
}

async function createAdminDomHarness(options?: {
  initialDataTheme?: string;
  prefersDark?: boolean;
}): Promise<AdminDomHarness> {
  const dom = new JSDOM("<!DOCTYPE html><html lang='en'><body><div id='root'></div></body></html>", {
    pretendToBeVisual: true,
    url: "http://127.0.0.1:3000/admin",
  });

  if (options?.initialDataTheme) {
    dom.window.document.documentElement.setAttribute("data-theme", options.initialDataTheme);
  }

  Object.defineProperty(dom.window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: Boolean(options?.prefersDark && query === "(prefers-color-scheme: dark)"),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });

  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("self", dom.window);
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("navigator", dom.window.navigator);
  vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
  vi.stubGlobal("HTMLInputElement", dom.window.HTMLInputElement);
  vi.stubGlobal("HTMLTextAreaElement", dom.window.HTMLTextAreaElement);
  vi.stubGlobal("HTMLSelectElement", dom.window.HTMLSelectElement);
  vi.stubGlobal("Event", dom.window.Event);
  vi.stubGlobal("MouseEvent", dom.window.MouseEvent);

  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root") as HTMLDivElement;
  const root = createRoot(container);

  return {
    dom,
    container,
    root,
    cleanup: async () => {
      await act(async () => {
        root.unmount();
      });
      dom.window.close();
      vi.unstubAllGlobals();
      delete (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
    },
  };
}

function setControlValue(
  dom: JSDOM,
  el: HTMLInputElement | HTMLTextAreaElement,
  value: string,
) {
  const proto =
    el instanceof dom.window.HTMLTextAreaElement
      ? dom.window.HTMLTextAreaElement.prototype
      : dom.window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
}

function flushAsync(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("M5c Hardening — AdminDashboard network errors, jobsRes failures & theme sync", () => {
  let harness: AdminDomHarness | null = null;

  afterEach(async () => {
    if (harness) {
      await harness.cleanup();
      harness = null;
    }
    vi.restoreAllMocks();
  });

  it("syncs initial theme button with existing documentElement[data-theme='dark'] and toggles on first click", async () => {
    harness = await createAdminDomHarness({ initialDataTheme: "dark" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ message: "Unauthorized" }), { status: 401 })),
    );

    await act(async () => {
      harness!.root.render(React.createElement(AdminDashboard, { initialAuthState: "unauthenticated" }));
      await flushAsync();
    });

    const themeBtn = harness.container.querySelector(".btn-theme") as HTMLButtonElement;
    expect(themeBtn).not.toBeNull();
    expect(themeBtn.textContent).toContain("Theme: Dark");
    expect(themeBtn.getAttribute("aria-label")).toContain("Current: dark");

    await act(async () => {
      themeBtn.click();
    });

    expect(themeBtn.textContent).toContain("Theme: Light");
    expect(harness.dom.window.document.documentElement.getAttribute("data-theme")).toBe("light");
  });

  it("syncs initial theme from prefers-color-scheme: dark when data-theme is unset", async () => {
    harness = await createAdminDomHarness({ prefersDark: true });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ message: "Unauthorized" }), { status: 401 })),
    );

    await act(async () => {
      harness!.root.render(React.createElement(AdminDashboard, { initialAuthState: "unauthenticated" }));
      await flushAsync();
    });

    const themeBtn = harness.container.querySelector(".btn-theme") as HTMLButtonElement;
    expect(themeBtn.textContent).toContain("Theme: Dark");
  });

  it("surfaces error banner when /api/admin/jobs returns non-OK on initial load and Refresh", async () => {
    harness = await createAdminDomHarness();
    let jobsCallCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith("/api/admin/health")) {
          return new Response(JSON.stringify(SAMPLE_HEALTH), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.startsWith("/api/admin/jobs")) {
          jobsCallCount += 1;
          if (jobsCallCount === 1) {
            return new Response(JSON.stringify({ message: "Jobs query timed out." }), {
              status: 503,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response("Internal error", { status: 500 });
        }
        return new Response("Not Found", { status: 404 });
      }),
    );

    await act(async () => {
      harness!.root.render(React.createElement(AdminDashboard));
      await flushAsync();
    });

    let alertBanner = harness.container.querySelector('[role="alert"]');
    expect(alertBanner?.textContent).toBe("Jobs query timed out.");

    const refreshBtn = Array.from(harness.container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Refresh",
    ) as HTMLButtonElement;
    expect(refreshBtn).toBeDefined();

    await act(async () => {
      refreshBtn.click();
      await flushAsync();
    });

    alertBanner = harness.container.querySelector('[role="alert"]');
    expect(alertBanner?.textContent).toBe("Failed to load admin jobs.");
  });

  it("catches network errors in handleLogin without unhandled rejection", async () => {
    harness = await createAdminDomHarness();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.startsWith("/api/admin/health")) {
            return new Response(JSON.stringify({ message: "Unauthorized" }), { status: 401 });
          }
          throw new TypeError("Failed to fetch");
        }),
      );

      await act(async () => {
        harness!.root.render(React.createElement(AdminDashboard, { initialAuthState: "unauthenticated" }));
        await flushAsync();
      });

      const emailInput = harness.container.querySelector('input[type="email"]') as HTMLInputElement;
      const passwordInput = harness.container.querySelector('input[type="password"]') as HTMLInputElement;
      const form = harness.container.querySelector("form") as HTMLFormElement;

      await act(async () => {
        setControlValue(harness!.dom, emailInput, "owner@example.com");
        setControlValue(harness!.dom, passwordInput, "secret-password");
      });

      await act(async () => {
        form.dispatchEvent(new harness!.dom.window.Event("submit", { bubbles: true, cancelable: true }));
        await flushAsync();
      });

      const alertBanner = harness.container.querySelector('[role="alert"]');
      expect(alertBanner?.textContent).toBe("Network error while signing in.");
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("catches network errors in all authenticated admin mutation handlers without unhandled rejections", async () => {
    harness = await createAdminDomHarness();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (init?.method === "POST") {
            throw new TypeError("Network connection reset");
          }
          if (url.startsWith("/api/admin/health")) {
            return new Response(JSON.stringify(SAMPLE_HEALTH), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (url.startsWith("/api/admin/jobs")) {
            return new Response(JSON.stringify(SAMPLE_JOBS), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response("Not Found", { status: 404 });
        }),
      );

      await act(async () => {
        harness!.root.render(
          React.createElement(AdminDashboard, {
            initialAuthState: "owner",
            initialHealth: SAMPLE_HEALTH,
            initialJobsData: SAMPLE_JOBS,
          }),
        );
        await flushAsync();
      });

      const findButton = (label: string) =>
        Array.from(harness!.container.querySelectorAll("button")).find(
          (b) => b.textContent?.trim() === label,
        ) as HTMLButtonElement;

      // 1. handleTogglePause
      await act(async () => {
        findButton("Pause Generation").click();
        await flushAsync();
      });
      expect(harness.container.querySelector('[role="alert"]')?.textContent).toBe(
        "Network error while updating pause state.",
      );

      // 2. handleRetryJob
      await act(async () => {
        findButton("Retry").click();
        await flushAsync();
      });
      expect(harness.container.querySelector('[role="alert"]')?.textContent).toBe(
        "Network error while retrying job.",
      );

      // 3. handleCreateBrief
      const briefForm = findButton("Enqueue Brief").closest("form") as HTMLFormElement;
      await act(async () => {
        briefForm.dispatchEvent(new harness!.dom.window.Event("submit", { bubbles: true, cancelable: true }));
        await flushAsync();
      });
      expect(harness.container.querySelector('[role="alert"]')?.textContent).toBe(
        "Network error while submitting manual brief.",
      );

      // 4. handleManualImport
      const importTextarea = harness.container.querySelector("textarea") as HTMLTextAreaElement;
      const importForm = importTextarea.closest("form") as HTMLFormElement;
      await act(async () => {
        setControlValue(harness!.dom, importTextarea, '{"article":{}}');
      });
      await act(async () => {
        importForm.dispatchEvent(new harness!.dom.window.Event("submit", { bubbles: true, cancelable: true }));
        await flushAsync();
      });
      expect(harness.container.querySelector('[role="alert"]')?.textContent).toBe(
        "Network error while importing artifact.",
      );

      // 5a. handleArticleAction (withdraw)
      await act(async () => {
        findButton("Withdraw").click();
        await flushAsync();
      });
      expect(harness.container.querySelector('[role="alert"]')?.textContent).toBe(
        "Network error while performing article withdraw.",
      );

      // 5b. handleArticleAction (revalidate)
      await act(async () => {
        findButton("Revalidate").click();
        await flushAsync();
      });
      expect(harness.container.querySelector('[role="alert"]')?.textContent).toBe(
        "Network error while performing article revalidate.",
      );

      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
