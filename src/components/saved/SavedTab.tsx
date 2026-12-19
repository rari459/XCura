"use client";

import { useMemo, useState } from "react";

import type { BookmarkEntry, FixtureArticleRecord } from "@/lib/ui/types";

interface SavedTabProps {
  articles: readonly FixtureArticleRecord[];
  bookmarks: readonly BookmarkEntry[];
  onRemoveBookmark: (articleId: string) => void;
  onOpenArticle: (articleId: string) => void;
}

export function SavedTab({
  articles,
  bookmarks,
  onRemoveBookmark,
  onOpenArticle,
}: SavedTabProps) {
  const [query, setQuery] = useState("");

  const articleById = useMemo(
    () => new Map(articles.map((a) => [a.id, a])),
    [articles],
  );

  const normalizedQuery = query.trim().toLowerCase();

  const savedEntries = useMemo(() => {
    return bookmarks
      .map((entry) => ({
        entry,
        record: articleById.get(entry.articleId) ?? null,
      }))
      .filter(({ entry, record }) => {
        if (!normalizedQuery) return true;
        if (entry.articleId.toLowerCase().includes(normalizedQuery)) return true;
        if (!record) return false;
        return (
          record.payload.title.toLowerCase().includes(normalizedQuery) ||
          record.payload.domain.toLowerCase().includes(normalizedQuery) ||
          (record.payload.primary_concept?.toLowerCase().includes(normalizedQuery) ?? false) ||
          record.payload.takeaway.toLowerCase().includes(normalizedQuery)
        );
      });
  }, [bookmarks, articleById, normalizedQuery]);

  return (
    <section className="tab-section" aria-labelledby="saved-heading">
      <div className="section-header">
        <h2 id="saved-heading" className="section-title">
          Saved ({bookmarks.length})
        </h2>
        <p className="section-subtitle">
          Bookmarks preserve stable article IDs and surface revision or withdrawal notices
          transparently.
        </p>
      </div>

      <div className="search-controls">
        <label htmlFor="saved-search-input" className="sr-only">
          Search saved bookmarks
        </label>
        <input
          id="saved-search-input"
          type="search"
          className="text-input"
          placeholder="Search saved bookmarks by title, domain, or article ID..."
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>

      {savedEntries.length === 0 ? (
        <div className="empty-state-box">
          <p className="empty-state">
            {bookmarks.length === 0
              ? "No saved articles yet. Tap Save on any feed card to bookmark it here."
              : "No saved bookmarks match your search."}
          </p>
        </div>
      ) : (
        <ul className="compact-list">
          {savedEntries.map(({ entry, record }) => {
            if (!record) {
              return (
                <li key={entry.articleId} className="compact-card">
                  <div className="notice-banner notice-warning" role="status">
                    Saved article is no longer in local fixtures. Stable ID:{" "}
                    <code>{entry.articleId}</code>
                  </div>
                  <div className="compact-card-actions">
                    <button
                      type="button"
                      className="btn-danger-ghost"
                      onClick={() => onRemoveBookmark(entry.articleId)}
                    >
                      Remove bookmark
                    </button>
                  </div>
                </li>
              );
            }

            const hasRevisionUpdate =
              Boolean(record.revisionNotice) &&
              record.revisionNumber > entry.savedRevisionNumber;

            return (
              <li
                key={entry.articleId}
                className="compact-card"
                data-saved-article-id={record.id}
              >
                <div className="compact-card-top">
                  <span
                    className={`badge badge-${record.payload.category === "discovery" ? "discovery" : "cs"}`}
                  >
                    {record.payload.domain.replace(/_/g, " ")}
                  </span>
                  <span className="meta-stat">Rev {record.revisionNumber}</span>
                </div>

                <h3 className="compact-card-title">{record.payload.title}</h3>

                {record.withdrawn && (
                  <div className="notice-banner notice-withdrawn" role="status">
                    <strong>Withdrawn notice:</strong>{" "}
                    {record.withdrawalReason ??
                      "This article was withdrawn from the active feed."}
                  </div>
                )}

                {!record.withdrawn && (hasRevisionUpdate || record.revisionNotice) && (
                  <div className="notice-banner notice-revision" role="status">
                    <strong>Revision notice:</strong> {record.revisionNotice}
                  </div>
                )}

                <p className="compact-card-body">{record.payload.takeaway}</p>

                <div className="saved-id-line">
                  Stable ID: <code>{record.id}</code>
                </div>

                <div className="compact-card-actions">
                  {!record.withdrawn && (
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => onOpenArticle(record.id)}
                    >
                      Open in Feed
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-danger-ghost"
                    onClick={() => onRemoveBookmark(record.id)}
                    aria-label={`Remove bookmark for ${record.payload.title}`}
                  >
                    Remove bookmark
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
