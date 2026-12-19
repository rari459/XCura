import fs from "node:fs";
import path from "node:path";

import axe from "axe-core";
import { JSDOM } from "jsdom";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { GET as getFeed } from "@/app/api/feed/route";
import { POST as postEvent } from "@/app/api/events/route";
import { ExploreTab } from "@/components/explore/ExploreTab";
import { SavedTab } from "@/components/saved/SavedTab";
import { XcuraShell } from "@/components/shell/XcuraShell";
import { VisualRenderer } from "@/components/visuals/VisualRenderer";
import { YouTab } from "@/components/you/YouTab";
import { createSessionForUser, createUserAccount } from "@/lib/auth";
import { getDbClient, resetDbClient } from "@/lib/db";
import { ensureDbReady } from "@/lib/db/bootstrap";
import { loadSeedCurriculum } from "@/lib/fixtures";
import {
  CURATED_PATHS,
  getActiveM1FeedArticles,
  INITIAL_SAVED_BOOKMARK_IDS,
  M1_FIXTURE_ARTICLES,
} from "@/lib/fixtures/m1-articles";
import { DEFAULT_USER_PREFERENCES } from "@/lib/ui/preferences";

async function runAxeOnMarkup(markup: string, title = "xcura test") {
  const dom = new JSDOM(
    `<!DOCTYPE html><html lang="en"><head><title>${title}</title></head><body>${markup}</body></html>`,
    { pretendToBeVisual: true, url: "http://127.0.0.1:3000/" },
  );

  // axe-core in JSDOM cannot compute canvas-based color contrast; disable only color-contrast in JSDOM
  // (full color-contrast is checked in Playwright Chromium via tests/e2e/m1-ui.spec.ts)
  const results = await axe.run(dom.window.document.documentElement as unknown as Element, {
    rules: {
      "color-contrast": { enabled: false },
    },
  });

  dom.window.close();
  return results;
}

describe("U01 — Automated axe-core accessibility & responsive CSS guarantees", () => {
  const curriculum = loadSeedCurriculum();
  const initialBookmarks = INITIAL_SAVED_BOOKMARK_IDS.map((articleId) => ({
    articleId,
    savedAt: "2026-12-19T08:00:00Z",
    savedRevisionNumber: 1,
  }));

  it("passes axe-core with zero violations on XcuraShell (Feed tab)", async () => {
    const html = renderToStaticMarkup(
      React.createElement(XcuraShell, {
        initialArticles: M1_FIXTURE_ARTICLES,
        initialSavedIds: INITIAL_SAVED_BOOKMARK_IDS,
        curriculum,
        curatedPaths: CURATED_PATHS,
        dailyFeedMax: 100,
        initialDay: "2026-12-19",
      }),
    );

    const results = await runAxeOnMarkup(html, "xcura — Feed");
    expect(results.violations, JSON.stringify(results.violations, null, 2)).toEqual([]);
  });

  it("passes axe-core with zero violations on Explore, Saved, and You/Settings tabs", async () => {
    const exploreHtml = `<main>${renderToStaticMarkup(
      React.createElement(ExploreTab, {
        articles: M1_FIXTURE_ARTICLES,
        curriculum,
        curatedPaths: CURATED_PATHS,
        bookmarks: initialBookmarks,
        onOpenArticle: () => {},
      }),
    )}</main>`;
    const exploreAxe = await runAxeOnMarkup(exploreHtml, "xcura — Explore");
    expect(exploreAxe.violations, JSON.stringify(exploreAxe.violations, null, 2)).toEqual([]);

    const savedHtml = `<main>${renderToStaticMarkup(
      React.createElement(SavedTab, {
        articles: M1_FIXTURE_ARTICLES,
        bookmarks: initialBookmarks,
        onRemoveBookmark: () => {},
        onOpenArticle: () => {},
      }),
    )}</main>`;
    expect(savedHtml).toContain("Withdrawn notice:");
    expect(savedHtml).toContain("Revision notice:");
    const savedAxe = await runAxeOnMarkup(savedHtml, "xcura — Saved");
    expect(savedAxe.violations, JSON.stringify(savedAxe.violations, null, 2)).toEqual([]);

    const youHtml = `<main>${renderToStaticMarkup(
      React.createElement(YouTab, {
        preferences: DEFAULT_USER_PREFERENCES,
        onSavePreferences: () => {},
        articles: M1_FIXTURE_ARTICLES,
        viewedSlides: {},
        assessments: {},
        totalCurriculumCount: curriculum.length,
      }),
    )}</main>`;
    const youAxe = await runAxeOnMarkup(youHtml, "xcura — You");
    expect(youAxe.violations, JSON.stringify(youAxe.violations, null, 2)).toEqual([]);
  });

  it("passes axe-core across all 11 data-only visual templates", async () => {
    const visuals = getActiveM1FeedArticles().flatMap((a) =>
      a.payload.slides
        .map((s) => s.visual)
        .filter((v): v is NonNullable<typeof v> => Boolean(v)),
    );
    expect(visuals.length).toBeGreaterThanOrEqual(11);

    const html = `<main><h1>Visuals</h1>${visuals
      .map((visual) =>
        renderToStaticMarkup(React.createElement(VisualRenderer, { visual, accent: "cs" })),
      )
      .join("\n")}</main>`;

    const results = await runAxeOnMarkup(html, "xcura — Visuals");
    expect(results.violations, JSON.stringify(results.violations, null, 2)).toEqual([]);
  });

  it("enforces responsive 640px cap, >=44px touch targets, pan-y gesture separation, themes, and reduced motion in CSS", () => {
    const css = fs.readFileSync(path.join(process.cwd(), "src/app/globals.css"), "utf8");
    expect(css).toContain('data-theme="light"');
    expect(css).toContain('data-theme="dark"');
    expect(css).toContain("@media (prefers-color-scheme: dark)");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain("max-width: 640px");
    expect(css).toContain("min-height: 44px");
    expect(css).toContain("touch-action: pan-y");
    expect(css).toContain("overflow-x: clip");
    expect(css).toContain("aspect-ratio:");
  });
});

