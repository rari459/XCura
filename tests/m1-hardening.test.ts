import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { XcuraShell } from "@/components/shell/XcuraShell";
import { loadSeedCurriculum } from "@/lib/fixtures";
import {
  CURATED_PATHS,
  INITIAL_SAVED_BOOKMARK_IDS,
  M1_FIXTURE_ARTICLES,
} from "@/lib/fixtures/m1-articles";
import { OFFLINE_QUEUE_STORAGE_KEY } from "@/lib/ui/offline-queue";
import type { OfflineQueuedEvent, UserPreferences } from "@/lib/ui/types";

const PREFS_STORAGE_KEY = "xcura.m1.preferences.v1";

interface DomHarness {
  dom: JSDOM;
  container: HTMLDivElement;
  root: Root;
  cleanup: () => Promise<void>;
}

function createDomHarness(options?: { onLine?: boolean }): DomHarness {
  const dom = new JSDOM("<!DOCTYPE html><html lang='en'><body><div id='root'></div></body></html>", {
    pretendToBeVisual: true,
    url: "http://127.0.0.1:3000/",
  });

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
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("navigator", dom.window.navigator);
  vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
  vi.stubGlobal("HTMLInputElement", dom.window.HTMLInputElement);
  vi.stubGlobal("HTMLSelectElement", dom.window.HTMLSelectElement);
  vi.stubGlobal("Event", dom.window.Event);
  vi.stubGlobal("MouseEvent", dom.window.MouseEvent);
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  });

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

function flushPromises(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("M1 Hardening — YouTab theme sync, 5xx event queueing & SW feed priming", () => {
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

  it("syncs YouTab draft.theme with XcuraShell header toggle and preserves theme on Save preferences", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    harness = createDomHarness({ onLine: true });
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

    // Switch to the You tab
    const youTabBtn = Array.from(harness.container.querySelectorAll("nav.bottom-nav button")).find(
      (btn) => btn.textContent?.includes("You"),
    ) as HTMLButtonElement | undefined;
    expect(youTabBtn).toBeDefined();

    await act(async () => {
      youTabBtn!.click();
    });

    const themeSelect = harness.container.querySelector("#pref-theme") as HTMLSelectElement;
    const headerThemeBtn = harness.container.querySelector(".btn-theme") as HTMLButtonElement;
    expect(themeSelect).toBeTruthy();
    expect(headerThemeBtn).toBeTruthy();
    expect(themeSelect.value).toBe("system");

    // Cycle header theme button: system -> light
    await act(async () => {
      headerThemeBtn.click();
    });

    expect(headerThemeBtn.textContent).toBe("Theme: Light");
    expect(themeSelect.value).toBe("light");
    expect(harness.dom.window.document.documentElement.getAttribute("data-theme")).toBe("light");

    // Make an unrelated draft edit (toggle assessments checkbox) then cycle header again: light -> dark
    const assessmentsCheckbox = harness.container.querySelector(
      "#pref-assessments",
    ) as HTMLInputElement;
    expect(assessmentsCheckbox.checked).toBe(true);

    await act(async () => {
      assessmentsCheckbox.click();
    });
    expect(assessmentsCheckbox.checked).toBe(false);

    await act(async () => {
      headerThemeBtn.click();
    });

    // Header toggle synced draft.theme to "dark" while preserving the unsaved assessments toggle
    expect(headerThemeBtn.textContent).toBe("Theme: Dark");
    expect(themeSelect.value).toBe("dark");
    expect(assessmentsCheckbox.checked).toBe(false);

    // Submit "Save preferences" — must keep "dark" (not revert to "system") and persist assessments=false
    const saveBtn = Array.from(harness.container.querySelectorAll("button[type='submit']")).find(
      (btn) => btn.textContent?.includes("Save preferences"),
    ) as HTMLButtonElement;
    expect(saveBtn).toBeTruthy();

    await act(async () => {
      saveBtn.click();
    });

    expect(headerThemeBtn.textContent).toBe("Theme: Dark");
    expect(themeSelect.value).toBe("dark");
    expect(harness.dom.window.document.documentElement.getAttribute("data-theme")).toBe("dark");

    const storedPrefs = JSON.parse(
      harness.dom.window.localStorage.getItem(PREFS_STORAGE_KEY) ?? "{}",
    ) as Partial<UserPreferences>;
    expect(storedPrefs.theme).toBe("dark");
    expect(storedPrefs.assessments).toBe(false);
  });

  it("queues interactions into offlineQueue when POST /api/events returns HTTP 5xx, but not on 4xx", async () => {
    let eventStatus = 503;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/events") {
        return new Response(JSON.stringify({ ok: false }), { status: eventStatus });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    harness = createDomHarness({ onLine: true });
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

    // Click Like on the first article while /api/events responds with 503
    const actionButtons = Array.from(
      harness.container.querySelectorAll(".card-actions button.btn-action"),
    ) as HTMLButtonElement[];
    const firstLikeBtn = actionButtons.find((btn) => btn.textContent?.trim() === "Like");
    expect(firstLikeBtn).toBeTruthy();

    await act(async () => {
      firstLikeBtn!.click();
      await flushPromises();
    });

    const queuedAfter503 = JSON.parse(
      harness.dom.window.localStorage.getItem(OFFLINE_QUEUE_STORAGE_KEY) ?? "[]",
    ) as OfflineQueuedEvent[];
    expect(queuedAfter503).toHaveLength(1);
    expect(queuedAfter503[0]?.type).toBe("like");
    expect(harness.container.querySelector(".sync-pill")?.textContent).toContain("1 pending sync");

    // A 400 response should NOT enqueue an additional event
    eventStatus = 400;
    const firstSaveBtn = actionButtons.find(
      (btn) => btn.textContent?.trim() === "Save" || btn.textContent?.trim() === "Saved",
    );
    expect(firstSaveBtn).toBeTruthy();

    await act(async () => {
      firstSaveBtn!.click();
      await flushPromises();
    });

    const queuedAfter400 = JSON.parse(
      harness.dom.window.localStorage.getItem(OFFLINE_QUEUE_STORAGE_KEY) ?? "[]",
    ) as OfflineQueuedEvent[];
    expect(queuedAfter400).toHaveLength(1);
  });

  it("primes SW /api/feed cache with a non-blocking GET on mount when online, and skips when offline", async () => {
    const fetchOnline = vi.fn(async () => new Response(JSON.stringify({ items: [] }), { status: 200 }));
    harness = createDomHarness({ onLine: true });
    vi.stubGlobal("fetch", fetchOnline);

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

    expect(fetchOnline).toHaveBeenCalledWith("/api/feed", { method: "GET" });

    await harness.cleanup();
    harness = null;

    const fetchOffline = vi.fn(async () => new Response(JSON.stringify({ items: [] }), { status: 200 }));
    harness = createDomHarness({ onLine: false });
    vi.stubGlobal("fetch", fetchOffline);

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

    expect(fetchOffline).not.toHaveBeenCalled();
  });
});

