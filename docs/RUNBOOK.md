# xcura v1.1 Operations Runbook

This runbook documents how to configure, migrate, run, back up, restore, monitor, and roll back **xcura** locally or on a self-hosted PostgreSQL host. It intentionally avoids unverified production, hosting, or third-party provider claims (see [Explicit Non-Claims](#10-explicit-non-claims)).

---

## 1. Environment Variables

Active runtime environment variables read by `src/`:

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `DATABASE_URL` | Optional (dev/test); **Required** for PostgreSQL production | Unset (uses embedded `@electric-sql/pglite` in dev/test) | PostgreSQL connection string (`postgres://user:pass@host:5432/xcura`) read by `src/lib/db/client.ts`. |
| `XCURA_CURSOR_SECRET` | **Required** in `NODE_ENV=production` (`>= 32` chars) | Ephemeral dev secret in non-production | HMAC secret for signing pagination cursors (`src/lib/feed/cursor.ts`). Production fails fast if missing or `< 32` chars. |
| `XCURA_TIMEZONE` | Optional | `America/Los_Angeles` | IANA timezone for daily feed slots and `25/day` generation caps (`src/lib/config/loader.ts`). |
| `XCURA_PAID_INFERENCE_BUDGET_USD` | Optional | `0` | Config override read by `src/lib/config/loader.ts`; hard-validated to strictly `0`. |
| `XCURA_PAID_FALLBACK` | Optional | `false` | Config override read by `src/lib/config/loader.ts`; hard-validated to strictly `false`. |
| `XCURA_DAILY_FEED_MAX` | Optional | `100` | Maximum daily feed items per user (`src/lib/config/loader.ts`; hard cap `<= 100`). |
| `XCURA_DAILY_NEW_BRIEFS_MAX` | Optional | `25` | Maximum daily new brief starts (`src/lib/config/loader.ts`; hard cap `<= 25`). |
| `XCURA_DAILY_FIRST_PUBLICATIONS_MAX` | Optional | `25` | Maximum daily first publications (`src/lib/config/loader.ts`; hard cap `<= 25`). |
| `XCURA_UNSEEN_RESERVE_TARGET` | Optional | `300` | Target unseen published reserve size (`src/lib/config/loader.ts`). |
| `NODE_ENV` | Standard | `development` | Set to `production` for production builds/runtime (`next build && next start`); controls `Secure` session cookies, cursor secret enforcement, and test-environment guards. |

Notes on non-env configuration:
- Base defaults are loaded from `seed/defaults.json` and validated against `xcuraConfigSchema`.
- Invite codes and user/owner accounts are stored in PostgreSQL (`invite_codes`, `app_users`, `user_credentials`) rather than bootstrapped from environment variables.
- Provider enablement and Gemini free-only billing verification are enforced via `ProviderOperatorConfig` (`billingStatus: "free_only_verified"`) and fail-closed capability probes (`src/lib/providers/policy.ts`), not runtime environment variables.

Hard constraints enforced in code (`src/lib/config/schema.ts`):
- `paid_inference_budget_usd` is strictly `0` (`$0` paid inference).
- `paid_fallback` is strictly `false`.
- `daily_new_briefs_max <= 25` and `daily_first_publications_max <= 25`.
- `daily_feed_max <= 100`.
- The web app runs standalone with **zero AI providers configured**; readers always have full access to the seeded and published library.

---

## 2. Database Migrations

Migrations are SQL-only and **additive-only** under `migrations/`:
- `0001_init.sql` — Core articles, revisions, concepts, sources, feed slots, mastery, jobs, `generation_days`, and `audit_events`.
- `0002_m2_auth_and_state.sql` — Invite-only auth (`app_users`, `user_credentials`, `user_sessions`, `invite_codes`), `preferences`, `reading_state`, `assessment_attempts`, RLS policies.
- `0003_m2_rls_hardening.sql` — Non-superuser-safe RLS hardening (disables RLS on `user_sessions` so non-superuser roles can authenticate by `token_hash`).
- `0003_m3_pipeline_state.sql` — Curriculum/pipeline state, revision budget, source evidence hashes, duplicate fingerprints, and stale frontier expiry.
- `0004_m4_providers_scheduler.sql` — `provider_state`, `scheduler_runs`, atomic provider daily caps/cooldowns.
- `0005_m5_admin_ops.sql` — Durable `pipeline_controls` pause flag and `audit_events_created_at_idx`.

Run migrations explicitly before starting the web server or worker against PostgreSQL:

```bash
DATABASE_URL="postgres://..." npm run db:migrate
```

Migrations are tracked in `schema_migrations` and are idempotent across repeated runs.

---

## 3. Worker Startup, Scheduling & Pause Controls

The content pipeline worker (`src/worker/index.ts`) runs as a single bounded cycle and exits cleanly:

```bash
# Dry-run: verifies DB readiness and previews planned briefs without mutating caps or articles
npm run worker:run -- --dry-run

# Deterministic mock run (tests/local verification only; blocks outbound provider transport)
npm run worker:run -- --mock --dry-run
npm run worker:run -- --mock --max-jobs=3

# Fail-closed real provider cycle (requires eligible, probed providers; $0 paid fallback)
npm run worker:run -- --max-jobs=5
```

CLI flags:
- `--dry-run` — Checks DB readiness and previews editorial plan without mutating articles or daily caps.
- `--mock` — Uses deterministic in-memory mock providers (test/local simulation only).
- `--force-schedule` — Forces scheduler catch-up evaluation even outside the scheduled window.
- `--max-jobs=<0..25>` — Caps jobs processed in a single cycle (default `3`, hard-capped at `25`).

### Worker Lease Fencing & Catch-Up
- Every claimed job increments a monotonic `fencing_token` in PostgreSQL and forwards that token to `runPipelineJob`. Stale workers fail closed with `StaleFencingTokenError`.
- Expired leases are automatically reclaimed on the next worker cycle.
- Missed daily runs are caught up with `on_missed: catch_up_one` (at most one missed day per cycle, still bounded by `25/day` caps).

### Pausing & Resuming Generation
Operators can pause or resume generation from the owner-only `/admin` dashboard UI or directly via the Admin API:

```bash
curl -X POST http://127.0.0.1:3000/api/admin/pause \
  -H "content-type: application/json" \
  -H "cookie: xcura_session=<owner-session>" \
  -d '{"paused": true, "reason": "Scheduled maintenance"}'
```

When paused, `runWorkerCycle` skips planning and job execution while reporting `paused: true` in its JSON summary, and all reader-facing endpoints continue serving normally.

---

## 4. `neuros.yaml` Registration & Execution

`neuros.yaml` conforms to NeurOs contract `0.1` and registers the `daily_content_pipeline` workflow:

```yaml
neuros: "0.1"
name: xcura
workflows:
  daily_content_pipeline:
    run: "npm run worker:run"
    version: 1
    schedule: "30 0 * * *"
    timezone: "America/Los_Angeles"
    on_missed: "catch_up_one"
    level: 1
```

Validate the manifest locally:

```bash
neuros validate --json
```

**Standalone guarantee:** If the NeurOs daemon/scheduler is stopped or unavailable, operators can invoke `npm run worker:run` directly (via cron, systemd timer, or manually), and the web application serves readers independently.

---

## 5. Owner-Only Audited Admin APIs & Manual Artifact Import

All `/api/admin/*` endpoints require an authenticated session with `role === 'owner'` (`401` unauthenticated, `403` for `reader` accounts) and record durable rows in `audit_events` with sensitive fields redacted (`src/lib/security/redact.ts`):

| Endpoint | Method | Purpose |
| --- | --- | --- |
| `/api/admin/health` | `GET` | DB readiness, reserve by category/domain, daily cap usage, provider health & capability evidence, pause status, and quota/cost telemetry (explicitly `unknown` when unavailable). |
| `/api/admin/jobs` | `GET` | Lists recent jobs (optional `?status=` and `?limit=`), articles, and recent `audit_events`. |
| `/api/admin/jobs/:id/retry` | `POST` | Requeues a non-published job with expired/no active lease and bumps `fencing_token`. |
| `/api/admin/pause` | `POST` | Toggles durable `pipeline_controls` (`generation`) pause state with audit log. |
| `/api/admin/briefs` | `POST` | Queues manual briefs (`mode: "plan_next"` or custom brief) strictly obeying `25/day` caps (`429` when cap reached). |
| `/api/admin/articles/:id/withdraw` | `POST` | Withdraws an article (`action: "withdraw"`, requires `reason`) or re-runs deterministic gate/review validation (`action: "revalidate"`). |
| `/api/admin/import` | `POST` | Imports a manually authored article JSON artifact through the deterministic gate, independent review check, and `25/day` publication cap. |

### Manual Artifact Import Example

```bash
curl -X POST http://127.0.0.1:3000/api/admin/import \
  -H "content-type: application/json" \
  -H "cookie: xcura_session=<owner-session>" \
  -d @./path/to/article-import.json
```

The owner-only `/admin` operations dashboard UI provides interactive controls for all of the endpoints above (reserve/cap visibility, provider health and explicit `unknown` quota/cost status, pause toggle, job retry, manual brief requests, manual artifact import, article withdraw/revalidate, and recent audit events).

---

## 6. Provider Eligibility & Policy Verification Evidence

Eligible providers (`src/lib/providers/`):
1. `codex_cli` — Subscription/CLI-authenticated Codex CLI (`codex`).
2. `claude_code` — Subscription/CLI-authenticated Claude Code CLI (`claude`).
3. `gemini_free_api` — Gemini API **only** when billing is explicitly verified disabled via operator config (`billingStatus: "free_only_verified"`) and a passing capability probe (`billingEnabled: false`, `freeTierOnly: true`) in `src/lib/providers/policy.ts`.

Policy enforcement:
- **Fail-closed probes:** Every provider must pass a local capability probe before being marked `ready`. Unprobed, unauthenticated, rate-limited, or billing-unverified providers are skipped without falling back to paid inference.
- **Independent review:** Author and reviewer must be distinct eligible providers; if no independent reviewer is available, drafts are quarantined (`quarantined`) rather than self-approved.
- **Explicit `unknown` quota/cost:** Because CLI subscriptions and free tiers do not expose authoritative billing/quota APIs, `GET /api/admin/health` reports `quota_cost.estimated_cost_usd: "unknown"`, `provider_quota_remaining: "unknown"`, and `billing_telemetry_available: false`.

---

## 7. Host Limitations

- **Local / Self-Hosted Focus:** Verified on Linux Node.js `>=22 <25` with embedded `@electric-sql/pglite` and PostgreSQL 16.
- **Embedded PGlite vs. PostgreSQL:** Embedded PGlite is intended for single-process local development and automated testing. Multi-process deployments (web server + separate worker) require a shared PostgreSQL instance via `DATABASE_URL`.
- **Single-Host Rate Limiting:** API rate limits are tracked in-memory per process with bounded pruning (`pruneExpiredRateLimits` in `src/lib/api/rate-limit.ts`); multi-instance or high-volume public internet exposure requires an upstream reverse proxy/WAF.
- **No External Object Storage:** Visuals are strictly data-only JSON rendered by 11 vetted client templates (no untrusted HTML/SVG uploads or external CDN required).

---

## 8. Backup & Restore

### Deterministic Logical JSON Snapshot (Container / CI / PGlite / PostgreSQL)

Works identically on PostgreSQL and PGlite without requiring external `pg_dump` binaries:

```bash
# Export deterministic, dependency-ordered snapshot inside a REPEATABLE READ
# transaction with a SHA-256 integrity checksum
npm run db:backup -- --out backups/xcura-snapshot.json

# Restore snapshot (verifies SHA-256 checksum, restores all 25 tables transactionally,
# re-links articles.current_revision, and resets audit_events identity sequence)
npm run db:restore -- --in backups/xcura-snapshot.json
```

Snapshots preserve all operational tables including `articles`, `revisions`, `bookmarks`, `mastery`, `generation_days` (daily cap counters), `jobs`, `pipeline_controls`, and `audit_events`. Tampered snapshots fail checksum verification before any write occurs.

> **PostgreSQL RLS Role Requirement:** Because 9 user-scoped tables enforce Row-Level Security (`preferences`, `feed_days`, `feed_slots`, `bookmarks`, `interactions`, `reading_state`, `mastery`, `user_interest`, `assessment_attempts` per `0002_m2_auth_and_state.sql` and `0003_m2_rls_hardening.sql`), `npm run db:backup` and `npm run db:restore` against PostgreSQL **must connect as a role with `BYPASSRLS`** (or the table owner / superuser). Running backup/restore as a restricted non-owner application role without `BYPASSRLS` will omit or reject RLS-protected rows when `app.current_user_id` is unset.

### Native PostgreSQL `pg_dump` / `pg_restore` (PostgreSQL Hosts)

For production PostgreSQL hosts with `postgresql-client` installed:

```bash
# Logical custom-format dump
pg_dump "$DATABASE_URL" --format=custom --no-owner --no-privileges \
  --file="backups/xcura-$(date -u +%Y%m%dT%H%M%SZ).dump"

# Restore into a target database
pg_restore --clean --if-exists --no-owner --no-privileges \
  --dbname="$DATABASE_URL" backups/xcura-20261219T000000Z.dump
```

Always test restores against a scratch database before relying on a backup in production.

---

## 9. Deployment Rollback

1. **Pause generation first** (`POST /api/admin/pause` with `{ "paused": true }`) so no worker writes occur during rollback.
2. **Content-only rollback:** Revisions are immutable. Withdraw a problematic article immediately via `POST /api/admin/articles/:id/withdraw` without redeploying the application.
3. **Application rollback:** Because all SQL migrations are additive-only and backward-compatible with `0001_init.sql` invariants, redeploy the previous container/git commit and restart `next start`.
4. **Database rollback (if required):** Restore the pre-release snapshot using `npm run db:restore -- --in <snapshot.json>` or `pg_restore`, then run `GET /healthz` and `GET /api/admin/health` to verify readiness before resuming generation.

---

## 10. Explicit Non-Claims

- **No unverified production SLA or cloud hosting claims:** xcura has been verified locally and in CI; no claims are made regarding multi-region HA, managed cloud hosting, or production traffic capacity beyond the local `<500ms` p95 feed latency benchmark.
- **No unverified AI provider availability or quota claims:** Provider readiness depends on local CLI authentication and upstream free-tier limits at runtime. Cost and remaining provider quota are explicitly reported as `"unknown"` when authoritative telemetry is unavailable.
- **No live paid inference:** Paid inference fallback is disabled by hard constraint (`paid_inference_budget_usd: 0`, `paid_fallback: false`).