describe("F09 — Standalone API endpoints & Offline PWA assets (no AI provider)", () => {
  it("GET /api/feed requires auth and serves validated PostgreSQL library without any AI provider", async () => {
    await resetDbClient();
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });

    const unauth = await getFeed(new Request("http://127.0.0.1:3000/api/feed"));
    expect(unauth.status).toBe(401);

    const user = await createUserAccount(db, {
      email: "f09-reader@xcura.local",
      password: "Password123!",
      role: "reader",
    });
    const session = await createSessionForUser(db, user.id);

    const res = await getFeed(
      new Request("http://127.0.0.1:3000/api/feed", {
        headers: { authorization: `Bearer ${session.token}` },
      }),
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      day: string;
      timezone: string;
      items: Array<{ position: number; article: { id: string; withdrawn?: boolean } }>;
      remaining: number;
    };
    expect(json.items.length).toBeGreaterThanOrEqual(4);
    expect(json.items.every((item) => !item.article.withdrawn)).toBe(true);
    await resetDbClient();
  });

  it("POST /api/events handles idempotent event deduplication in PostgreSQL without allocating offline slots", async () => {
    await resetDbClient();
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });

    const user = await createUserAccount(db, {
      email: "f09-events@xcura.local",
      password: "Password123!",
      role: "reader",
    });
    const session = await createSessionForUser(db, user.id);

    const payload = {
      event_id: "11111111-1111-4111-8111-111111111111",
      article_id: M1_FIXTURE_ARTICLES[0]!.id,
      type: "like",
      client_at: "2026-12-19T18:00:00Z",
    };

    const first = await postEvent(
      new Request("http://127.0.0.1:3000/api/events", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${session.token}`,
        },
        body: JSON.stringify(payload),
      }),
    );
    expect(first.status).toBe(200);
    const firstJson = (await first.json()) as {
      ok: boolean;
      deduplicated: boolean;
      allocated_offline_slots: number;
    };
    expect(firstJson.ok).toBe(true);
    expect(firstJson.deduplicated).toBe(false);
    expect(firstJson.allocated_offline_slots).toBe(0);

    const replay = await postEvent(
      new Request("http://127.0.0.1:3000/api/events", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${session.token}`,
        },
        body: JSON.stringify(payload),
      }),
    );
    expect(replay.status).toBe(200);
    const replayJson = (await replay.json()) as {
      ok: boolean;
      deduplicated: boolean;
      allocated_offline_slots: number;
    };
    expect(replayJson.ok).toBe(true);
    expect(replayJson.deduplicated).toBe(true);
    expect(replayJson.allocated_offline_slots).toBe(0);

    const bad = await postEvent(
      new Request("http://127.0.0.1:3000/api/events", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${session.token}`,
        },
        body: JSON.stringify({ event_id: "", type: "invalid" }),
      }),
    );
    expect(bad.status).toBe(400);
    await resetDbClient();
  });

  it("ships valid xcura PWA webmanifest and offline service worker", () => {
    const manifestRaw = fs.readFileSync(
      path.join(process.cwd(), "public/manifest.webmanifest"),
      "utf8",
    );
    const manifest = JSON.parse(manifestRaw) as {
      name: string;
      short_name: string;
      display: string;
      icons: Array<{ src: string }>;
    };
    expect(manifest.name).toBe("xcura");
    expect(manifest.short_name).toBe("xcura");
    expect(manifest.display).toBe("standalone");
    expect(manifest.icons.length).toBeGreaterThanOrEqual(2);

    for (const icon of manifest.icons) {
      const iconPath = path.join(process.cwd(), "public", icon.src.replace(/^\//, ""));
      expect(fs.existsSync(iconPath), `Missing icon file: ${icon.src}`).toBe(true);
    }

    const sw = fs.readFileSync(path.join(process.cwd(), "public/sw.js"), "utf8");
    expect(sw).toContain("/api/feed");
    expect(sw).toContain("xcura-static-v1");
    expect(sw).toContain("xcura-feed-v1");
  });
});