describe("M1 Hardening — Service Worker (public/sw.js) cold-offline cache-miss fallbacks", () => {
  type SwFetchEvent = {
    request: { method: string; url: string; mode: string };
    respondWith: (promise: Promise<Response>) => void;
  };

  function loadServiceWorker(opts: {
    fetchImpl: (req: unknown) => Promise<Response>;
    feedCacheMatch?: (req: unknown) => Promise<Response | undefined>;
    globalCacheMatch?: (req: unknown) => Promise<Response | undefined>;
  }) {
    const listeners: Record<string, Array<(event: SwFetchEvent) => void>> = {};

    const selfMock = {
      location: { origin: "http://127.0.0.1:3000" },
      skipWaiting: () => Promise.resolve(),
      clients: { claim: () => Promise.resolve() },
      addEventListener: (type: string, fn: (event: SwFetchEvent) => void) => {
        listeners[type] = listeners[type] ?? [];
        listeners[type]!.push(fn);
      },
    };

    const cachesMock = {
      open: async () => ({
        addAll: async () => {},
        put: async () => {},
        match: async (req: unknown) => (opts.feedCacheMatch ? opts.feedCacheMatch(req) : undefined),
      }),
      keys: async () => [],
      delete: async () => true,
      match: async (req: unknown) => (opts.globalCacheMatch ? opts.globalCacheMatch(req) : undefined),
    };

    const swCode = fs.readFileSync(path.join(process.cwd(), "public/sw.js"), "utf8");
    const sandbox = {
      self: selfMock,
      caches: cachesMock,
      fetch: opts.fetchImpl,
      Response,
      URL,
    };

    vm.runInNewContext(swCode, sandbox);

    return {
      dispatchFetch: async (request: { method: string; url: string; mode: string }) => {
        let responsePromise: Promise<Response> | null = null;
        const event: SwFetchEvent = {
          request,
          respondWith: (p) => {
            responsePromise = p;
          },
        };
        for (const listener of listeners.fetch ?? []) {
          listener(event);
        }
        expect(responsePromise, "Expected SW fetch handler to call event.respondWith").not.toBeNull();
        return await responsePromise!;
      },
    };
  }

  it("returns 503 JSON { ok: false, offline: true } on /api/feed cold-offline cache miss", async () => {
    const sw = loadServiceWorker({
      fetchImpl: async () => {
        throw new TypeError("Failed to fetch");
      },
      feedCacheMatch: async () => undefined,
    });

    const response = await sw.dispatchFetch({
      method: "GET",
      url: "http://127.0.0.1:3000/api/feed",
      mode: "cors",
    });

    expect(response).toBeInstanceOf(Response);
    expect(response.status).toBe(503);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual({ ok: false, offline: true });
  });

  it("returns cached /api/feed response when offline and cache is populated", async () => {
    const cachedFeed = new Response(JSON.stringify({ items: [{ position: 1 }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

    const sw = loadServiceWorker({
      fetchImpl: async () => {
        throw new TypeError("Failed to fetch");
      },
      feedCacheMatch: async () => cachedFeed,
    });

    const response = await sw.dispatchFetch({
      method: "GET",
      url: "http://127.0.0.1:3000/api/feed",
      mode: "cors",
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ items: [{ position: 1 }] });
  });

  it("falls back to Response.error() on cold-offline navigate and static asset cache misses", async () => {
    const sw = loadServiceWorker({
      fetchImpl: async () => {
        throw new TypeError("Failed to fetch");
      },
      globalCacheMatch: async () => undefined,
    });

    const navResponse = await sw.dispatchFetch({
      method: "GET",
      url: "http://127.0.0.1:3000/",
      mode: "navigate",
    });
    expect(navResponse).toBeInstanceOf(Response);
    expect(navResponse.type).toBe("error");

    const staticResponse = await sw.dispatchFetch({
      method: "GET",
      url: "http://127.0.0.1:3000/_next/static/chunks/app.js",
      mode: "no-cors",
    });
    expect(staticResponse).toBeInstanceOf(Response);
    expect(staticResponse.type).toBe("error");
  });
});
