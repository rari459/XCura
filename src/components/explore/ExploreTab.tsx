"use client";

import { useMemo, useState } from "react";

import { CS_DOMAIN_LABELS } from "@/lib/ui/preferences";
import type {
  BookmarkEntry,
  CuratedPath,
  CurriculumNode,
  FixtureArticleRecord,
} from "@/lib/ui/types";

interface ExploreTabProps {
  articles: readonly FixtureArticleRecord[];
  curriculum: readonly CurriculumNode[];
  curatedPaths: readonly CuratedPath[];
  bookmarks: readonly BookmarkEntry[];
  onOpenArticle: (articleId: string) => void;
}

export function ExploreTab({
  articles,
  curriculum,
  curatedPaths,
  bookmarks,
  onOpenArticle,
}: ExploreTabProps) {
  const [query, setQuery] = useState("");
  const [selectedDomain, setSelectedDomain] = useState<string>("all");
  const [selectedConceptId, setSelectedConceptId] = useState<string | null>(null);

  const bookmarkedIds = useMemo(
    () => new Set(bookmarks.map((b) => b.articleId)),
    [bookmarks],
  );

  const conceptMap = useMemo(
    () => new Map(curriculum.map((node) => [node.id, node])),
    [curriculum],
  );

  const availableDomains = useMemo(() => {
    const domains = new Set<string>();
    for (const a of articles) {
      if (!a.withdrawn) domains.add(a.payload.domain);
    }
    for (const node of curriculum) {
      domains.add(node.domain);
    }
    return Array.from(domains).sort();
  }, [articles, curriculum]);

  const normalizedQuery = query.trim().toLowerCase();

  const matchingArticles = useMemo(() => {
    return articles.filter((record) => {
      if (record.withdrawn) return false;
      if (selectedDomain !== "all" && record.payload.domain !== selectedDomain) {
        return false;
      }
      if (!normalizedQuery) return true;
      const inTitle = record.payload.title.toLowerCase().includes(normalizedQuery);
      const inConcept =
        (record.payload.primary_concept?.toLowerCase().includes(normalizedQuery) ?? false) ||
        record.payload.related_concepts.some((c) =>
          c.toLowerCase().includes(normalizedQuery),
        );
      const inDomain = record.payload.domain.toLowerCase().includes(normalizedQuery);
      const inTakeaway = record.payload.takeaway.toLowerCase().includes(normalizedQuery);
      const inSavedTag =
        normalizedQuery === "saved" && bookmarkedIds.has(record.id);
      return inTitle || inConcept || inDomain || inTakeaway || inSavedTag;
    });
  }, [articles, selectedDomain, normalizedQuery, bookmarkedIds]);

  const matchingConcepts = useMemo(() => {
    const filtered = curriculum.filter((node) => {
      if (selectedDomain !== "all" && node.domain !== selectedDomain) {
        return false;
      }
      if (!normalizedQuery) return true;
      return (
        node.title.toLowerCase().includes(normalizedQuery) ||
        node.id.toLowerCase().includes(normalizedQuery) ||
        node.domain.toLowerCase().includes(normalizedQuery) ||
        node.learning_objectives.some((obj) =>
          obj.toLowerCase().includes(normalizedQuery),
        )
      );
    });
    return filtered.slice(0, 12);
  }, [curriculum, selectedDomain, normalizedQuery]);

  const selectedConcept = selectedConceptId
    ? conceptMap.get(selectedConceptId) ?? null
    : null;

  const relatedConcepts = useMemo(() => {
    if (!selectedConcept) return [];
    return curriculum
      .filter(
        (node) =>
          node.id !== selectedConcept.id &&
          (node.prerequisites.includes(selectedConcept.id) ||
            (node.domain === selectedConcept.domain &&
              !selectedConcept.prerequisites.includes(node.id))),
      )
      .slice(0, 6);
  }, [curriculum, selectedConcept]);

  const formatDomainLabel = (domain: string) => {
    if (domain in CS_DOMAIN_LABELS) {
      return CS_DOMAIN_LABELS[domain as keyof typeof CS_DOMAIN_LABELS];
    }
    return domain.replace(/_/g, " ");
  };

  return (
    <section className="tab-section" aria-labelledby="explore-heading">
      <div className="section-header">
        <h2 id="explore-heading" className="section-title">
          Explore
        </h2>
        <p className="section-subtitle">
          Browse outside your daily feed quota — search titles, concepts, saved posts, and
          prerequisites.
        </p>
      </div>

      <div className="search-controls">
        <label htmlFor="explore-search-input" className="sr-only">
          Search titles, concepts, or saved content
        </label>
        <input
          id="explore-search-input"
          type="search"
          className="text-input"
          placeholder="Search titles, concepts, domains, or 'saved'..."
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>

      <div className="filter-row" role="group" aria-label="Filter by domain">
        <button
          type="button"
          className={`filter-chip ${selectedDomain === "all" ? "filter-chip-active" : ""}`}
          aria-pressed={selectedDomain === "all"}
          onClick={() => setSelectedDomain("all")}
        >
          All domains
        </button>
        {availableDomains.map((domain) => (
          <button
            key={domain}
            type="button"
            className={`filter-chip ${selectedDomain === domain ? "filter-chip-active" : ""}`}
            aria-pressed={selectedDomain === domain}
            onClick={() => setSelectedDomain(domain)}
          >
            {formatDomainLabel(domain)}
          </button>
        ))}
      </div>

      {/* Matching Articles */}
      <div className="explore-block">
        <h3 className="block-title">
          Articles ({matchingArticles.length})
        </h3>
        {matchingArticles.length === 0 ? (
          <p className="empty-state">No articles match this search and domain filter.</p>
        ) : (
          <ul className="compact-list">
            {matchingArticles.map((record) => {
              const isSaved = bookmarkedIds.has(record.id);
              const accent =
                record.payload.category === "discovery" ? "discovery" : "cs";
              return (
                <li key={record.id} className="compact-card">
                  <div className="compact-card-top">
                    <span className={`badge badge-${accent}`}>
                      {formatDomainLabel(record.payload.domain)}
                    </span>
                    {isSaved && <span className="badge badge-saved">Saved</span>}
                    <span className="meta-stat">L{record.payload.difficulty}</span>
                  </div>
                  <h4 className="compact-card-title">{record.payload.title}</h4>
                  <p className="compact-card-body">{record.payload.takeaway}</p>
                  <div className="compact-card-actions">
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => onOpenArticle(record.id)}
                    >
                      Read in Feed
                    </button>
                    {record.payload.primary_concept &&
                      conceptMap.has(record.payload.primary_concept) && (
                        <button
                          type="button"
                          className="btn-ghost"
                          onClick={() =>
                            setSelectedConceptId(record.payload.primary_concept)
                          }
                        >
                          Inspect concept
                        </button>
                      )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Selected Concept Detail (Prerequisites & Related Links) */}
      {selectedConcept && (
        <div
          className="concept-detail-card"
          role="region"
          aria-label={`Concept details for ${selectedConcept.title}`}
        >
          <div className="concept-detail-header">
            <div>
              <span className="badge badge-cs">{selectedConcept.classification}</span>
              <h3 className="concept-detail-title">{selectedConcept.title}</h3>
              <div className="concept-id-line">
                ID: <code>{selectedConcept.id}</code> · Interview relevance:{" "}
                {Math.round(selectedConcept.interview_relevance * 100)}%
              </div>
            </div>
            <button
              type="button"
              className="btn-ghost"
              onClick={() => setSelectedConceptId(null)}
              aria-label="Close concept detail"
            >
              Close
            </button>
          </div>

          <div className="concept-subblock">
            <h4 className="subblock-heading">Learning objectives</h4>
            <ul className="plain-list">
              {selectedConcept.learning_objectives.map((obj, idx) => (
                <li key={`obj-${idx}`}>{obj}</li>
              ))}
            </ul>
          </div>

          <div className="concept-subblock">
            <h4 className="subblock-heading">Prerequisites</h4>
            {selectedConcept.prerequisites.length === 0 ? (
              <p className="muted-note">Foundational concept — no prerequisites.</p>
            ) : (
              <div className="link-chip-row">
                {selectedConcept.prerequisites.map((preId) => {
                  const preNode = conceptMap.get(preId);
                  return (
                    <button
                      key={preId}
                      type="button"
                      className="link-chip"
                      onClick={() => setSelectedConceptId(preId)}
                    >
                      ← {preNode ? preNode.title : preId}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {relatedConcepts.length > 0 && (
            <div className="concept-subblock">
              <h4 className="subblock-heading">Related &amp; next concepts</h4>
              <div className="link-chip-row">
                {relatedConcepts.map((rel) => (
                  <button
                    key={rel.id}
                    type="button"
                    className="link-chip"
                    onClick={() => setSelectedConceptId(rel.id)}
                  >
                    {rel.title} →
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Optional Curriculum Paths */}
      <div className="explore-block">
        <h3 className="block-title">Optional curriculum paths</h3>
        <div className="path-grid">
          {curatedPaths.map((path) => (
            <div key={path.id} className="path-card">
              <div className="compact-card-top">
                <span className="badge badge-cs">{formatDomainLabel(path.domain)}</span>
                <span className="meta-stat">~{path.estimatedMinutes} min</span>
              </div>
              <h4 className="compact-card-title">{path.title}</h4>
              <p className="compact-card-body">{path.subtitle}</p>
              <div className="link-chip-row">
                {path.conceptIds.map((cid) => {
                  const node = conceptMap.get(cid);
                  return (
                    <button
                      key={cid}
                      type="button"
                      className="link-chip"
                      onClick={() => setSelectedConceptId(cid)}
                    >
                      {node ? node.title : cid}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Concept Directory */}
      <div className="explore-block">
        <h3 className="block-title">
          Curriculum concepts ({matchingConcepts.length} shown of {curriculum.length})
        </h3>
        {matchingConcepts.length === 0 ? (
          <p className="empty-state">No curriculum concepts match your filter.</p>
        ) : (
          <ul className="concept-grid">
            {matchingConcepts.map((node) => (
              <li key={node.id}>
                <button
                  type="button"
                  className={`concept-item-btn ${selectedConceptId === node.id ? "concept-item-active" : ""}`}
                  onClick={() => setSelectedConceptId(node.id)}
                >
                  <span className="concept-item-title">{node.title}</span>
                  <span className="concept-item-meta">
                    {formatDomainLabel(node.domain)} · {node.prerequisites.length} prereq
                    {node.prerequisites.length === 1 ? "" : "s"}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
