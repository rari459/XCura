"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ExploreTab } from "@/components/explore/ExploreTab";
import { ArticleCard } from "@/components/feed/ArticleCard";
import { SavedTab } from "@/components/saved/SavedTab";
import { YouTab } from "@/components/you/YouTab";
import {
  createClientEventId,
  enqueueOfflineEvent,
  flushOfflineQueue,
  loadOfflineQueue,
  saveOfflineQueue,
} from "@/lib/ui/offline-queue";
import { DEFAULT_USER_PREFERENCES, validateUserPreferences } from "@/lib/ui/preferences";
import type {
  AssessmentRecord,
  BookmarkEntry,
  CuratedPath,
  CurriculumNode,
  FixtureArticleRecord,
  OfflineQueuedEvent,
  QueuedEventType,
  TabId,
  ThemePreference,
  UserPreferences,
} from "@/lib/ui/types";

const PREFS_STORAGE_KEY = "xcura.m1.preferences.v1";
const BOOKMARKS_STORAGE_KEY = "xcura.m1.bookmarks.v1";
const LIKES_STORAGE_KEY = "xcura.m1.likes.v1";
const CACHED_FEED_STORAGE_KEY = "xcura.m1.cached_feed.v1";
const SLIDES_STORAGE_KEY = "xcura.m1.slide_positions.v1";

interface XcuraShellProps {
  initialArticles: readonly FixtureArticleRecord[];
  initialSavedIds: readonly string[];
  curriculum: readonly CurriculumNode[];
  curatedPaths: readonly CuratedPath[];
  dailyFeedMax: number;
  initialDay: string;
}

const THEME_CYCLE: readonly ThemePreference[] = ["system", "light", "dark"];

const THEME_LABELS: Record<ThemePreference, string> = {
  system: "Theme: System",
  light: "Theme: Light",
  dark: "Theme: Dark",
};

function applyThemeToDocument(theme: ThemePreference) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (theme === "system") {
    root.removeAttribute("data-theme");
  } else {
    root.setAttribute("data-theme", theme);
  }
}

