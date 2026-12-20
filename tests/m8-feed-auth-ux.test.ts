import axe from "axe-core";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { XcuraShell } from "@/components/shell/XcuraShell";
import { loadSeedCurriculum } from "@/lib/fixtures";
import {
  CURATED_PATHS,
  INITIAL_SAVED_BOOKMARK_IDS,
  M1_FIXTURE_ARTICLES,
} from "@/lib/fixtures/m1-articles";
import { OFFLINE_QUEUE_STORAGE_KEY } from "@/lib/ui/offline-queue";
import { DEFAULT_USER_PREFERENCES } from "@/lib/ui/preferences";
import type { FeedResponse, FixtureArticleRecord, OfflineQueuedEvent } from "@/lib/ui/types";

interface DomHarness {
  dom: JSDOM;
  container: HTMLDivElement;
  root: Root;
  cleanup: () => Promise<void>;
}

async function createDomHarness(options?: { onLine?: boolean }): Promise<DomHarness> {
  const dom = new JSDOM(
    "<!DOCTYPE html><html lang='en'><head><title>xcura</title></head><body><div id='root'></div></body></html>",
    {
      pretendToBeVisual: true,
      url: "http://127.0.0.1:3000/",
    },
  );

  const onLine = options?.onLine ?? true;
  Object.defineProperty(dom.window.navigator, "onLine", {
    configurable: true,
    get: () => onLine,
  });

  if (typeof dom.window.matchMedia !== "function") {
    Object.defineProperty(dom.window, "matchMedia", {
      configurable: true,
      value: () => ({
        matches: false,
        media: "",
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
    });
  }

  Object.defineProperty(dom.window, "scrollTo", {
    configurable: true,
    value: () => {},
  });

  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("self", dom.window);
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("navigator", dom.window.navigator);
  vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
  vi.stubGlobal("HTMLInputElement", dom.window.HTMLInputElement);
  vi.stubGlobal("HTMLSelectElement", dom.window.HTMLSelectElement);
  vi.stubGlobal("Event", dom.window.Event);
  vi.stubGlobal("MouseEvent", dom.window.MouseEvent);
  vi.stubGlobal("KeyboardEvent", dom.window.KeyboardEvent);
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  });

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

function setInputValue(dom: JSDOM, input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    dom.window.HTMLInputElement.prototype,
    "value",
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
}

function flushPromises(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeLiveArticle(
  id: string,
  title: string,
  domain: FixtureArticleRecord["payload"]["domain"] = "os",
): FixtureArticleRecord {
  const base = M1_FIXTURE_ARTICLES[0]!;
  return {
    ...base,
    id,
    revisionId: `${id.slice(0, 24)}000000000001`,
    withdrawn: false,
    payload: {
      ...base.payload,
      title,
      domain,
    },
  };
}

function makeFeedResponse(
  articles: FixtureArticleRecord[],
  nextCursor: string | null = null,
): FeedResponse {
  return {
    day: "2026-12-20",
    timezone: "America/Los_Angeles",
    items: articles.map((article, idx) => ({
      position: idx + 1,
      article,
    })),
    nextCursor,
    remaining: nextCursor ? 5 : 0,
    shortage: null,
  };
}

describe("M8b-2 — Live /api/feed auto-refresh UX, cycle-out & invite-only auth modal", () => {
  const curriculum = loadSeedCurriculum();
  let harness: DomHarness | null = null;

  beforeEach(() => {
    harness = null;
  });

  afterEach(async () => {
    if (harness) {
      await harness.cleanup();
      harness = null;
    }
    vi.restoreAllMocks();
  });

  it("auto-fetches live /api/feed on signed-in session hydrate and renders live articles", async () => {
    const liveA = makeLiveArticle("10000000-0000-4000-8000-000000000001", "Live DB Article Alpha");
    const liveB = makeLiveArticle("10000000-0000-4000-8000-000000000002", "Live DB Article Beta");

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/auth/me") {
        return new Response(
          JSON.stringify({ authenticated: true, user: { id: "u-1", role: "reader" } }),
          { status: 200 },
        );
      }
      if (url.startsWith("/api/feed?limit=10")) {
        return new Response(JSON.stringify(makeFeedResponse([liveA, liveB], "cursor-page-2")), {
          status: 200,
        });
      }
      if (url === "/api/preferences") {
        return new Response(
          JSON.stringify({ version: 2, preferences: DEFAULT_USER_PREFERENCES }),
          { status: 200 },
        );
      }
      if (url === "/api/saved") {
        return new Response(JSON.stringify({ items: [] }), { status: 200 });
      }
      if (url === "/api/progress") {
        return new Response(
          JSON.stringify({
            totals: { unseen: 10, exposed: 1, familiar: 0, understood: 0, retained: 0, applied: 0 },
            total_concepts: 11,
            due_reviews: 0,
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    harness = await createDomHarness({ onLine: true });
    vi.stubGlobal("fetch", fetchMock);

    await act(async () => {
      harness!.root.render(
        React.createElement(XcuraShell, {
          initialArticles: M1_FIXTURE_ARTICLES,
          initialSavedIds: INITIAL_SAVED_BOOKMARK_IDS,
          curriculum,
          curatedPaths: CURATED_PATHS,
          dailyFeedMax: 100,
          initialDay: "2026-12-19",
        }),
      );
      await flushPromises();
    });

    expect(harness.container.textContent).toContain("PostgreSQL live feed · No AI required");
    expect(harness.container.textContent).toContain("Live DB Article Alpha");
    expect(harness.container.textContent).toContain("Live DB Article Beta");
    expect(harness.container.querySelector(".btn-auth")?.textContent?.trim()).toBe("Sign out");
    expect(
      fetchMock.mock.calls.some(([url]) => String(url) === "/api/feed?limit=10"),
    ).toBe(true);
  });

  it("immediately cycles out completed/skipped posts, posts /api/events, and replenishes from /api/feed", async () => {
    const live1 = makeLiveArticle("20000000-0000-4000-8000-000000000001", "Live Post One");
    const live2 = makeLiveArticle("20000000-0000-4000-8000-000000000002", "Live Post Two");
    const live3 = makeLiveArticle("20000000-0000-4000-8000-000000000003", "Live Post Three");
    const live4 = makeLiveArticle("20000000-0000-4000-8000-000000000004", "Replenished Post Four");

    const postedEvents: Array<{ article_id: string; type: string }> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/auth/me") {
        return new Response(
          JSON.stringify({ authenticated: true, user: { id: "u-2", role: "reader" } }),
          { status: 200 },
        );
      }
      if (url === "/api/feed?limit=10") {
        return new Response(
          JSON.stringify(makeFeedResponse([live1, live2, live3], "cursor-next")),
          { status: 200 },
        );
      }
      if (url === "/api/feed?cursor=cursor-next&limit=10") {
        return new Response(JSON.stringify(makeFeedResponse([live1, live4], null)), {
          status: 200,
        });
      }
      if (url === "/api/events") {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as {
          article_id: string;
          type: string;
        };
        postedEvents.push(parsed);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === "/api/preferences") {
        return new Response(
          JSON.stringify({ version: 1, preferences: DEFAULT_USER_PREFERENCES }),
          { status: 200 },
        );
      }
      if (url === "/api/saved") {
        return new Response(JSON.stringify({ items: [] }), { status: 200 });
      }
      if (url === "/api/progress") {
        return new Response(
          JSON.stringify({
            totals: { unseen: 5, exposed: 0, familiar: 0, understood: 0, retained: 0, applied: 0 },
            total_concepts: 5,
            due_reviews: 0,
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    harness = await createDomHarness({ onLine: true });
    vi.stubGlobal("fetch", fetchMock);

    await act(async () => {
      harness!.root.render(
        React.createElement(XcuraShell, {
          initialArticles: M1_FIXTURE_ARTICLES,
          initialSavedIds: INITIAL_SAVED_BOOKMARK_IDS,
          curriculum,
          curatedPaths: CURATED_PATHS,
          dailyFeedMax: 100,
          initialDay: "2026-12-19",
        }),
      );
      await flushPromises();
    });

    // Click Done on Live Post One (3 -> 2 remaining, triggers replenish)
    const doneBtn1 = harness.container.querySelector(
      `article[data-article-id="${live1.id}"] .btn-action-complete`,
    ) as HTMLButtonElement;
    expect(doneBtn1).toBeTruthy();

    await act(async () => {
      doneBtn1.click();
      await flushPromises();
    });

    // Live Post One is immediately cycled out and NOT re-inserted even though replenish returned it
    expect(harness.container.querySelector(`article[data-article-id="${live1.id}"]`)).toBeNull();
    // Replenished Post Four is appended from /api/feed?cursor=cursor-next&limit=10
    expect(harness.container.querySelector(`article[data-article-id="${live4.id}"]`)).not.toBeNull();
    expect(postedEvents[0]).toMatchObject({ article_id: live1.id, type: "complete" });

    // Click Skip on Live Post Two
    const skipBtn2 = harness.container.querySelector(
      `article[data-article-id="${live2.id}"] .btn-action-skip`,
    ) as HTMLButtonElement;
    expect(skipBtn2).toBeTruthy();

    await act(async () => {
      skipBtn2.click();
      await flushPromises();
    });

    expect(harness.container.querySelector(`article[data-article-id="${live2.id}"]`)).toBeNull();
    expect(postedEvents[1]).toMatchObject({ article_id: live2.id, type: "skip" });
  });

  it("keeps standalone offline/fixture fallback intact when signed out or offline", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    harness = await createDomHarness({ onLine: false });
    vi.stubGlobal("fetch", fetchMock);

    await act(async () => {
      harness!.root.render(
        React.createElement(XcuraShell, {
          initialArticles: M1_FIXTURE_ARTICLES,
          initialSavedIds: INITIAL_SAVED_BOOKMARK_IDS,
          curriculum,
          curatedPaths: CURATED_PATHS,
          dailyFeedMax: 100,
          initialDay: "2026-12-19",
        }),
      );
      await flushPromises();
    });

    expect(harness.container.textContent).toContain("Reviewed static fixtures · No AI required");
    const firstCard = harness.container.querySelector("article.article-card") as HTMLElement;
    const firstId = firstCard.getAttribute("data-article-id");
    expect(firstId).toBeTruthy();

    const skipBtn = firstCard.querySelector(".btn-action-skip") as HTMLButtonElement;
    await act(async () => {
      skipBtn.click();
      await flushPromises();
    });

    // Immediately cycled out locally, queued offline, and zero network /api/feed calls made
    expect(harness.container.querySelector(`article[data-article-id="${firstId}"]`)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    const queued = JSON.parse(
      harness.dom.window.localStorage.getItem(OFFLINE_QUEUE_STORAGE_KEY) ?? "[]",
    ) as OfflineQueuedEvent[];
    expect(queued).toHaveLength(1);
    expect(queued[0]?.type).toBe("skip");
    expect(queued[0]?.article_id).toBe(firstId);
  });

  it("supports sign-in modal errors, ESC close + focus restore, successful login + live feed load, and sign-out", async () => {
    const liveOwnerPost = makeLiveArticle(
      "30000000-0000-4000-8000-000000000001",
      "Owner Live Feed Article",
    );
    let logoutCalled = false;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/auth/me") {
        return new Response(JSON.stringify({ authenticated: false, user: null }), { status: 200 });
      }
      if (url === "/api/auth/login") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          email?: string;
          password?: string;
        };
        if (body.password === "wrong-pass") {
          return new Response(
            JSON.stringify({ code: "UNAUTHORIZED", message: "Invalid email or password." }),
            { status: 401 },
          );
        }
        return new Response(
          JSON.stringify({ ok: true, user: { id: "owner-1", role: "owner", email: body.email } }),
          { status: 200 },
        );
      }
      if (url === "/api/auth/logout") {
        logoutCalled = true;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === "/api/feed?limit=10") {
        return new Response(JSON.stringify(makeFeedResponse([liveOwnerPost], null)), {
          status: 200,
        });
      }
      if (url === "/api/preferences") {
        return new Response(
          JSON.stringify({ version: 1, preferences: DEFAULT_USER_PREFERENCES }),
          { status: 200 },
        );
      }
      if (url === "/api/saved") {
        return new Response(JSON.stringify({ items: [] }), { status: 200 });
      }
      if (url === "/api/progress") {
        return new Response(
          JSON.stringify({
            totals: { unseen: 1, exposed: 0, familiar: 0, understood: 0, retained: 0, applied: 0 },
            total_concepts: 1,
            due_reviews: 0,
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    harness = await createDomHarness({ onLine: true });
    vi.stubGlobal("fetch", fetchMock);

    await act(async () => {
      harness!.root.render(
        React.createElement(XcuraShell, {
          initialArticles: M1_FIXTURE_ARTICLES,
          initialSavedIds: INITIAL_SAVED_BOOKMARK_IDS,
          curriculum,
          curatedPaths: CURATED_PATHS,
          dailyFeedMax: 100,
          initialDay: "2026-12-19",
        }),
      );
      await flushPromises();
    });

    const signInTrigger = harness.container.querySelector(".btn-auth") as HTMLButtonElement;
    expect(signInTrigger.textContent?.trim()).toBe("Sign in");

    // Open modal -> focus moves to email input -> ESC closes and restores focus to trigger
    await act(async () => {
      signInTrigger.click();
    });

    const dialog = harness.container.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(harness.dom.window.document.activeElement?.id).toBe("auth-email");

    // Verify axe-core accessibility (U01) on open modal
    const axeResults = await axe.run(
      harness.dom.window.document.documentElement as unknown as Element,
      { rules: { "color-contrast": { enabled: false } } },
    );
    expect(axeResults.violations, JSON.stringify(axeResults.violations, null, 2)).toEqual([]);

    await act(async () => {
      harness!.dom.window.dispatchEvent(
        new harness!.dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    expect(harness.container.querySelector('[role="dialog"]')).toBeNull();
    expect(harness.dom.window.document.activeElement).toBe(signInTrigger);

    // Re-open and test 401 error display
    await act(async () => {
      signInTrigger.click();
    });

    const emailInput = harness.container.querySelector("#auth-email") as HTMLInputElement;
    const passwordInput = harness.container.querySelector("#auth-password") as HTMLInputElement;
    const form = harness.container.querySelector(".auth-form") as HTMLFormElement;

    await act(async () => {
      setInputValue(harness!.dom, emailInput, "owner@xcura.local");
      setInputValue(harness!.dom, passwordInput, "wrong-pass");
    });

    await act(async () => {
      form.dispatchEvent(new harness!.dom.window.Event("submit", { bubbles: true, cancelable: true }));
      await flushPromises();
    });

    expect(harness.container.querySelector('[role="alert"]')?.textContent).toContain(
      "Invalid email or password.",
    );

    // Submit valid credentials -> closes modal, shows Owner Admin link, loads live feed
    await act(async () => {
      setInputValue(harness!.dom, passwordInput, "ValidPassword123!");
    });
    await act(async () => {
      form.dispatchEvent(new harness!.dom.window.Event("submit", { bubbles: true, cancelable: true }));
      await flushPromises();
    });

    expect(harness.container.querySelector('[role="dialog"]')).toBeNull();
    expect(harness.container.textContent).toContain("Owner Live Feed Article");
    expect(harness.container.textContent).toContain("PostgreSQL live feed · No AI required");
    expect(harness.container.querySelector(".admin-back-link")).not.toBeNull();

    // Click Sign out -> calls /api/auth/logout and restores standalone fixtures
    const signOutBtn = harness.container.querySelector(".btn-auth") as HTMLButtonElement;
    expect(signOutBtn.textContent?.trim()).toBe("Sign out");

    await act(async () => {
      signOutBtn.click();
      await flushPromises();
    });

    expect(logoutCalled).toBe(true);
    expect(harness.container.textContent).toContain("Reviewed static fixtures · No AI required");
    expect(harness.container.querySelector(".btn-auth")?.textContent?.trim()).toBe("Sign in");
  });

  it("supports invite-only registration validation, 403 invite error, and successful register + live feed hydrate", async () => {
    const invitedPost = makeLiveArticle(
      "40000000-0000-4000-8000-000000000001",
      "Invited Reader Live Article",
    );

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/auth/me") {
        return new Response(JSON.stringify({ authenticated: false, user: null }), { status: 200 });
      }
      if (url === "/api/auth/register") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          email?: string;
          password?: string;
          invite_code?: string;
        };
        if (body.invite_code === "BAD-CODE") {
          return new Response(
            JSON.stringify({ code: "FORBIDDEN", message: "Invite code is invalid or expired." }),
            { status: 403 },
          );
        }
        return new Response(
          JSON.stringify({ ok: true, user: { id: "reader-9", role: "reader", email: body.email } }),
          { status: 201 },
        );
      }
      if (url === "/api/feed?limit=10") {
        return new Response(JSON.stringify(makeFeedResponse([invitedPost], null)), {
          status: 200,
        });
      }
      if (url === "/api/preferences") {
        return new Response(
          JSON.stringify({ version: 1, preferences: DEFAULT_USER_PREFERENCES }),
          { status: 200 },
        );
      }
      if (url === "/api/saved") {
        return new Response(JSON.stringify({ items: [] }), { status: 200 });
      }
      if (url === "/api/progress") {
        return new Response(
          JSON.stringify({
            totals: { unseen: 1, exposed: 0, familiar: 0, understood: 0, retained: 0, applied: 0 },
            total_concepts: 1,
            due_reviews: 0,
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    harness = await createDomHarness({ onLine: true });
    vi.stubGlobal("fetch", fetchMock);

    await act(async () => {
      harness!.root.render(
        React.createElement(XcuraShell, {
          initialArticles: M1_FIXTURE_ARTICLES,
          initialSavedIds: INITIAL_SAVED_BOOKMARK_IDS,
          curriculum,
          curatedPaths: CURATED_PATHS,
          dailyFeedMax: 100,
          initialDay: "2026-12-19",
        }),
      );
      await flushPromises();
    });

    const signInTrigger = harness.container.querySelector(".btn-auth") as HTMLButtonElement;
    await act(async () => {
      signInTrigger.click();
    });

    // Switch to Register with invite tab
    const registerTab = harness.container.querySelector("#auth-tab-register") as HTMLButtonElement;
    await act(async () => {
      registerTab.click();
    });

    const emailInput = harness.container.querySelector("#auth-email") as HTMLInputElement;
    const passwordInput = harness.container.querySelector("#auth-password") as HTMLInputElement;
    const inviteInput = harness.container.querySelector("#auth-invite-code") as HTMLInputElement;
    const form = harness.container.querySelector(".auth-form") as HTMLFormElement;
    expect(inviteInput).not.toBeNull();

    // Client-side validation for short password
    await act(async () => {
      setInputValue(harness!.dom, emailInput, "reader@xcura.local");
      setInputValue(harness!.dom, passwordInput, "short");
      setInputValue(harness!.dom, inviteInput, "BAD-CODE");
    });
    await act(async () => {
      form.dispatchEvent(new harness!.dom.window.Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(harness.container.querySelector('[role="alert"]')?.textContent).toContain(
      "at least 8 characters",
    );

    // Server-side 403 error for invalid invite code
    await act(async () => {
      setInputValue(harness!.dom, passwordInput, "StrongPass123!");
    });
    await act(async () => {
      form.dispatchEvent(new harness!.dom.window.Event("submit", { bubbles: true, cancelable: true }));
      await flushPromises();
    });
    expect(harness.container.querySelector('[role="alert"]')?.textContent).toContain(
      "Invite code is invalid or expired.",
    );

    // Valid invite code -> 201 -> closes modal and hydrates live feed
    await act(async () => {
      setInputValue(harness!.dom, inviteInput, "XCURA-INVITE-2026");
    });
    await act(async () => {
      form.dispatchEvent(new harness!.dom.window.Event("submit", { bubbles: true, cancelable: true }));
      await flushPromises();
    });

    expect(harness.container.querySelector('[role="dialog"]')).toBeNull();
    expect(harness.container.textContent).toContain("Invited Reader Live Article");
    expect(harness.container.textContent).toContain("Account created. Live feed loaded.");
    expect(harness.container.querySelector(".admin-back-link")).toBeNull();
  });
});
