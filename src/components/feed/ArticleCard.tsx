"use client";

import { useRef, useState } from "react";

import { VisualRenderer } from "@/components/visuals/VisualRenderer";
import { isSafeExternalUrl } from "@/lib/ui/sanitize";
import type { AssessmentRecord, FixtureArticleRecord } from "@/lib/ui/types";

const CATEGORY_LABELS = {
  cs_fundamentals: "CS Fundamentals",
  cs_applied: "CS Applied",
  discovery: "Discovery",
} as const;

const EVIDENCE_LABELS = {
  established: "Established",
  peer_reviewed: "Peer-reviewed",
  replicated: "Replicated",
  preprint: "Preprint",
  contested: "Contested",
} as const;

interface ArticleCardProps {
  record: FixtureArticleRecord;
  slideIndex: number;
  onSlideChange: (articleId: string, nextIndex: number) => void;
  saved: boolean;
  liked: boolean;
  onToggleSave: (record: FixtureArticleRecord) => void;
  onToggleLike: (record: FixtureArticleRecord) => void;
  assessmentsEnabled: boolean;
  explanationsEnabled: boolean;
  assessmentRecord?: AssessmentRecord;
  onAnswerAssessment: (record: FixtureArticleRecord, optionIndex: number) => void;
  onComplete?: (record: FixtureArticleRecord) => void;
  onSkip?: (record: FixtureArticleRecord) => void;
}

