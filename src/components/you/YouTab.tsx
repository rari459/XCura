"use client";

import { useMemo, useState } from "react";

import { CS_DOMAINS, type CsDomain } from "@/lib/config/schema";
import {
  COMMON_TIMEZONES,
  computeAllocationPreview,
  CS_DOMAIN_LABELS,
  DEFAULT_USER_PREFERENCES,
  validateUserPreferences,
} from "@/lib/ui/preferences";
import type {
  AssessmentRecord,
  FixtureArticleRecord,
  MasteryEvidenceLevel,
  ThemePreference,
  UserPreferences,
} from "@/lib/ui/types";

interface YouTabProps {
  preferences: UserPreferences;
  onSavePreferences: (next: UserPreferences) => void;
  articles: readonly FixtureArticleRecord[];
  viewedSlides: Record<string, number>;
  assessments: Record<string, AssessmentRecord>;
  totalCurriculumCount: number;
  serverProgress?: {
    totals: Record<MasteryEvidenceLevel, number>;
    total_concepts: number;
    due_reviews: number;
  } | null;
}

const EVIDENCE_ORDER: readonly MasteryEvidenceLevel[] = [
  "unseen",
  "exposed",
  "familiar",
  "understood",
  "retained",
  "applied",
];

const EVIDENCE_LABELS: Record<MasteryEvidenceLevel, string> = {
  unseen: "Unseen",
  exposed: "Exposed",
  familiar: "Familiar",
  understood: "Understood",
  retained: "Retained",
  applied: "Applied",
};