export function XcuraShell({
  initialArticles,
  initialSavedIds,
  curriculum,
  curatedPaths,
  dailyFeedMax,
  initialDay,
}: XcuraShellProps) {
  const [activeTab, setActiveTab] = useState<TabId>("feed");
  const [preferences, setPreferences] = useState<UserPreferences>(DEFAULT_USER_PREFERENCES);
  const [feedArticles, setFeedArticles] = useState<readonly FixtureArticleRecord[]>(initialArticles);

  const [bookmarks, setBookmarks] = useState<BookmarkEntry[]>(() =>
    initialSavedIds.map((articleId) => ({
      articleId,
      savedAt: `${initialDay}T08:00:00Z`,
      savedRevisionNumber: 1,
    })),
  );
  const [likedIds, setLikedIds] = useState<string[]>([]);
  const [slideIndices, setSlideIndices] = useState<Record<string, number>>({});
  const [maxViewedSlides, setMaxViewedSlides] = useState<Record<string, number>>({});
  const [assessments, setAssessments] = useState<Record<string, AssessmentRecord>>({});

  const [isOffline, setIsOffline] = useState<boolean>(false);
  const [offlineQueue, setOfflineQueue] = useState<OfflineQueuedEvent[]>([]);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);

  // Preserve scroll position per tab across navigation
  const tabScrollYRef = useRef<Record<TabId, number>>({
    feed: 0,
    explore: 0,
    saved: 0,
    you: 0,
  });

  // Hydrate client state safely after mount (avoids SSR hydration mismatch)
  useEffect(() => {
    let cancelled = false;

    queueMicrotask(() => {
      if (cancelled) return;
      try {
        const rawPrefs = window.localStorage.getItem(PREFS_STORAGE_KEY);
        if (rawPrefs) {
          const parsed = JSON.parse(rawPrefs) as UserPreferences;
          if (validateUserPreferences(parsed).valid) {
            setPreferences(parsed);
            applyThemeToDocument(parsed.theme);
          }
        }

        const rawBookmarks = window.localStorage.getItem(BOOKMARKS_STORAGE_KEY);
        if (rawBookmarks) {
          const parsed = JSON.parse(rawBookmarks) as BookmarkEntry[];
          if (Array.isArray(parsed)) setBookmarks(parsed);
        }

        const rawLikes = window.localStorage.getItem(LIKES_STORAGE_KEY);
        if (rawLikes) {
          const parsed = JSON.parse(rawLikes) as string[];
          if (Array.isArray(parsed)) setLikedIds(parsed);
        }

        const rawSlides = window.localStorage.getItem(SLIDES_STORAGE_KEY);
        if (rawSlides) {
          const parsed = JSON.parse(rawSlides) as Record<string, number>;
          if (parsed && typeof parsed === "object") {
            setSlideIndices(parsed);
            setMaxViewedSlides(parsed);
          }
        }

        setOfflineQueue(loadOfflineQueue());
      } catch {
        // Fall back cleanly to SSR defaults
      }

      setIsOffline(!window.navigator.onLine);
    });

    // Cache initial fixture feed for read-only offline mode
    try {
      window.localStorage.setItem(CACHED_FEED_STORAGE_KEY, JSON.stringify(initialArticles));
    } catch {
      // Ignore storage quota errors
    }

    // Register service worker for PWA static + feed caching
    if ("serviceWorker" in navigator && window.location.protocol !== "file:") {
      navigator.serviceWorker.register("/sw.js").catch(() => {
        // Non-fatal in headless/restricted environments
      });
    }

    // Prime SW /api/feed cache on mount when online (non-blocking)
    if (window.navigator.onLine && typeof fetch === "function") {
      fetch("/api/feed", { method: "GET" }).catch(() => {
        // Non-fatal; best-effort SW feed cache priming
      });
    }

    return () => {
      cancelled = true;
    };
  }, [initialArticles]);

  // Apply theme attribute whenever preference changes
  useEffect(() => {
    applyThemeToDocument(preferences.theme);
  }, [preferences.theme]);

  // Listen to online/offline transitions and flush idempotent queue on reconnect
  useEffect(() => {
    const handleOffline = () => {
      setIsOffline(true);
      setSyncNotice("Offline mode — reading cached feed. Interactions will sync on reconnect.");
      // Load cached feed snapshot if available (never allocates new offline slots)
      try {
        const cached = window.localStorage.getItem(CACHED_FEED_STORAGE_KEY);
        if (cached) {
          const parsed = JSON.parse(cached) as FixtureArticleRecord[];
          if (Array.isArray(parsed) && parsed.length > 0) {
            setFeedArticles(parsed);
          }
        }
      } catch {
        // Keep current feed in memory
      }
    };

    const handleOnline = async () => {
      setIsOffline(false);
      const currentQueue = loadOfflineQueue();
      if (currentQueue.length > 0) {
        const { flushedIds, remaining } = await flushOfflineQueue(currentQueue);
        saveOfflineQueue(remaining);
        setOfflineQueue(remaining);
        if (flushedIds.length > 0) {
          setSyncNotice(
            `Back online — synced ${flushedIds.length} queued interaction${flushedIds.length === 1 ? "" : "s"}.`,
          );
        }
      } else {
        setSyncNotice(null);
      }
    };

    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);
    return () => {
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
    };
  }, []);

  const recordInteraction = useCallback(
    (
      record: FixtureArticleRecord,
      type: QueuedEventType,
      extra?: { slide_index?: number; selected_option?: number },
    ) => {
      const event: OfflineQueuedEvent = {
        event_id: createClientEventId(),
        article_id: record.id,
        revision_id: record.revisionId,
        type,
        ...extra,
        client_at: new Date().toISOString(),
      };

      const offlineNow = typeof window !== "undefined" && !window.navigator.onLine;
      if (offlineNow || isOffline) {
        setOfflineQueue((prev) => {
          const updated = enqueueOfflineEvent(prev, event);
          saveOfflineQueue(updated);
          return updated;
        });
        return;
      }

      const enqueueForRetry = () => {
        setOfflineQueue((prev) => {
          const updated = enqueueOfflineEvent(prev, event);
          saveOfflineQueue(updated);
          return updated;
        });
      };

      // Online best-effort fire-and-forget; queue on network error or HTTP 5xx
      fetch("/api/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(event),
      })
        .then((res) => {
          if (!res.ok && res.status >= 500) {
            enqueueForRetry();
          }
        })
        .catch(() => {
          enqueueForRetry();
        });
    },
    [isOffline],
  );

  const switchTab = (nextTab: TabId) => {
    if (nextTab === activeTab) return;
    tabScrollYRef.current[activeTab] = window.scrollY;
    setActiveTab(nextTab);
    requestAnimationFrame(() => {
      const targetY = tabScrollYRef.current[nextTab] ?? 0;
      window.scrollTo({ top: targetY, behavior: "instant" as ScrollBehavior });
    });
  };

  const handleOpenArticle = (articleId: string) => {
    tabScrollYRef.current[activeTab] = window.scrollY;
    setActiveTab("feed");
    requestAnimationFrame(() => {
      const el = document.querySelector(`[data-article-id="${articleId}"]`);
      if (el) {
        const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        el.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
      }
    });
  };

  const handleSavePreferences = (next: UserPreferences) => {
    setPreferences(next);
    applyThemeToDocument(next.theme);
    try {
      window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage errors
    }
  };

  const handleCycleTheme = () => {
    const idx = THEME_CYCLE.indexOf(preferences.theme);
    const nextTheme = THEME_CYCLE[(idx + 1) % THEME_CYCLE.length] ?? "system";
    handleSavePreferences({ ...preferences, theme: nextTheme });
  };

  const handleSlideChange = (articleId: string, nextIndex: number) => {
    setSlideIndices((prev) => {
      const updated = { ...prev, [articleId]: nextIndex };
      try {
        window.localStorage.setItem(SLIDES_STORAGE_KEY, JSON.stringify(updated));
      } catch {
        // Ignore storage errors
      }
      return updated;
    });
    setMaxViewedSlides((prev) => ({
      ...prev,
      [articleId]: Math.max(prev[articleId] ?? 0, nextIndex),
    }));

    const record = feedArticles.find((a) => a.id === articleId);
    if (record) {
      recordInteraction(record, "slide_view", { slide_index: nextIndex });
    }
  };

  const bookmarkedIdSet = useMemo(
    () => new Set(bookmarks.map((b) => b.articleId)),
    [bookmarks],
  );
  const likedIdSet = useMemo(() => new Set(likedIds), [likedIds]);

  const handleToggleSave = (record: FixtureArticleRecord) => {
    const alreadySaved = bookmarkedIdSet.has(record.id);
    setBookmarks((prev) => {
      const updated = alreadySaved
        ? prev.filter((b) => b.articleId !== record.id)
        : [
            {
              articleId: record.id,
              savedAt: new Date().toISOString(),
              savedRevisionNumber: record.revisionNumber,
            },
            ...prev,
          ];
      try {
        window.localStorage.setItem(BOOKMARKS_STORAGE_KEY, JSON.stringify(updated));
      } catch {
        // Ignore storage errors
      }
      return updated;
    });
    recordInteraction(record, alreadySaved ? "unsave" : "save");
  };

  const handleRemoveBookmark = (articleId: string) => {
    const record = feedArticles.find((a) => a.id === articleId);
    setBookmarks((prev) => {
      const updated = prev.filter((b) => b.articleId !== articleId);
      try {
        window.localStorage.setItem(BOOKMARKS_STORAGE_KEY, JSON.stringify(updated));
      } catch {
        // Ignore storage errors
      }
      return updated;
    });
    if (record) {
      recordInteraction(record, "unsave");
    }
  };

  const handleToggleLike = (record: FixtureArticleRecord) => {
    const alreadyLiked = likedIdSet.has(record.id);
    setLikedIds((prev) => {
      const updated = alreadyLiked
        ? prev.filter((id) => id !== record.id)
        : [...prev, record.id];
      try {
        window.localStorage.setItem(LIKES_STORAGE_KEY, JSON.stringify(updated));
      } catch {
        // Ignore storage errors
      }
      return updated;
    });
    recordInteraction(record, alreadyLiked ? "unlike" : "like");
  };

  const handleAnswerAssessment = (
    record: FixtureArticleRecord,
    optionIndex: number,
  ) => {
    if (!record.payload.assessment) return;
    const correct = optionIndex === record.payload.assessment.correct_option;
    setAssessments((prev) => ({
      ...prev,
      [record.id]: {
        articleId: record.id,
        revisionId: record.revisionId,
        selectedOption: optionIndex,
        correct,
        answeredDay: initialDay,
      },
    }));
    recordInteraction(record, "assessment_answer", { selected_option: optionIndex });
  };

  // Active feed excludes withdrawn articles and domains explicitly weighted 0 in preferences
  const visibleFeedArticles = useMemo(() => {
    return feedArticles.filter((record) => {
      if (record.withdrawn) return false;
      if (record.payload.category === "discovery") {
        return preferences.cs_share < 1;
      }
      if (preferences.cs_share <= 0) return false;
      const domain = record.payload.domain as keyof UserPreferences["domain_weights"];
      if (domain in preferences.domain_weights) {
        return preferences.domain_weights[domain] > 0;
      }
      return true;
    });
  }, [feedArticles, preferences]);

  return (
    <div className="xcura-app">
      <header className="sticky-header">
        <div className="header-inner">
          <div className="brand-group">
            <h1 className="brand-wordmark">xcura</h1>
            <span className="header-day-badge" aria-label={`Feed day ${initialDay}`}>
              {initialDay}
            </span>
          </div>

          <div className="header-controls">
            {isOffline && (
              <span className="offline-pill" role="status">
                Offline{offlineQueue.length > 0 ? ` · ${offlineQueue.length} queued` : ""}
              </span>
            )}
            {!isOffline && offlineQueue.length > 0 && (
              <span className="sync-pill" role="status">
                {offlineQueue.length} pending sync
              </span>
            )}
            <button
              type="button"
              className="btn-theme"
              onClick={handleCycleTheme}
              aria-label={`Switch theme. Current: ${preferences.theme}`}
            >
              {THEME_LABELS[preferences.theme]}
            </button>
          </div>
        </div>
      </header>

      <main className="main-container" id="main-content">
        {syncNotice && (
          <div className="status-banner" role="status">
            {syncNotice}
          </div>
        )}

        {activeTab === "feed" && (
          <section className="feed-section" aria-label="Daily learning feed">
            <div className="feed-summary-bar">
              <span>
                Showing <strong>{visibleFeedArticles.length}</strong> of{" "}
                <strong>{dailyFeedMax}</strong> daily cap
              </span>
              <span className="feed-mode-tag">Reviewed static fixtures · No AI required</span>
            </div>

            {visibleFeedArticles.length === 0 ? (
              <div className="empty-state-box">
                <p className="empty-state">
                  No fixture articles match your current domain weights. Adjust your
                  sliders in the You tab to include more domains.
                </p>
              </div>
            ) : (
              <div className="feed-list">
                {visibleFeedArticles.map((record) => (
                  <ArticleCard
                    key={record.id}
                    record={record}
                    slideIndex={slideIndices[record.id] ?? 0}
                    onSlideChange={handleSlideChange}
                    saved={bookmarkedIdSet.has(record.id)}
                    liked={likedIdSet.has(record.id)}
                    onToggleSave={handleToggleSave}
                    onToggleLike={handleToggleLike}
                    assessmentsEnabled={preferences.assessments}
                    explanationsEnabled={preferences.recommendation_explanations}
                    assessmentRecord={assessments[record.id]}
                    onAnswerAssessment={handleAnswerAssessment}
                  />
                ))}
              </div>
            )}
          </section>
        )}

        {activeTab === "explore" && (
          <ExploreTab
            articles={feedArticles}
            curriculum={curriculum}
            curatedPaths={curatedPaths}
            bookmarks={bookmarks}
            onOpenArticle={handleOpenArticle}
          />
        )}

        {activeTab === "saved" && (
          <SavedTab
            articles={feedArticles}
            bookmarks={bookmarks}
            onRemoveBookmark={handleRemoveBookmark}
            onOpenArticle={handleOpenArticle}
          />
        )}

        {activeTab === "you" && (
          <YouTab
            preferences={preferences}
            onSavePreferences={handleSavePreferences}
            articles={feedArticles}
            viewedSlides={maxViewedSlides}
            assessments={assessments}
            totalCurriculumCount={curriculum.length}
          />
        )}
      </main>

      <nav className="bottom-nav" aria-label="Primary navigation">
        <div className="bottom-nav-inner">
          {(
            [
              { id: "feed", label: "Feed" },
              { id: "explore", label: "Explore" },
              { id: "saved", label: "Saved" },
              { id: "you", label: "You" },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={`nav-tab ${activeTab === tab.id ? "nav-tab-active" : ""}`}
              aria-current={activeTab === tab.id ? "page" : undefined}
              onClick={() => switchTab(tab.id)}
            >
              <span>{tab.label}</span>
              {tab.id === "saved" && bookmarks.length > 0 && (
                <span className="nav-badge" aria-label={`${bookmarks.length} saved`}>
                  {bookmarks.length}
                </span>
              )}
            </button>
          ))}
        </div>
      </nav>
    </div>
  );
}
