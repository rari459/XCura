"use client";

import Link from "next/link";
import { useCallback, useEffect, useState, type FormEvent } from "react";

interface AdminHealthResponse {
  status: "ok" | "degraded";
  db: { ready: boolean; engine: string };
  paused: {
    generation_paused: boolean;
    reason: string | null;
    updated_by: string | null;
    updated_at: string | null;
  };
  library: {
    published_articles: number;
    draft_articles: number;
    archived_articles: number;
    withdrawn_articles: number;
    total_concepts: number;
    total_users: number;
  };
  reserve: {
    total_published: number;
    target: number;
    by_category: Record<string, number>;
    by_domain: Record<string, number>;
    daily_caps: {
      day: string;
      timezone: string;
      briefs_started: number;
      briefs_cap: number;
      first_publications: number;
      first_publications_cap: number;
      revision_jobs_started: number;
      revision_jobs_cap: number;
    };
  };
  jobs_summary: {
    by_status: Record<string, number>;
    expired_leases: number;
  };
  ai_providers: {
    status: string;
    paid_inference_enabled: false;
    paid_fallback: false;
    states: Array<{
      provider: string;
      status: string;
      cooldown_until: string | null;
      attempts_today: number;
      attempts_day: string | null;
      consecutive_failures: number;
      verified: boolean;
      capability_evidence?: Record<string, unknown> | null;
      last_probe_at: string | null;
      last_error: string | null;
    }>;
  };
  quota_cost: {
    paid_inference_budget_usd: number;
    paid_fallback: false;
    estimated_cost_usd: "unknown";
    provider_quota_remaining: "unknown";
    billing_telemetry_available: false;
    note: string;
  };
}

