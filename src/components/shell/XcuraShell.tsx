"use client";

import Link from "next/link";
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";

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
  FeedResponse,
  FixtureArticleRecord,
  MasteryEvidenceLevel,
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

type AuthModalMode = "login" | "register";

interface AuthApiResponse {
  ok?: boolean;
  user?: {
    id?: string;
    email?: string;
    role?: string;
    timezone?: string;
  } | null;
  code?: string;
  message?: string;
}

const FEED_REPLENISH_THRESHOLD = 2;

function buildInitialBookmarks(
  initialSavedIds: readonly string[],
  initialDay: string,
): BookmarkEntry[] {
  return initialSavedIds.map((articleId) => ({
    articleId,
    savedAt: `${initialDay}T08:00:00Z`,
    savedRevisionNumber: 1,
  }));
}

function getBrowserTimezone(): string | undefined {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return tz && tz.length > 0 && tz.length <= 64 ? tz : undefined;
  } catch {
    return undefined;
  }
}

function getAuthErrorFallback(status: number, mode: AuthModalMode): string {
  if (status === 401) return "Invalid email or password.";
  if (status === 403) return "Invalid or unavailable invite code.";
  if (status === 409) return "An account with this email already exists.";
  if (status === 429) return "Too many attempts. Please wait a moment and try again.";
  return mode === "register"
    ? "Registration failed. Check your invite code and details."
    : "Sign in failed. Please check your credentials.";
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
  const [prefsVersion, setPrefsVersion] = useState<number>(1);
  const [feedDay, setFeedDay] = useState<string>(initialDay);
  const [feedArticles, setFeedArticles] = useState<readonly FixtureArticleRecord[]>(initialArticles);
  const [dismissedIds, setDismissedIds] = useState<string[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [feedShortage, setFeedShortage] = useState<string | null>(null);
  const [isFeedLoading, setIsFeedLoading] = useState<boolean>(false);
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(false);
  const [isOwner, setIsOwner] = useState<boolean>(false);
  const [serverProgress, setServerProgress] = useState<{
    totals: Record<MasteryEvidenceLevel, number>;
    total_concepts: number;
    due_reviews: number;
  } | null>(null);

  // Invite-only sign-in / register modal state
  const [authModalOpen, setAuthModalOpen] = useState<boolean>(false);
  const [authMode, setAuthMode] = useState<AuthModalMode>("login");
  const [authEmail, setAuthEmail] = useState<string>("");
  const [authPassword, setAuthPassword] = useState<string>("");
  const [authInviteCode, setAuthInviteCode] = useState<string>("");
  const [authError, setAuthError] = useState<string | null>(null);
  const [authSubmitting, setAuthSubmitting] = useState<boolean>(false);

  const [bookmarks, setBookmarks] = useState<BookmarkEntry[]>(() =>
    buildInitialBookmarks(initialSavedIds, initialDay),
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
  const dismissedIdsRef = useRef<Set<string>>(new Set());
  const replenishingRef = useRef<boolean>(false);
  const sessionEpochRef = useRef<number>(0);
  const signInButtonRef = useRef<HTMLButtonElement | null>(null);
  const authEmailInputRef = useRef<HTMLInputElement | null>(null);

  const hydrateAuthenticatedSession = useCallback(
    async (isCancelled?: () => boolean): Promise<boolean> => {
      if (typeof fetch !== "function") return false;
      const requestEpoch = sessionEpochRef.current;
      const isStale = () => Boolean(isCancelled?.()) || sessionEpochRef.current !== requestEpoch;

      setIsFeedLoading(true);
      try {
        const [feedRes, prefsRes, savedRes, progressRes] = await Promise.all([
          fetch("/api/feed?limit=10", { credentials: "same-origin" }),
          fetch("/api/preferences", { credentials: "same-origin" }),
          fetch("/api/saved", { credentials: "same-origin" }),
          fetch("/api/progress", { credentials: "same-origin" }),
        ]);

        if (isStale()) return false;

        let feedLoaded = false;
        if (feedRes.ok) {
          const feedData = (await feedRes.json()) as FeedResponse;
          if (isStale()) return false;
          const liveArticles = Array.isArray(feedData.items)
            ? feedData.items.map((item) => item.article)
            : [];
          setFeedArticles(liveArticles);
          if (feedData.day) {
            setFeedDay(feedData.day);
          }
          setNextCursor(feedData.nextCursor ?? feedData.next_cursor ?? null);
          setFeedShortage(feedData.shortage ?? null);
          feedLoaded = true;
          if (liveArticles.length > 0) {
            try {
              window.localStorage.setItem(CACHED_FEED_STORAGE_KEY, JSON.stringify(liveArticles));
            } catch {
              // Ignore storage quota errors
            }
          }
        }

        if (prefsRes.ok) {
          const prefsData = (await prefsRes.json()) as {
            version: number;
            preferences: UserPreferences;
          };
          if (isStale()) return false;
          if (prefsData.preferences && validateUserPreferences(prefsData.preferences).valid) {
            setPreferences(prefsData.preferences);
            setPrefsVersion(prefsData.version);
            applyThemeToDocument(prefsData.preferences.theme);
          }
        }

        if (savedRes.ok) {
          const savedData = (await savedRes.json()) as {
            items?: Array<{
              articleId: string;
              savedAt: string;
              savedRevisionNumber: number;
            }>;
          };
          if (isStale()) return false;
          if (Array.isArray(savedData.items)) {
            setBookmarks(
              savedData.items.map((item) => ({
                articleId: item.articleId,
                savedAt: item.savedAt,
                savedRevisionNumber: item.savedRevisionNumber,
              })),
            );
          }
        }

        if (progressRes.ok) {
          const progData = (await progressRes.json()) as {
            totals: Record<MasteryEvidenceLevel, number>;
            total_concepts: number;
            due_reviews: number;
          };
          if (isStale()) return false;
          if (progData?.totals) {
            setServerProgress(progData);
          }
        }

        return feedLoaded;
      } catch {
        // Stay cleanly on cached/fixture snapshot
        return false;
      } finally {
        if (!isStale()) {
          setIsFeedLoading(false);
        }
      }
    },
    [],
  );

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

      // Hydrate from live authenticated PostgreSQL APIs when online
      void (async () => {
        const mountEpoch = sessionEpochRef.current;
        try {
          const meRes = await fetch("/api/auth/me", { credentials: "same-origin" });
          if (!meRes.ok || cancelled || sessionEpochRef.current !== mountEpoch) return;
          const me = (await meRes.json()) as {
            authenticated?: boolean;
            user?: { role?: string } | null;
          };
          if (!me.authenticated || cancelled || sessionEpochRef.current !== mountEpoch) return;

          sessionEpochRef.current += 1;
          setIsAuthenticated(true);
          setIsOwner(me.user?.role === "owner");
          await hydrateAuthenticatedSession(() => cancelled);
        } catch {
          // Stay cleanly on cached/fixture snapshot
        }
      })();
    }

    return () => {
      cancelled = true;
    };
  }, [initialArticles, hydrateAuthenticatedSession]);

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
        credentials: "same-origin",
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

    if (isAuthenticated && !isOffline) {
      const requestEpoch = sessionEpochRef.current;
      void (async () => {
        try {
          const res = await fetch("/api/preferences", {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            credentials: "same-origin",
            body: JSON.stringify({
              version: prefsVersion,
              ...next,
            }),
          });
          if (sessionEpochRef.current !== requestEpoch) return;
          if (res.ok) {
            const data = (await res.json()) as { version: number };
            if (sessionEpochRef.current !== requestEpoch) return;
            setPrefsVersion(data.version);
          } else if (res.status === 409) {
            const latest = await fetch("/api/preferences", { credentials: "same-origin" });
            if (sessionEpochRef.current !== requestEpoch) return;
            if (latest.ok) {
              const latestData = (await latest.json()) as {
                version: number;
                preferences: UserPreferences;
              };
              if (sessionEpochRef.current !== requestEpoch) return;
              setPrefsVersion(latestData.version);
              setPreferences(latestData.preferences);
              setSyncNotice("Settings were updated on another device; refreshed latest version.");
            }
          }
        } catch {
          // Keep local preference update
        }
      })();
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
    if (isAuthenticated && !isOffline) {
      void fetch(`/api/saved/${encodeURIComponent(record.id)}`, {
        method: alreadySaved ? "DELETE" : "PUT",
        credentials: "same-origin",
      }).catch(() => {});
    }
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
    if (isAuthenticated && !isOffline) {
      void fetch(`/api/saved/${encodeURIComponent(articleId)}`, {
        method: "DELETE",
        credentials: "same-origin",
      }).catch(() => {});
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
    const assessment = record.payload.assessment;
    if (!assessment) return;

    if (isAuthenticated && !isOffline) {
      const requestEpoch = sessionEpochRef.current;
      void (async () => {
        try {
          const res = await fetch(`/api/assessments/${encodeURIComponent(record.id)}/answer`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            credentials: "same-origin",
            body: JSON.stringify({
              choice: optionIndex,
              question_version: 1,
              revealed_before_answer: false,
            }),
          });
          if (sessionEpochRef.current !== requestEpoch) return;
          if (res.ok) {
            const data = (await res.json()) as {
              correct: boolean;
              explanation: string;
              answered_day: string;
            };
            if (sessionEpochRef.current !== requestEpoch) return;
            setAssessments((prev) => ({
              ...prev,
              [record.id]: {
                articleId: record.id,
                revisionId: record.revisionId,
                selectedOption: optionIndex,
                correct: data.correct,
                answeredDay: data.answered_day,
                explanation: data.explanation,
              },
            }));
            const progRes = await fetch("/api/progress", { credentials: "same-origin" });
            if (sessionEpochRef.current !== requestEpoch) return;
            if (progRes.ok) {
              const progData = (await progRes.json()) as {
                totals: Record<MasteryEvidenceLevel, number>;
                total_concepts: number;
                due_reviews: number;
              };
              if (sessionEpochRef.current !== requestEpoch) return;
              if (progData?.totals) setServerProgress(progData);
            }
          }
        } catch {
          // Offline/error fallback
        }
      })();
      return;
    }

    const correct = optionIndex === assessment.correct_option;
    setAssessments((prev) => ({
      ...prev,
      [record.id]: {
        articleId: record.id,
        revisionId: record.revisionId,
        selectedOption: optionIndex,
        correct,
        answeredDay: feedDay,
        explanation: assessment.explanation,
      },
    }));
    recordInteraction(record, "assessment_answer", { selected_option: optionIndex });
  };

  const replenishLiveFeed = useCallback(
    async (cursorOverride?: string | null) => {
      if (!isAuthenticated || isOffline || typeof fetch !== "function") return;
      if (typeof window !== "undefined" && !window.navigator.onLine) return;
      if (replenishingRef.current) return;

      const requestEpoch = sessionEpochRef.current;
      const isStale = () => sessionEpochRef.current !== requestEpoch;

      replenishingRef.current = true;
      setIsFeedLoading(true);
      try {
        const cursorToUse = cursorOverride !== undefined ? cursorOverride : nextCursor;
        const url = cursorToUse
          ? `/api/feed?cursor=${encodeURIComponent(cursorToUse)}&limit=10`
          : "/api/feed?limit=10";
        const res = await fetch(url, { credentials: "same-origin" });

        if (isStale()) return;

        if (res.status === 409) {
          setSyncNotice("A new feed day has started. Refresh the feed when ready.");
          setNextCursor(null);
          return;
        }

        if (res.ok) {
          const data = (await res.json()) as FeedResponse;
          if (isStale()) return;
          const fetched = Array.isArray(data.items)
            ? data.items.map((item) => item.article)
            : [];
          setFeedArticles((prev) => {
            const seen = new Set(prev.map((a) => a.id));
            const additions = fetched.filter(
              (a) => !seen.has(a.id) && !dismissedIdsRef.current.has(a.id),
            );
            const merged = [...prev, ...additions];
            if (merged.length > 0) {
              try {
                window.localStorage.setItem(CACHED_FEED_STORAGE_KEY, JSON.stringify(merged));
              } catch {
                // Ignore storage quota errors
              }
            }
            return merged;
          });
          if (data.day) {
            setFeedDay(data.day);
          }
          setNextCursor(data.nextCursor ?? data.next_cursor ?? null);
          setFeedShortage(data.shortage ?? null);
        }
      } catch {
        // Ignore transient network errors; keep local feed intact
      } finally {
        if (!isStale()) {
          replenishingRef.current = false;
          setIsFeedLoading(false);
        }
      }
    },
    [isAuthenticated, isOffline, nextCursor],
  );

  const handleLoadMoreFeed = () => {
    if (!isAuthenticated || isOffline || !nextCursor) return;
    void replenishLiveFeed(nextCursor);
  };

  const handleRefreshLiveFeed = () => {
    if (!isAuthenticated || isOffline) return;
    dismissedIdsRef.current = new Set();
    setDismissedIds([]);
    setNextCursor(null);
    void hydrateAuthenticatedSession();
  };

  // Active feed excludes withdrawn articles, completed/skipped posts, and domains weighted 0
  const dismissedIdSet = useMemo(() => new Set(dismissedIds), [dismissedIds]);

  const visibleFeedArticles = useMemo(() => {
    return feedArticles.filter((record) => {
      if (record.withdrawn) return false;
      if (dismissedIdSet.has(record.id)) return false;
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
  }, [feedArticles, dismissedIdSet, preferences]);

  const handleCycleOutArticle = useCallback(
    (record: FixtureArticleRecord, action: "complete" | "skip") => {
      const remainingAfterDismiss = visibleFeedArticles.filter(
        (item) => item.id !== record.id,
      ).length;

      dismissedIdsRef.current.add(record.id);
      setDismissedIds((prev) => (prev.includes(record.id) ? prev : [...prev, record.id]));

      recordInteraction(record, action);

      if (isAuthenticated && !isOffline && remainingAfterDismiss <= FEED_REPLENISH_THRESHOLD) {
        void replenishLiveFeed();
      }
    },
    [isAuthenticated, isOffline, recordInteraction, replenishLiveFeed, visibleFeedArticles],
  );

  const handleCompleteArticle = useCallback(
    (record: FixtureArticleRecord) => {
      handleCycleOutArticle(record, "complete");
    },
    [handleCycleOutArticle],
  );

  const handleSkipArticle = useCallback(
    (record: FixtureArticleRecord) => {
      handleCycleOutArticle(record, "skip");
    },
    [handleCycleOutArticle],
  );

  const openAuthModal = (mode: AuthModalMode = "login") => {
    setAuthMode(mode);
    setAuthError(null);
    setAuthModalOpen(true);
  };

  const closeAuthModal = useCallback(() => {
    setAuthModalOpen(false);
    setAuthError(null);
    setAuthPassword("");
    setAuthInviteCode("");
    requestAnimationFrame(() => {
      signInButtonRef.current?.focus();
    });
  }, []);

  // Focus email input on modal open & close on Escape (U01)
  useEffect(() => {
    if (!authModalOpen) return;
    authEmailInputRef.current?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeAuthModal();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [authModalOpen, closeAuthModal]);

  const handleSwitchAuthMode = (nextMode: AuthModalMode) => {
    if (nextMode === authMode) return;
    setAuthMode(nextMode);
    setAuthError(null);
    requestAnimationFrame(() => {
      authEmailInputRef.current?.focus();
    });
  };

  const handleAuthSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (authSubmitting) return;

    const trimmedEmail = authEmail.trim();
    const trimmedInvite = authInviteCode.trim();

    if (!trimmedEmail || !authPassword) {
      setAuthError("Email and password are required.");
      return;
    }

    if (authMode === "register") {
      if (authPassword.length < 8) {
        setAuthError("Password must be at least 8 characters.");
        return;
      }
      if (trimmedInvite.length < 4) {
        setAuthError("A valid invite code is required to register.");
        return;
      }
    }

    setAuthSubmitting(true);
    setAuthError(null);

    try {
      const endpoint = authMode === "register" ? "/api/auth/register" : "/api/auth/login";
      const payload =
        authMode === "register"
          ? {
              email: trimmedEmail,
              password: authPassword,
              invite_code: trimmedInvite,
              ...(getBrowserTimezone() ? { timezone: getBrowserTimezone() } : {}),
            }
          : {
              email: trimmedEmail,
              password: authPassword,
            };

      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(payload),
      });

      let body: AuthApiResponse | null = null;
      try {
        body = (await res.json()) as AuthApiResponse;
      } catch {
        body = null;
      }

      if (!res.ok) {
        setAuthError(body?.message || getAuthErrorFallback(res.status, authMode));
        return;
      }

      const authEpoch = ++sessionEpochRef.current;
      replenishingRef.current = false;
      setIsAuthenticated(true);
      setIsOwner(body?.user?.role === "owner");
      dismissedIdsRef.current = new Set();
      setDismissedIds([]);
      setAuthModalOpen(false);
      setAuthPassword("");
      setAuthInviteCode("");
      setAuthError(null);

      const feedLoaded = await hydrateAuthenticatedSession();
      if (sessionEpochRef.current !== authEpoch) {
        return;
      }
      if (feedLoaded) {
        setSyncNotice(
          authMode === "register"
            ? "Account created. Live feed loaded."
            : "Signed in. Live feed loaded.",
        );
      } else {
        setSyncNotice(
          authMode === "register"
            ? "Account created. Live feed unavailable right now — showing cached posts."
            : "Signed in. Live feed unavailable right now — showing cached posts.",
        );
      }
    } catch {
      setAuthError("Unable to reach authentication service. Check your connection and try again.");
    } finally {
      setAuthSubmitting(false);
    }
  };

  const handleSignOut = async () => {
    sessionEpochRef.current += 1;
    replenishingRef.current = false;
    setIsFeedLoading(false);

    try {
      await fetch("/api/auth/logout", {
        method: "POST",
        credentials: "same-origin",
      });
    } catch {
      // Proceed with local session teardown even if offline
    }

    setIsAuthenticated(false);
    setIsOwner(false);
    setServerProgress(null);
    setNextCursor(null);
    setFeedShortage(null);
    dismissedIdsRef.current = new Set();
    setDismissedIds([]);
    setFeedArticles(initialArticles);
    setFeedDay(initialDay);
    setBookmarks(buildInitialBookmarks(initialSavedIds, initialDay));
    setAssessments({});
    setPreferences(DEFAULT_USER_PREFERENCES);
    setPrefsVersion(1);
    applyThemeToDocument(DEFAULT_USER_PREFERENCES.theme);
    setAuthEmail("");
    setAuthPassword("");
    setAuthInviteCode("");
    setAuthError(null);
    try {
      window.localStorage.setItem(CACHED_FEED_STORAGE_KEY, JSON.stringify(initialArticles));
      window.localStorage.removeItem(PREFS_STORAGE_KEY);
      window.localStorage.removeItem(BOOKMARKS_STORAGE_KEY);
    } catch {
      // Ignore storage quota errors
    }
    setSyncNotice("Signed out. Showing reviewed static fixtures.");
  };

  return (
    <div className="xcura-app">
      <header className="sticky-header">
        <div className="header-inner">
          <div className="brand-group">
            <h1 className="brand-wordmark">xcura</h1>
            <span className="header-day-badge" aria-label={`Feed day ${feedDay}`}>
              {feedDay}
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
            {isOwner && (
              <Link href="/admin" className="btn-secondary admin-back-link">
                Admin
              </Link>
            )}
            {isAuthenticated ? (
              <button
                type="button"
                className="btn-secondary btn-auth"
                onClick={() => {
                  void handleSignOut();
                }}
              >
                Sign out
              </button>
            ) : (
              <button
                ref={signInButtonRef}
                type="button"
                className="btn-secondary btn-auth"
                aria-haspopup="dialog"
                onClick={() => openAuthModal("login")}
              >
                Sign in
              </button>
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
              <span className="feed-mode-tag">
                {isAuthenticated
                  ? "PostgreSQL live feed · No AI required"
                  : "Reviewed static fixtures · No AI required"}
              </span>
            </div>

            {feedShortage && (
              <div className="status-banner" role="status">
                {feedShortage}
              </div>
            )}

            {visibleFeedArticles.length === 0 ? (
              <div className="empty-state-box">
                <p className="empty-state">
                  {isAuthenticated
                    ? "You are caught up on your active feed. Refresh to check for newly ranked posts or adjust your domain weights in the You tab."
                    : dismissedIds.length > 0
                      ? "You have cycled through all visible fixture posts."
                      : "No fixture articles match your current domain weights. Adjust your sliders in the You tab to include more domains."}
                </p>
                {isAuthenticated && !isOffline && (
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={isFeedLoading}
                    onClick={handleRefreshLiveFeed}
                  >
                    {isFeedLoading ? "Refreshing..." : "Refresh feed"}
                  </button>
                )}
                {!isAuthenticated && dismissedIds.length > 0 && (
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => {
                      dismissedIdsRef.current = new Set();
                      setDismissedIds([]);
                    }}
                  >
                    Reset fixtures
                  </button>
                )}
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
                    onComplete={handleCompleteArticle}
                    onSkip={handleSkipArticle}
                  />
                ))}
                {isAuthenticated && !isOffline && nextCursor && (
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={isFeedLoading}
                    onClick={handleLoadMoreFeed}
                  >
                    {isFeedLoading ? "Loading..." : "Load more posts"}
                  </button>
                )}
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
            serverProgress={serverProgress}
          />
        )}
      </main>

      {authModalOpen && (
        <div
          className="auth-modal-backdrop"
          role="presentation"
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              closeAuthModal();
            }
          }}
        >
          <div
            className="auth-modal-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="auth-modal-title"
            aria-describedby="auth-modal-desc"
          >
            <div className="auth-modal-header">
              <div>
                <h2 id="auth-modal-title" className="auth-modal-title">
                  {authMode === "login" ? "Sign in to xcura" : "Invite-only registration"}
                </h2>
                <p id="auth-modal-desc" className="auth-modal-desc">
                  {authMode === "login"
                    ? "Sign in to sync your live feed, bookmarks, and mastery progress."
                    : "Create an invite-only reader or owner account with your invite code."}
                </p>
              </div>
              <button
                type="button"
                className="btn-secondary auth-modal-close"
                aria-label="Close sign in dialog"
                onClick={closeAuthModal}
              >
                Close
              </button>
            </div>

            <div className="auth-mode-tabs" role="tablist" aria-label="Authentication mode">
              <button
                type="button"
                role="tab"
                id="auth-tab-login"
                aria-selected={authMode === "login"}
                className={`auth-mode-tab ${authMode === "login" ? "auth-mode-tab-active" : ""}`}
                onClick={() => handleSwitchAuthMode("login")}
              >
                Sign in
              </button>
              <button
                type="button"
                role="tab"
                id="auth-tab-register"
                aria-selected={authMode === "register"}
                className={`auth-mode-tab ${authMode === "register" ? "auth-mode-tab-active" : ""}`}
                onClick={() => handleSwitchAuthMode("register")}
              >
                Register with invite
              </button>
            </div>

            {authError && (
              <div className="auth-error" role="alert">
                {authError}
              </div>
            )}

            <form
              className="auth-form"
              onSubmit={(event) => {
                void handleAuthSubmit(event);
              }}
              noValidate
            >
              <label className="auth-field" htmlFor="auth-email">
                <span>Email</span>
                <input
                  ref={authEmailInputRef}
                  id="auth-email"
                  name="email"
                  type="email"
                  autoComplete="email"
                  required
                  value={authEmail}
                  onChange={(event) => setAuthEmail(event.target.value)}
                />
              </label>

              <label className="auth-field" htmlFor="auth-password">
                <span>Password</span>
                <input
                  id="auth-password"
                  name="password"
                  type="password"
                  autoComplete={authMode === "register" ? "new-password" : "current-password"}
                  required
                  minLength={authMode === "register" ? 8 : 1}
                  value={authPassword}
                  onChange={(event) => setAuthPassword(event.target.value)}
                />
              </label>

              {authMode === "register" && (
                <label className="auth-field" htmlFor="auth-invite-code">
                  <span>Invite code</span>
                  <input
                    id="auth-invite-code"
                    name="invite_code"
                    type="text"
                    autoComplete="off"
                    required
                    value={authInviteCode}
                    onChange={(event) => setAuthInviteCode(event.target.value)}
                  />
                </label>
              )}

              <div className="auth-modal-actions">
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={closeAuthModal}
                  disabled={authSubmitting}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn-primary"
                  disabled={authSubmitting}
                >
                  {authSubmitting
                    ? authMode === "register"
                      ? "Creating account..."
                      : "Signing in..."
                    : authMode === "register"
                      ? "Create account"
                      : "Sign in"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <nav className="bottom-nav" aria-label="Primary navigation">
        <div className="bottom-nav-inner">
          {(
            [
              { id: "feed", label: "Feed" },
              { id: "explore", label: "Explore" },
              { id: "saved", label: "Saved" },
              { id: "you", label: "You" },
            ] as const
          ).map((tab) => {
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                className={`nav-tab ${isActive ? "nav-tab-active" : ""}`}
                aria-current={isActive ? "page" : undefined}
                onClick={() => switchTab(tab.id)}
              >
                <span className="nav-tab-icon" aria-hidden="true">
                  {tab.id === "feed" && (
                    <svg width="24" height="24" viewBox="0 0 24 24" fill={isActive ? "currentColor" : "none"} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                      <polyline points="9 22 9 12 15 12 15 22" />
                    </svg>
                  )}
                  {tab.id === "explore" && (
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={isActive ? "2.4" : "2"} strokeLinecap="round" strokeLinejoin="round">
                      <circle cx="11" cy="11" r="8" />
                      <path d="m21 21-4.3-4.3" />
                    </svg>
                  )}
                  {tab.id === "saved" && (
                    <svg width="24" height="24" viewBox="0 0 24 24" fill={isActive ? "currentColor" : "none"} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z" />
                    </svg>
                  )}
                  {tab.id === "you" && (
                    <svg width="24" height="24" viewBox="0 0 24 24" fill={isActive ? "currentColor" : "none"} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <circle cx="12" cy="8" r="4" />
                      <path d="M20 21a8 8 0 0 0-16 0" />
                    </svg>
                  )}
                </span>
                <span className="nav-tab-label">{tab.label}</span>
                {tab.id === "saved" && bookmarks.length > 0 && (
                  <span className="nav-badge" aria-label={`${bookmarks.length} saved`}>
                    {bookmarks.length}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </nav>
    </div>
  );
}