export function ArticleCard({
  record,
  slideIndex,
  onSlideChange,
  saved,
  liked,
  onToggleSave,
  onToggleLike,
  assessmentsEnabled,
  explanationsEnabled,
  assessmentRecord,
  onAnswerAssessment,
  onComplete,
  onSkip,
}: ArticleCardProps) {
  const { payload } = record;
  const totalSlides = payload.slides.length;
  const clampedIndex = Math.max(0, Math.min(slideIndex, totalSlides - 1));
  const currentSlide = payload.slides[clampedIndex];
  const accent = payload.category === "discovery" ? "discovery" : "cs";

  const [openDrawer, setOpenDrawer] = useState<
    null | "more" | "sources" | "deep_dive" | "assessment"
  >(null);
  const [selectedChoice, setSelectedChoice] = useState<number | null>(
    assessmentRecord ? assessmentRecord.selectedOption : null,
  );

  // Touch gesture separation: vertical scroll is never intercepted unless horizontal swipe dominates
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);

  const goToSlide = (next: number) => {
    const bounded = Math.max(0, Math.min(next, totalSlides - 1));
    if (bounded !== clampedIndex) {
      onSlideChange(record.id, bounded);
    }
  };

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length !== 1) return;
    const touch = e.touches[0];
    if (!touch) return;
    touchStartRef.current = { x: touch.clientX, y: touch.clientY };
  };

  const handleTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    const start = touchStartRef.current;
    touchStartRef.current = null;
    if (!start || e.changedTouches.length === 0) return;

    const touch = e.changedTouches[0];
    if (!touch) return;
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;

    // Only treat as horizontal carousel swipe when horizontal motion clearly dominates vertical scroll
    if (Math.abs(dx) > 30 && Math.abs(dx) > Math.abs(dy) * 1.25) {
      if (dx < 0) {
        goToSlide(clampedIndex + 1);
      } else {
        goToSlide(clampedIndex - 1);
      }
    }
  };

  const handleCarouselKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowRight") {
      e.preventDefault();
      goToSlide(clampedIndex + 1);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      goToSlide(clampedIndex - 1);
    }
  };

  const toggleDrawer = (drawer: "more" | "sources" | "deep_dive" | "assessment") => {
    setOpenDrawer((prev) => (prev === drawer ? null : drawer));
  };

  const readMinutes = Math.max(1, Math.round(payload.estimated_read_seconds / 60));

  return (
    <article
      className={`article-card article-accent-${accent}`}
      data-article-id={record.id}
      aria-labelledby={`article-title-${record.id}`}
    >
      <div className="card-meta-row">
        <span className={`badge badge-category badge-${accent}`}>
          {CATEGORY_LABELS[payload.category]}
        </span>
        <span className="badge badge-domain">{payload.domain.replace(/_/g, " ")}</span>
        {record.isReinforcement && <span className="badge badge-review">Review</span>}
        <span className="meta-spacer" />
        <span className="meta-stat" aria-label={`Difficulty ${payload.difficulty} of 5`}>
          L{payload.difficulty}
        </span>
        <span className="meta-dot" aria-hidden="true">
          ·
        </span>
        <span className="meta-stat">{readMinutes} min</span>
      </div>

      <h2 id={`article-title-${record.id}`} className="card-title">
        {payload.title}
      </h2>

      <div className="card-status-row">
        <span className={`evidence-pill evidence-${payload.evidence_status}`}>
          Source status: {EVIDENCE_LABELS[payload.evidence_status]}
        </span>
        <span className="slide-counter" aria-live="polite">
          Slide {clampedIndex + 1} / {totalSlides}
        </span>
      </div>

      {/* Horizontal slide carousel */}
      <div
        className="carousel-region"
        role="region"
        aria-roledescription="carousel"
        aria-label={`${payload.title} slides`}
        tabIndex={0}
        onKeyDown={handleCarouselKeyDown}
        onTouchStart={handleTouchStart}
        onTouchEnd={handleTouchEnd}
      >
        <div className="carousel-progress" aria-hidden="true">
          {payload.slides.map((s, idx) => (
            <span
              key={`${record.id}-bar-${idx}`}
              className={`carousel-bar ${idx === clampedIndex ? "carousel-bar-active" : idx < clampedIndex ? "carousel-bar-seen" : ""}`}
            />
          ))}
        </div>

        {currentSlide && (
          <div className="slide-viewport" data-slide-index={clampedIndex}>
            <div className="slide-type-tag">{currentSlide.type.replace(/_/g, " ")}</div>
            <h3 className="slide-heading">{currentSlide.heading}</h3>
            <p className="slide-body">{currentSlide.body}</p>
            {currentSlide.visual && (
              <VisualRenderer visual={currentSlide.visual} accent={accent} />
            )}
          </div>
        )}

        <div className="carousel-nav">
          <button
            type="button"
            className="btn-nav btn-nav-icon"
            onClick={() => goToSlide(clampedIndex - 1)}
            disabled={clampedIndex === 0}
            aria-label={`Previous slide for ${payload.title}`}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m15 18-6-6 6-6" />
            </svg>
          </button>
          <div className="carousel-dots" aria-hidden="true">
            {payload.slides.map((_, idx) => (
              <span
                key={`${record.id}-dot-${idx}`}
                className={`carousel-dot ${idx === clampedIndex ? "carousel-dot-active" : ""}`}
              />
            ))}
          </div>
          <button
            type="button"
            className="btn-nav btn-nav-icon"
            onClick={() => goToSlide(clampedIndex + 1)}
            disabled={clampedIndex >= totalSlides - 1}
            aria-label={`Next slide for ${payload.title}`}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m9 18 6-6-6-6" />
            </svg>
          </button>
        </div>
      </div>

      {/* Instagram-style icon action bar — all controls >= 44px touch targets */}
      <div className="card-actions ig-action-bar" role="group" aria-label={`Actions for ${payload.title}`}>
        <div className="ig-action-left">
          <button
            type="button"
            className={`btn-action btn-icon btn-icon-like ${liked ? "btn-icon-liked" : ""}`}
            aria-pressed={liked}
            title={liked ? "Liked" : "Like"}
            onClick={() => onToggleLike(record)}
          >
            <svg width="24" height="24" viewBox="0 0 24 24" fill={liked ? "currentColor" : "none"} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" />
            </svg>
            <span className="sr-only">{liked ? "Liked" : "Like"}</span>
          </button>

          {onComplete && (
            <button
              type="button"
              className="btn-action btn-icon btn-icon-done btn-action-complete"
              aria-label={`Mark ${payload.title} as done`}
              title="Done (cycle to next)"
              onClick={() => onComplete(record)}
            >
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="12" cy="12" r="9.5" />
                <path d="m8.5 12.5 2.5 2.5 4.5-5" />
              </svg>
              <span className="sr-only">Done</span>
            </button>
          )}

          {onSkip && (
            <button
              type="button"
              className="btn-action btn-icon btn-action-skip"
              aria-label={`Skip ${payload.title}`}
              title="Skip"
              onClick={() => onSkip(record)}
            >
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <polygon points="5 4 15 12 5 20 5 4" />
                <line x1="19" x2="19" y1="5" y2="19" />
              </svg>
              <span className="sr-only">Skip</span>
            </button>
          )}

          <button
            type="button"
            className={`btn-action btn-icon ${openDrawer === "sources" ? "btn-icon-active" : ""}`}
            aria-expanded={openDrawer === "sources"}
            title={`Sources (${payload.sources.length})`}
            onClick={() => toggleDrawer("sources")}
          >
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20" />
            </svg>
            <span className="icon-count" aria-hidden="true">{payload.sources.length}</span>
            <span className="sr-only">Sources ({payload.sources.length})</span>
          </button>

          {payload.deep_dive && (
            <button
              type="button"
              className={`btn-action btn-icon ${openDrawer === "deep_dive" ? "btn-icon-active" : ""}`}
              aria-expanded={openDrawer === "deep_dive"}
              title="Go deeper"
              onClick={() => toggleDrawer("deep_dive")}
            >
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <polygon points="12 2 2 7 12 12 22 7 12 2" />
                <polyline points="2 17 12 22 22 17" />
                <polyline points="2 12 12 17 22 12" />
              </svg>
              <span className="sr-only">Go deeper</span>
            </button>
          )}

          {assessmentsEnabled && payload.assessment && (
            <button
              type="button"
              className={`btn-action btn-icon ${openDrawer === "assessment" ? "btn-icon-active" : ""} ${assessmentRecord ? "btn-icon-tested" : ""}`}
              aria-expanded={openDrawer === "assessment"}
              title={assessmentRecord ? "Tested" : "Test me"}
              onClick={() => toggleDrawer("assessment")}
            >
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z" />
              </svg>
              <span className="sr-only">{assessmentRecord ? "Tested" : "Test me"}</span>
            </button>
          )}

          <button
            type="button"
            className={`btn-action btn-icon ${openDrawer === "more" ? "btn-icon-active" : ""}`}
            aria-expanded={openDrawer === "more"}
            title="More info"
            onClick={() => toggleDrawer("more")}
          >
            <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <circle cx="5" cy="12" r="1.8" />
              <circle cx="12" cy="12" r="1.8" />
              <circle cx="19" cy="12" r="1.8" />
            </svg>
            <span className="sr-only">More</span>
          </button>
        </div>

        <button
          type="button"
          className={`btn-action btn-icon btn-icon-save ${saved ? "btn-icon-saved" : ""}`}
          aria-pressed={saved}
          title={saved ? "Saved" : "Save"}
          onClick={() => onToggleSave(record)}
        >
          <svg width="24" height="24" viewBox="0 0 24 24" fill={saved ? "currentColor" : "none"} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z" />
          </svg>
          <span className="sr-only">{saved ? "Saved" : "Save"}</span>
        </button>
      </div>

      <p className="card-takeaway">
        <strong>Takeaway</strong> {payload.takeaway}
      </p>

      {/* Drawers */}
      {openDrawer === "more" && (
        <div className="card-drawer" role="region" aria-label="Why this post">
          <h4 className="drawer-title">Why this post</h4>
          {explanationsEnabled ? (
            <>
              <p className="drawer-text">{record.whyThisPost}</p>
              <div className="reason-chips">
                {record.reasonCodes.map((rc) => (
                  <span key={rc.code} className="reason-chip">
                    {rc.label}
                  </span>
                ))}
              </div>
            </>
          ) : (
            <p className="drawer-text">
              Recommendation explanations are turned off in your settings.
            </p>
          )}
          <div className="drawer-meta">
            Article ID: <code>{record.id}</code> · Rev {record.revisionNumber}
          </div>
        </div>
      )}

      {openDrawer === "sources" && (
        <div className="card-drawer" role="region" aria-label="Sources">
          <h4 className="drawer-title">Sources &amp; Evidence</h4>
          <ul className="source-list">
            {payload.sources.map((src) => (
              <li key={src.id} className="source-item">
                {isSafeExternalUrl(src.url) ? (
                  <a
                    href={src.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="source-link"
                  >
                    {src.title}
                  </a>
                ) : (
                  <span>{src.title}</span>
                )}
                <div className="source-section">
                  {src.section} · Evidence ID: <code>{src.evidence_id}</code>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {openDrawer === "deep_dive" && payload.deep_dive && (
        <div className="card-drawer" role="region" aria-label="Go deeper">
          <h4 className="drawer-title">Go deeper (precomputed)</h4>
          <p className="drawer-text">{payload.deep_dive}</p>
          <div className="drawer-links">
            {payload.sources.map((src) =>
              isSafeExternalUrl(src.url) ? (
                <a
                  key={src.id}
                  href={src.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="source-link"
                >
                  Reference: {src.title}
                </a>
              ) : null,
            )}
          </div>
        </div>
      )}

      {openDrawer === "assessment" && assessmentsEnabled && payload.assessment && (
        <div className="card-drawer" role="region" aria-label="Quick comprehension check">
          <h4 className="drawer-title">Test me</h4>
          <p className="drawer-text">{payload.assessment.question}</p>
          <div className="quiz-options" role="radiogroup" aria-label="Answer choices">
            {payload.assessment.options.map((opt, idx) => {
              const isSelected = (assessmentRecord?.selectedOption ?? selectedChoice) === idx;
              return (
                <button
                  key={`opt-${idx}`}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  disabled={Boolean(assessmentRecord)}
                  className={`quiz-option ${isSelected ? "quiz-option-selected" : ""}`}
                  onClick={() => setSelectedChoice(idx)}
                >
                  {opt}
                </button>
              );
            })}
          </div>
          {!assessmentRecord ? (
            <button
              type="button"
              className="btn-primary"
              disabled={selectedChoice === null}
              onClick={() => {
                if (selectedChoice !== null) {
                  onAnswerAssessment(record, selectedChoice);
                }
              }}
            >
              Submit answer
            </button>
          ) : (
            <div
              className={`quiz-result ${assessmentRecord.correct ? "quiz-correct" : "quiz-wrong"}`}
              aria-live="polite"
            >
              <strong>
                {assessmentRecord.correct
                  ? "Correct — evidence recorded."
                  : "Not quite — scheduled for review."}
              </strong>
              <p className="drawer-text">
                {assessmentRecord.explanation ?? payload.assessment.explanation ?? ""}
              </p>
            </div>
          )}
        </div>
      )}
    </article>
  );
}