interface AdminJobRow {
  id: string;
  brief_key: string;
  status: string;
  job_kind: string;
  generation_day: string | null;
  category: string | null;
  domain: string | null;
  primary_concept: string | null;
  format: string | null;
  attempts: number;
  review_attempts: number;
  lease_until: string | null;
  fencing_token: number;
  available_at: string;
  article_id: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

interface AdminArticleRow {
  id: string;
  status: string;
  category: string;
  domain: string;
  concept_id: string | null;
  current_revision: string | null;
  title: string;
  version: number | null;
  quality_score: number | null;
  withdrawal_reason: string | null;
  first_published_at: string | null;
}

interface AuditEventRow {
  id: number;
  action: string;
  actor: string;
  details: Record<string, unknown>;
  created_at: string;
}

interface AdminJobsResponse {
  jobs: AdminJobRow[];
  articles: AdminArticleRow[];
  recent_audit_events: AuditEventRow[];
}

function formatCapabilityEvidence(evidence: Record<string, unknown> | null | undefined): string {
  if (!evidence) return "—";
  const entries = Object.entries(evidence)
    .filter(([, value]) => value !== null && value !== undefined && value !== "")
    .slice(0, 4)
    .map(([key, value]) => `${key}=${typeof value === "object" ? JSON.stringify(value) : String(value)}`);
  return entries.length > 0 ? entries.join(", ") : "—";
}

export interface AdminDashboardProps {
  initialAuthState?: "loading" | "unauthenticated" | "forbidden" | "owner";
  initialHealth?: AdminHealthResponse | null;
  initialJobsData?: AdminJobsResponse | null;
}

export function AdminDashboard({
  initialAuthState = "loading",
  initialHealth = null,
  initialJobsData = null,
}: AdminDashboardProps) {
  const [authState, setAuthState] = useState<"loading" | "unauthenticated" | "forbidden" | "owner">(
    initialAuthState,
  );
  const [health, setHealth] = useState<AdminHealthResponse | null>(initialHealth);
  const [jobsData, setJobsData] = useState<AdminJobsResponse | null>(initialJobsData);
  const [statusFilter, setStatusFilter] = useState<string>("");
  const [banner, setBanner] = useState<{ kind: "info" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState<boolean>(false);
  const [theme, setTheme] = useState<"light" | "dark">("light");

  // Owner sign-in state
  const [loginEmail, setLoginEmail] = useState<string>("");
  const [loginPassword, setLoginPassword] = useState<string>("");

  // Pause control state
  const [pauseReason, setPauseReason] = useState<string>("");

  // Manual brief request state
  const [briefMode, setBriefMode] = useState<"plan_next" | "custom">("plan_next");
  const [planCount, setPlanCount] = useState<number>(1);
  const [briefCategory, setBriefCategory] = useState<
    "cs_fundamentals" | "cs_applied" | "discovery"
  >("discovery");
  const [briefDomain, setBriefDomain] = useState<string>("energy_physics");
  const [briefConcept, setBriefConcept] = useState<string>("");
  const [briefObjective, setBriefObjective] = useState<string>(
    "Explain how high-field superconducting magnets constrain plasma confinement volume",
  );

  // Manual artifact import state
  const [importJson, setImportJson] = useState<string>("");

  // Article withdraw reason map
  const [withdrawReasons, setWithdrawReasons] = useState<Record<string, string>>({});

  const toggleTheme = () => {
    const next = theme === "light" ? "dark" : "light";
    setTheme(next);
    if (typeof document !== "undefined") {
      document.documentElement.setAttribute("data-theme", next);
    }
  };

  // Sync initial theme with documentElement[data-theme] or system color scheme on mount
  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled || typeof document === "undefined") return;
      const attr = document.documentElement.getAttribute("data-theme");
      if (attr === "dark" || attr === "light") {
        setTheme(attr);
      } else if (
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-color-scheme: dark)").matches
      ) {
        setTheme("dark");
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const loadDashboard = useCallback(
    async (filterStatus: string = "") => {
      try {
        const healthRes = await fetch("/api/admin/health", { credentials: "same-origin" });
        if (healthRes.status === 401) {
          setAuthState("unauthenticated");
          return;
        }
        if (healthRes.status === 403) {
          setAuthState("forbidden");
          return;
        }
        if (!healthRes.ok) {
          const err = (await healthRes.json().catch(() => ({}))) as { message?: string };
          setBanner({ kind: "error", text: err.message ?? "Failed to load admin health." });
          return;
        }

        const healthJson = (await healthRes.json()) as AdminHealthResponse;
        setHealth(healthJson);
        setAuthState("owner");

        const query = filterStatus ? `?status=${encodeURIComponent(filterStatus)}` : "";
        const jobsRes = await fetch(`/api/admin/jobs${query}`, { credentials: "same-origin" });
        if (!jobsRes.ok) {
          const err = (await jobsRes.json().catch(() => ({}))) as { message?: string };
          setBanner({ kind: "error", text: err.message ?? "Failed to load admin jobs." });
          return;
        }
        const jobsJson = (await jobsRes.json()) as AdminJobsResponse;
        setJobsData(jobsJson);
      } catch {
        setBanner({ kind: "error", text: "Network error while loading admin dashboard." });
      }
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    async function init() {
      try {
        const healthRes = await fetch("/api/admin/health", { credentials: "same-origin" });
        if (cancelled) return;
        if (healthRes.status === 401) {
          setAuthState("unauthenticated");
          return;
        }
        if (healthRes.status === 403) {
          setAuthState("forbidden");
          return;
        }
        if (!healthRes.ok) {
          const err = (await healthRes.json().catch(() => ({}))) as { message?: string };
          if (!cancelled) {
            setBanner({ kind: "error", text: err.message ?? "Failed to load admin health." });
          }
          return;
        }
        const healthJson = (await healthRes.json()) as AdminHealthResponse;
        if (cancelled) return;
        setHealth(healthJson);
        setAuthState("owner");

        const jobsRes = await fetch("/api/admin/jobs", { credentials: "same-origin" });
        if (cancelled) return;
        if (!jobsRes.ok) {
          const err = (await jobsRes.json().catch(() => ({}))) as { message?: string };
          if (!cancelled) {
            setBanner({ kind: "error", text: err.message ?? "Failed to load admin jobs." });
          }
          return;
        }
        const jobsJson = (await jobsRes.json()) as AdminJobsResponse;
        if (!cancelled) {
          setJobsData(jobsJson);
        }
      } catch {
        if (!cancelled) {
          setBanner({ kind: "error", text: "Network error while loading admin dashboard." });
        }
      }
    }
    void init();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleLogin = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setBanner(null);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ email: loginEmail, password: loginPassword }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { message?: string };
        setBanner({ kind: "error", text: err.message ?? "Sign-in failed." });
        return;
      }
      setLoginPassword("");
      await loadDashboard("");
    } catch {
      setBanner({ kind: "error", text: "Network error while signing in." });
    } finally {
      setBusy(false);
    }
  };

  const handleTogglePause = async () => {
    if (!health) return;
    setBusy(true);
    setBanner(null);
    try {
      const nextPaused = !health.paused.generation_paused;
      const res = await fetch("/api/admin/pause", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({
          paused: nextPaused,
          reason: pauseReason.trim() || (nextPaused ? "Operator paused via admin dashboard" : null),
        }),
      });
      const json = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) {
        setBanner({ kind: "error", text: json.message ?? "Failed to update pause state." });
        return;
      }
      setBanner({
        kind: "info",
        text: nextPaused ? "Pipeline generation paused." : "Pipeline generation resumed.",
      });
      setPauseReason("");
      await loadDashboard(statusFilter);
    } catch {
      setBanner({ kind: "error", text: "Network error while updating pause state." });
    } finally {
      setBusy(false);
    }
  };

  const handleRetryJob = async (jobId: string) => {
    setBusy(true);
    setBanner(null);
    try {
      const res = await fetch(`/api/admin/jobs/${encodeURIComponent(jobId)}/retry`, {
        method: "POST",
        credentials: "same-origin",
      });
      const json = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) {
        setBanner({ kind: "error", text: json.message ?? "Failed to retry job." });
        return;
      }
      setBanner({ kind: "info", text: `Job ${jobId.slice(0, 8)} requeued for worker execution.` });
      await loadDashboard(statusFilter);
    } catch {
      setBanner({ kind: "error", text: "Network error while retrying job." });
    } finally {
      setBusy(false);
    }
  };

  const handleCreateBrief = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setBanner(null);
    try {
      const payload =
        briefMode === "plan_next"
          ? { mode: "plan_next", count: planCount, allow_freshness_gap_override: true }
          : {
              mode: "custom",
              category: briefCategory,
              domain: briefDomain.trim(),
              primary_concept: briefCategory === "discovery" ? null : briefConcept.trim() || null,
              learning_objectives: [briefObjective.trim()],
            };

      const res = await fetch("/api/admin/briefs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(payload),
      });
      const json = (await res.json().catch(() => ({}))) as {
        message?: string;
        job_id?: string;
        created?: Array<{ job_id: string }>;
      };
      if (!res.ok) {
        setBanner({ kind: "error", text: json.message ?? "Manual brief request failed." });
        if (res.status === 429) {
          await loadDashboard(statusFilter);
        }
        return;
      }
      const createdMsg = json.job_id
        ? `Queued manual brief job ${json.job_id.slice(0, 8)}.`
        : `Queued ${json.created?.length ?? 0} planned brief job(s).`;
      setBanner({ kind: "info", text: createdMsg });
      await loadDashboard(statusFilter);
    } catch {
      setBanner({ kind: "error", text: "Network error while submitting manual brief." });
    } finally {
      setBusy(false);
    }
  };

  const handleManualImport = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setBanner(null);
    try {
      let parsed: unknown;
      try {
        parsed = JSON.parse(importJson);
      } catch {
        setBanner({ kind: "error", text: "Import payload must be valid JSON." });
        return;
      }
      const res = await fetch("/api/admin/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(parsed),
      });
      const json = (await res.json().catch(() => ({}))) as {
        message?: string;
        article_id?: string;
      };
      if (!res.ok) {
        setBanner({ kind: "error", text: json.message ?? "Manual import rejected." });
        return;
      }
      setBanner({
        kind: "info",
        text: `Imported and published article ${json.article_id?.slice(0, 8) ?? ""}.`,
      });
      setImportJson("");
      await loadDashboard(statusFilter);
    } catch {
      setBanner({ kind: "error", text: "Network error while importing artifact." });
    } finally {
      setBusy(false);
    }
  };

  const handleArticleAction = async (articleId: string, action: "withdraw" | "revalidate") => {
    setBusy(true);
    setBanner(null);
    try {
      const reason = withdrawReasons[articleId]?.trim() || "Withdrawn by operator via admin dashboard";
      const res = await fetch(`/api/admin/articles/${encodeURIComponent(articleId)}/withdraw`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(action === "withdraw" ? { action, reason } : { action }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        message?: string;
        gate_passed?: boolean;
        review_approved?: boolean | null;
      };
      if (!res.ok) {
        setBanner({ kind: "error", text: json.message ?? `Article ${action} failed.` });
        return;
      }
      if (action === "withdraw") {
        setBanner({
          kind: "info",
          text: `Article ${articleId.slice(0, 8)} withdrawn (revisions & bookmarks preserved).`,
        });
      } else {
        setBanner({
          kind: "info",
          text: `Article ${articleId.slice(0, 8)} revalidated — deterministic gate: ${json.gate_passed ? "PASS" : "FAIL"}.`,
        });
      }
      await loadDashboard(statusFilter);
    } catch {
      setBanner({ kind: "error", text: `Network error while performing article ${action}.` });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="xcura-app admin-app">
      <header className="sticky-header">
        <div className="header-inner admin-header-inner">
          <div className="brand-group">
            <h1 className="brand-wordmark">xcura Admin</h1>
            <Link href="/" className="btn-secondary admin-back-link">
              Back to Feed
            </Link>
          </div>
          <div className="header-controls">
            <button
              type="button"
              className="btn-theme"
              onClick={toggleTheme}
              aria-label={`Switch admin theme. Current: ${theme}`}
            >
              Theme: {theme === "light" ? "Light" : "Dark"}
            </button>
            {authState === "owner" && (
              <button
                type="button"
                className="btn-secondary"
                disabled={busy}
                onClick={() => void loadDashboard(statusFilter)}
              >
                Refresh
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="admin-container" id="main-content">
        {banner && (
          <div
            className={`status-banner ${banner.kind === "error" ? "admin-banner-error" : ""}`}
            role={banner.kind === "error" ? "alert" : "status"}
          >
            {banner.text}
          </div>
        )}

        {authState === "loading" && (
          <section className="admin-card" aria-label="Loading admin dashboard">
            <p>Checking owner authorization…</p>
          </section>
        )}

        {authState === "unauthenticated" && (
          <section className="admin-card" aria-label="Owner sign in">
            <h2>Owner Sign In Required</h2>
            <p className="admin-muted">
              All <code>/api/admin/*</code> endpoints require an authenticated owner session.
            </p>
            <form className="admin-form" onSubmit={handleLogin}>
              <label className="admin-field">
                <span>Owner email</span>
                <input
                  type="email"
                  required
                  value={loginEmail}
                  onChange={(e) => setLoginEmail(e.target.value)}
                  autoComplete="username"
                />
              </label>
              <label className="admin-field">
                <span>Password</span>
                <input
                  type="password"
                  required
                  value={loginPassword}
                  onChange={(e) => setLoginPassword(e.target.value)}
                  autoComplete="current-password"
                />
              </label>
              <button type="submit" className="btn-primary" disabled={busy}>
                Sign in as owner
              </button>
            </form>
          </section>
        )}

        {authState === "forbidden" && (
          <section className="admin-card" aria-label="Access denied">
            <h2>403 — Owner Role Required</h2>
            <p className="admin-muted">
              Your account does not have the <code>owner</code> role required to access the xcura
              operations dashboard.
            </p>
          </section>
        )}

        {authState === "owner" && health && (
          <div className="admin-grid">
            {/* 1. Health & Pause Controls */}
            <section className="admin-card" aria-labelledby="heading-health">
              <div className="admin-card-header">
                <h2 id="heading-health">System Health &amp; Pause Control</h2>
                <span className={`admin-pill ${health.db.ready ? "admin-pill-ok" : "admin-pill-err"}`}>
                  DB: {health.status} ({health.db.engine})
                </span>
              </div>
              <dl className="admin-kv-grid">
                <div>
                  <dt>Pipeline State</dt>
                  <dd data-testid="pipeline-pause-status">
                    {health.paused.generation_paused ? "Paused" : "Active"}
                  </dd>
                </div>
                <div>
                  <dt>Published / Draft / Withdrawn</dt>
                  <dd>
                    {health.library.published_articles} / {health.library.draft_articles} /{" "}
                    {health.library.withdrawn_articles}
                  </dd>
                </div>
                <div>
                  <dt>Concepts / Users</dt>
                  <dd>
                    {health.library.total_concepts} / {health.library.total_users}
                  </dd>
                </div>
                <div>
                  <dt>Expired Leases</dt>
                  <dd>{health.jobs_summary.expired_leases}</dd>
                </div>
              </dl>
              {health.paused.reason && (
                <p className="admin-muted">Pause reason: {health.paused.reason}</p>
              )}
              <div className="admin-inline-controls">
                <label className="admin-field admin-field-grow">
                  <span>Pause / resume reason (optional)</span>
                  <input
                    type="text"
                    value={pauseReason}
                    onChange={(e) => setPauseReason(e.target.value)}
                    placeholder="e.g. Provider maintenance window"
                  />
                </label>
                <button
                  type="button"
                  className={health.paused.generation_paused ? "btn-primary" : "btn-secondary"}
                  disabled={busy}
                  onClick={handleTogglePause}
                >
                  {health.paused.generation_paused ? "Resume Generation" : "Pause Generation"}
                </button>
              </div>
            </section>

            {/* 2. Reserve by Bucket & Daily Caps */}
            <section className="admin-card" aria-labelledby="heading-reserve">
              <div className="admin-card-header">
                <h2 id="heading-reserve">Reserve by Bucket &amp; Daily Caps</h2>
                <span className="admin-pill">
                  {health.reserve.total_published} / {health.reserve.target} target
                </span>
              </div>
              <dl className="admin-kv-grid">
                <div>
                  <dt>CS Fundamentals</dt>
                  <dd>{health.reserve.by_category.cs_fundamentals ?? 0}</dd>
                </div>
                <div>
                  <dt>CS Applied</dt>
                  <dd>{health.reserve.by_category.cs_applied ?? 0}</dd>
                </div>
                <div>
                  <dt>Discovery</dt>
                  <dd>{health.reserve.by_category.discovery ?? 0}</dd>
                </div>
                <div>
                  <dt>Daily Briefs ({health.reserve.daily_caps.day})</dt>
                  <dd data-testid="daily-briefs-counter">
                    {health.reserve.daily_caps.briefs_started} / {health.reserve.daily_caps.briefs_cap}
                  </dd>
                </div>
                <div>
                  <dt>First Publications</dt>
                  <dd>
                    {health.reserve.daily_caps.first_publications} /{" "}
                    {health.reserve.daily_caps.first_publications_cap}
                  </dd>
                </div>
                <div>
                  <dt>Revision Jobs</dt>
                  <dd>
                    {health.reserve.daily_caps.revision_jobs_started} /{" "}
                    {health.reserve.daily_caps.revision_jobs_cap}
                  </dd>
                </div>
              </dl>
              <div className="admin-domain-chips" aria-label="Published reserve by domain">
                {Object.entries(health.reserve.by_domain).map(([domain, count]) => (
                  <span key={domain} className="admin-chip">
                    {domain}: <strong>{count}</strong>
                  </span>
                ))}
              </div>
            </section>

            {/* 3. Provider Health & Quota/Cost Status */}
            <section className="admin-card" aria-labelledby="heading-providers">
              <div className="admin-card-header">
                <h2 id="heading-providers">Provider Health &amp; Quota / Cost</h2>
                <span className="admin-pill">{health.ai_providers.status}</span>
              </div>
              <dl className="admin-kv-grid">
                <div>
                  <dt>Paid Inference Budget</dt>
                  <dd>${health.quota_cost.paid_inference_budget_usd} (paid_fallback: false)</dd>
                </div>
                <div>
                  <dt>Estimated Cost</dt>
                  <dd data-testid="quota-cost-status">{health.quota_cost.estimated_cost_usd}</dd>
                </div>
                <div>
                  <dt>Provider Quota Remaining</dt>
                  <dd data-testid="quota-remaining-status">
                    {health.quota_cost.provider_quota_remaining}
                  </dd>
                </div>
              </dl>
              <p className="admin-muted">{health.quota_cost.note}</p>

              {health.ai_providers.states.length === 0 ? (
                <p className="admin-muted">
                  No provider capability probes recorded yet (standalone offline mode).
                </p>
              ) : (
                <div className="admin-table-wrap">
                  <table className="admin-table">
                    <thead>
                      <tr>
                        <th>Provider</th>
                        <th>Status</th>
                        <th>Verified</th>
                        <th>Capability Evidence</th>
                        <th>Attempts Today</th>
                        <th>Failures</th>
                        <th>Last Error</th>
                      </tr>
                    </thead>
                    <tbody>
                      {health.ai_providers.states.map((p) => (
                        <tr key={p.provider}>
                          <td>{p.provider}</td>
                          <td>{p.status}</td>
                          <td>{p.verified ? "yes" : "no"}</td>
                          <td>{formatCapabilityEvidence(p.capability_evidence)}</td>
                          <td>{p.attempts_today}</td>
                          <td>{p.consecutive_failures}</td>
                          <td>{p.last_error ?? "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            {/* 4. Manual Brief Request */}
            <section className="admin-card" aria-labelledby="heading-briefs">
              <h2 id="heading-briefs">Manual Brief Request (25/day Cap)</h2>
              <form className="admin-form" onSubmit={handleCreateBrief}>
                <label className="admin-field">
                  <span>Request mode</span>
                  <select
                    value={briefMode}
                    onChange={(e) => setBriefMode(e.target.value as "plan_next" | "custom")}
                  >
                    <option value="plan_next">Plan next from editorial planner</option>
                    <option value="custom">Custom brief</option>
                  </select>
                </label>

                {briefMode === "plan_next" ? (
                  <label className="admin-field">
                    <span>Batch count (1–25)</span>
                    <input
                      type="number"
                      min={1}
                      max={25}
                      value={planCount}
                      onChange={(e) => setPlanCount(Number(e.target.value))}
                    />
                  </label>
                ) : (
                  <>
                    <label className="admin-field">
                      <span>Category</span>
                      <select
                        value={briefCategory}
                        onChange={(e) =>
                          setBriefCategory(
                            e.target.value as "cs_fundamentals" | "cs_applied" | "discovery",
                          )
                        }
                      >
                        <option value="discovery">Discovery</option>
                        <option value="cs_fundamentals">CS Fundamentals</option>
                        <option value="cs_applied">CS Applied</option>
                      </select>
                    </label>
                    <label className="admin-field">
                      <span>Domain</span>
                      <input
                        type="text"
                        required
                        value={briefDomain}
                        onChange={(e) => setBriefDomain(e.target.value)}
                      />
                    </label>
                    {briefCategory !== "discovery" && (
                      <label className="admin-field">
                        <span>Primary concept ID</span>
                        <input
                          type="text"
                          required
                          value={briefConcept}
                          onChange={(e) => setBriefConcept(e.target.value)}
                          placeholder="e.g. os.virtual_memory"
                        />
                      </label>
                    )}
                    <label className="admin-field">
                      <span>Learning objective</span>
                      <input
                        type="text"
                        required
                        value={briefObjective}
                        onChange={(e) => setBriefObjective(e.target.value)}
                      />
                    </label>
                  </>
                )}

                <button type="submit" className="btn-primary" disabled={busy}>
                  Enqueue Brief
                </button>
              </form>
            </section>

            {/* 5. Jobs / Drafts / Rejections / Quarantine */}
            <section className="admin-card admin-card-wide" aria-labelledby="heading-jobs">
              <div className="admin-card-header">
                <h2 id="heading-jobs">Jobs, Drafts, Rejections &amp; Quarantine</h2>
                <label className="admin-filter-label">
                  <span>Filter status</span>
                  <select
                    value={statusFilter}
                    onChange={(e) => {
                      const next = e.target.value;
                      setStatusFilter(next);
                      void loadDashboard(next);
                    }}
                  >
                    <option value="">All statuses</option>
                    <option value="queued">queued</option>
                    <option value="leased">leased</option>
                    <option value="drafted">drafted</option>
                    <option value="review_pending">review_pending</option>
                    <option value="retry_wait">retry_wait</option>
                    <option value="rejected">rejected</option>
                    <option value="quarantined">quarantined</option>
                    <option value="published">published</option>
                  </select>
                </label>
              </div>

              {!jobsData || jobsData.jobs.length === 0 ? (
                <p className="admin-muted">No pipeline jobs recorded for the selected filter.</p>
              ) : (
                <div className="admin-table-wrap">
                  <table className="admin-table">
                    <thead>
                      <tr>
                        <th>Job</th>
                        <th>Status</th>
                        <th>Domain / Concept</th>
                        <th>Attempts</th>
                        <th>Last Error</th>
                        <th>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {jobsData.jobs.map((job) => (
                        <tr key={job.id}>
                          <td>
                            <code>{job.id.slice(0, 8)}</code>
                          </td>
                          <td>{job.status}</td>
                          <td>
                            {job.domain ?? "—"}
                            {job.primary_concept ? ` (${job.primary_concept})` : ""}
                          </td>
                          <td>
                            {job.attempts} / rev {job.review_attempts}
                          </td>
                          <td>{job.last_error ?? "—"}</td>
                          <td>
                            {job.status !== "published" && (
                              <button
                                type="button"
                                className="btn-secondary admin-btn-sm"
                                disabled={busy}
                                onClick={() => void handleRetryJob(job.id)}
                              >
                                Retry
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            {/* 6. Articles Withdraw & Revalidate Controls */}
            <section className="admin-card admin-card-wide" aria-labelledby="heading-articles">
              <h2 id="heading-articles">Articles — Withdraw &amp; Revalidate</h2>
              {!jobsData || jobsData.articles.length === 0 ? (
                <p className="admin-muted">No articles in database.</p>
              ) : (
                <div className="admin-table-wrap">
                  <table className="admin-table">
                    <thead>
                      <tr>
                        <th>Title</th>
                        <th>Status</th>
                        <th>Domain</th>
                        <th>Rev / Score</th>
                        <th>Withdraw Reason</th>
                        <th>Controls</th>
                      </tr>
                    </thead>
                    <tbody>
                      {jobsData.articles.slice(0, 15).map((article) => (
                        <tr key={article.id}>
                          <td>{article.title}</td>
                          <td>{article.status}</td>
                          <td>{article.domain}</td>
                          <td>
                            v{article.version ?? 0} / {article.quality_score ?? "—"}
                          </td>
                          <td>
                            <input
                              type="text"
                              className="admin-inline-input"
                              aria-label={`Withdrawal reason for ${article.title}`}
                              placeholder="Reason for withdrawal"
                              value={withdrawReasons[article.id] ?? article.withdrawal_reason ?? ""}
                              onChange={(e) =>
                                setWithdrawReasons((prev) => ({
                                  ...prev,
                                  [article.id]: e.target.value,
                                }))
                              }
                            />
                          </td>
                          <td className="admin-actions-cell">
                            <button
                              type="button"
                              className="btn-secondary admin-btn-sm"
                              disabled={busy}
                              onClick={() => void handleArticleAction(article.id, "revalidate")}
                            >
                              Revalidate
                            </button>
                            {article.status !== "withdrawn" && (
                              <button
                                type="button"
                                className="btn-secondary admin-btn-sm admin-btn-danger"
                                disabled={busy}
                                onClick={() => void handleArticleAction(article.id, "withdraw")}
                              >
                                Withdraw
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            {/* 7. Manual Artifact Import */}
            <section className="admin-card admin-card-wide" aria-labelledby="heading-import">
              <h2 id="heading-import">Manual Artifact Import</h2>
              <p className="admin-muted">
                Import an offline-authored article JSON bundle (article, verified sources,
                author_provider, and independent review). Enforces deterministic gate, independent
                review, and 25/day caps.
              </p>
              <form className="admin-form" onSubmit={handleManualImport}>
                <label className="admin-field">
                  <span>Import JSON bundle</span>
                  <textarea
                    rows={5}
                    value={importJson}
                    onChange={(e) => setImportJson(e.target.value)}
                    placeholder='{"article": {...}, "sources": [...], "author_provider": "...", "review": {...}}'
                  />
                </label>
                <button type="submit" className="btn-primary" disabled={busy || !importJson.trim()}>
                  Validate &amp; Import Artifact
                </button>
              </form>
            </section>

            {/* 8. Recent Audit Events */}
            <section className="admin-card admin-card-wide" aria-labelledby="heading-audit">
              <h2 id="heading-audit">Recent Audit Events</h2>
              {!jobsData || jobsData.recent_audit_events.length === 0 ? (
                <p className="admin-muted">No audit events recorded yet.</p>
              ) : (
                <div className="admin-table-wrap">
                  <table className="admin-table">
                    <thead>
                      <tr>
                        <th>ID</th>
                        <th>Action</th>
                        <th>Actor</th>
                        <th>Timestamp</th>
                      </tr>
                    </thead>
                    <tbody>
                      {jobsData.recent_audit_events.slice(0, 12).map((evt) => (
                        <tr key={evt.id}>
                          <td>{evt.id}</td>
                          <td>
                            <code>{evt.action}</code>
                          </td>
                          <td>{evt.actor}</td>
                          <td>{evt.created_at}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>
        )}
      </main>
    </div>
  );
}