export function YouTab({
  preferences,
  onSavePreferences,
  articles,
  viewedSlides,
  assessments,
  totalCurriculumCount,
  serverProgress,
}: YouTabProps) {
  const [draft, setDraft] = useState<UserPreferences>(preferences);
  const [prevThemeProp, setPrevThemeProp] = useState<ThemePreference>(preferences.theme);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  // Sync draft.theme when preferences.theme changes externally (e.g. XcuraShell header toggle)
  if (preferences.theme !== prevThemeProp) {
    setPrevThemeProp(preferences.theme);
    setDraft((prev) =>
      prev.theme === preferences.theme ? prev : { ...prev, theme: preferences.theme },
    );
  }

  const validation = useMemo(() => validateUserPreferences(draft), [draft]);
  const preview = useMemo(() => computeAllocationPreview(draft, 100), [draft]);

  // Prefer server-persisted PostgreSQL mastery evidence when authenticated; otherwise derive deterministically from local interactions
  const masteryCounts = useMemo(() => {
    if (serverProgress) {
      return serverProgress.totals;
    }
    const counts: Record<MasteryEvidenceLevel, number> = {
      unseen: 0,
      exposed: 0,
      familiar: 0,
      understood: 0,
      retained: 0,
      applied: 0,
    };

    const touchedConcepts = new Set<string>();
    for (const record of articles) {
      if (record.withdrawn || record.payload.category === "discovery") continue;
      const concept = record.payload.primary_concept;
      if (!concept || touchedConcepts.has(concept)) continue;

      const assessment = assessments[record.id];
      const maxSlide = viewedSlides[record.id] ?? 0;

      if (assessment?.correct && preferences.assessments) {
        counts.understood += 1;
        touchedConcepts.add(concept);
      } else if (maxSlide >= Math.max(1, record.payload.slides.length - 1)) {
        counts.familiar += 1;
        touchedConcepts.add(concept);
      } else if (maxSlide > 0) {
        counts.exposed += 1;
        touchedConcepts.add(concept);
      }
    }

    counts.unseen = Math.max(0, totalCurriculumCount - touchedConcepts.size);
    return counts;
  }, [articles, assessments, viewedSlides, totalCurriculumCount, preferences.assessments, serverProgress]);

  const updateDomainWeight = (domain: CsDomain, value: number) => {
    setStatusMessage(null);
    setDraft((prev) => ({
      ...prev,
      domain_weights: {
        ...prev.domain_weights,
        [domain]: value,
      },
    }));
  };

  const handleApplySettings = (e: React.FormEvent) => {
    e.preventDefault();
    const check = validateUserPreferences(draft);
    if (!check.valid) {
      setStatusMessage(null);
      return;
    }
    onSavePreferences(draft);
    setStatusMessage("Settings saved. Applied to undelivered feed slots.");
  };

  const handleResetDefaults = () => {
    setDraft(DEFAULT_USER_PREFERENCES);
    onSavePreferences(DEFAULT_USER_PREFERENCES);
    setStatusMessage("Reset to default xcura preferences.");
  };

  return (
    <section className="tab-section" aria-labelledby="you-heading">
      <div className="section-header">
        <h2 id="you-heading" className="section-title">
          You &amp; Settings
        </h2>
        <p className="section-subtitle">
          Mastery progress by evidence level and deterministic feed allocation controls.
        </p>
      </div>

      {/* Mastery progress by evidence level */}
      <div className="panel-card">
        <h3 className="block-title">Mastery by evidence level</h3>
        {!preferences.assessments && (
          <p className="muted-note">
            Assessments are disabled — mastery evidence remains unverified (no synthetic scores).
          </p>
        )}
        <dl className="evidence-grid">
          {EVIDENCE_ORDER.map((level) => (
            <div key={level} className="evidence-tile">
              <dt className="evidence-tile-label">{EVIDENCE_LABELS[level]}</dt>
              <dd className="evidence-tile-value">{masteryCounts[level]}</dd>
            </div>
          ))}
        </dl>
      </div>

      {/* Live Allocation Preview */}
      <div className="panel-card" aria-live="polite">
        <h3 className="block-title">Live daily allocation preview (100 slots)</h3>
        <div className="allocation-bar" aria-hidden="true">
          <span
            className="alloc-seg alloc-fund"
            style={{ width: `${preview.csFundamentalsSlots}%` }}
          />
          <span
            className="alloc-seg alloc-applied"
            style={{ width: `${preview.csAppliedSlots}%` }}
          />
          <span
            className="alloc-seg alloc-disc"
            style={{ width: `${preview.discoverySlots}%` }}
          />
        </div>
        <div className="alloc-legend">
          <span>
            <strong>{preview.csFundamentalsSlots}</strong> CS Fundamentals
          </span>
          <span>
            <strong>{preview.csAppliedSlots}</strong> CS Applied
          </span>
          <span>
            <strong>{preview.discoverySlots}</strong> Discovery
          </span>
          <span>
            <strong>{preview.reinforcementSlots}</strong> Reinforcement (inside quota)
          </span>
        </div>
      </div>

      {/* Settings Form */}
      <form className="panel-card settings-form" onSubmit={handleApplySettings} noValidate>
        <h3 className="block-title">Feed &amp; Display Preferences</h3>

        {/* Core shares */}
        <div className="setting-row">
          <label htmlFor="pref-cs-share" className="setting-label">
            CS share: <strong>{Math.round(draft.cs_share * 100)}%</strong> (Discovery{" "}
            {Math.round((1 - draft.cs_share) * 100)}%)
          </label>
          <input
            id="pref-cs-share"
            type="range"
            min={0}
            max={100}
            step={5}
            value={Math.round(draft.cs_share * 100)}
            onChange={(e) => {
              setStatusMessage(null);
              setDraft((prev) => ({ ...prev, cs_share: Number(e.target.value) / 100 }));
            }}
          />
        </div>

        <div className="setting-row">
          <label htmlFor="pref-fund-share" className="setting-label">
            Fundamentals within CS:{" "}
            <strong>{Math.round(draft.fundamentals_within_cs * 100)}%</strong> (Applied{" "}
            {Math.round((1 - draft.fundamentals_within_cs) * 100)}%)
          </label>
          <input
            id="pref-fund-share"
            type="range"
            min={0}
            max={100}
            step={5}
            value={Math.round(draft.fundamentals_within_cs * 100)}
            onChange={(e) => {
              setStatusMessage(null);
              setDraft((prev) => ({
                ...prev,
                fundamentals_within_cs: Number(e.target.value) / 100,
              }));
            }}
          />
        </div>

        <div className="setting-row">
          <label htmlFor="pref-reinf-share" className="setting-label">
            Reinforcement share: <strong>{Math.round(draft.reinforcement_share * 100)}%</strong>
          </label>
          <input
            id="pref-reinf-share"
            type="range"
            min={0}
            max={50}
            step={5}
            value={Math.round(draft.reinforcement_share * 100)}
            onChange={(e) => {
              setStatusMessage(null);
              setDraft((prev) => ({
                ...prev,
                reinforcement_share: Number(e.target.value) / 100,
              }));
            }}
          />
        </div>

        {/* 12 CS Domain Sliders */}
        <fieldset className="domain-fieldset">
          <legend className="setting-label">
            Relative CS domain weights (0 excludes domain from normal feed)
          </legend>
          <div className="domain-sliders">
            {CS_DOMAINS.map((domain) => {
              const weight = draft.domain_weights[domain];
              const pct = Math.round(preview.domainShares[domain] * 100);
              return (
                <div key={domain} className="domain-slider-row">
                  <div className="domain-slider-header">
                    <label htmlFor={`domain-slider-${domain}`}>
                      {CS_DOMAIN_LABELS[domain]}
                    </label>
                    <span className="domain-weight-val">
                      {weight} ({pct}%)
                    </span>
                  </div>
                  <input
                    id={`domain-slider-${domain}`}
                    type="range"
                    min={0}
                    max={30}
                    step={1}
                    value={weight}
                    onChange={(e) => updateDomainWeight(domain, Number(e.target.value))}
                  />
                </div>
              );
            })}
          </div>
        </fieldset>

        {/* Difficulty, Timezone, Theme */}
        <div className="setting-row">
          <label htmlFor="pref-difficulty" className="setting-label">
            Difficulty target
          </label>
          <select
            id="pref-difficulty"
            className="select-input"
            value={String(draft.difficulty)}
            onChange={(e) => {
              setStatusMessage(null);
              const val = e.target.value;
              setDraft((prev) => ({
                ...prev,
                difficulty:
                  val === "adaptive" ? "adaptive" : (Number(val) as 1 | 2 | 3 | 4 | 5),
              }));
            }}
          >
            <option value="adaptive">Adaptive (by mastery evidence)</option>
            <option value="1">Level 1 — Introductory</option>
            <option value="2">Level 2 — Core</option>
            <option value="3">Level 3 — Intermediate</option>
            <option value="4">Level 4 — Senior Systems</option>
            <option value="5">Level 5 — Deep / Frontier</option>
          </select>
        </div>

        <div className="setting-row">
          <label htmlFor="pref-timezone" className="setting-label">
            Feed day timezone (IANA, takes effect next rollover)
          </label>
          <select
            id="pref-timezone"
            className="select-input"
            value={draft.timezone}
            onChange={(e) => {
              setStatusMessage(null);
              setDraft((prev) => ({ ...prev, timezone: e.target.value }));
            }}
          >
            {COMMON_TIMEZONES.map((tz) => (
              <option key={tz} value={tz}>
                {tz}
              </option>
            ))}
          </select>
        </div>

        <div className="setting-row">
          <label htmlFor="pref-theme" className="setting-label">
            Theme
          </label>
          <select
            id="pref-theme"
            className="select-input"
            value={draft.theme}
            onChange={(e) => {
              setStatusMessage(null);
              const nextTheme = e.target.value as ThemePreference;
              setDraft((prev) => ({ ...prev, theme: nextTheme }));
              onSavePreferences(
                validation.valid
                  ? { ...draft, theme: nextTheme }
                  : { ...preferences, theme: nextTheme },
              );
            }}
          >
            <option value="system">System</option>
            <option value="light">Light</option>
            <option value="dark">Dark</option>
          </select>
        </div>

        {/* Toggles */}
        <div className="toggle-row">
          <label htmlFor="pref-assessments" className="toggle-label">
            <input
              id="pref-assessments"
              type="checkbox"
              checked={draft.assessments}
              onChange={(e) => {
                setStatusMessage(null);
                setDraft((prev) => ({ ...prev, assessments: e.target.checked }));
              }}
            />
            <span>Enable &ldquo;Test me&rdquo; micro-assessments</span>
          </label>
        </div>

        <div className="toggle-row">
          <label htmlFor="pref-explanations" className="toggle-label">
            <input
              id="pref-explanations"
              type="checkbox"
              checked={draft.recommendation_explanations}
              onChange={(e) => {
                setStatusMessage(null);
                setDraft((prev) => ({
                  ...prev,
                  recommendation_explanations: e.target.checked,
                }));
              }}
            />
            <span>Show &ldquo;Why this post&rdquo; recommendation explanations</span>
          </label>
        </div>

        {/* Validation errors */}
        {!validation.valid && (
          <div className="validation-error-box" role="alert">
            <strong>Invalid configuration:</strong>
            <ul>
              {validation.errors.map((err, idx) => (
                <li key={`err-${idx}`}>{err}</li>
              ))}
            </ul>
          </div>
        )}

        {statusMessage && (
          <div className="status-ok-box" role="status">
            {statusMessage}
          </div>
        )}

        <div className="settings-actions">
          <button
            type="submit"
            className="btn-primary"
            disabled={!validation.valid}
          >
            Save preferences
          </button>
          <button
            type="button"
            className="btn-secondary"
            onClick={handleResetDefaults}
          >
            Reset to defaults
          </button>
        </div>
      </form>
    </section>
  );
}
