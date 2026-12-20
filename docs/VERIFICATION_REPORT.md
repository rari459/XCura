# xcura v1.1 — Verification & Operator Sign-Off Report

- **Repository:** `/paperclip/neuros/xcura` (`xcura@1.1.0`)
- **Branch:** `feat/m6b-verification-report` (branched from `main` at `92113f88f054c4dc522fc11306af85d8c0ae2caf`)
- **Verification Date (UTC):** `2026-12-20`
- **Verification Scope:** Local deterministic test suite (`vitest` with embedded `@electric-sql/pglite`), static checks (`tsc`, `eslint`), production Next.js Turbopack build, NeurOs manifest validation (`contract 0.1`), and mock dry-run worker cycle.
- **Production Readiness Status:** **NOT YET OPERATOR-SIGNED FOR PRODUCTION.** Local and CI-level deterministic verification is complete, but target deployment, live PostgreSQL operations, and real AI provider eligibility/capability sign-off remain **operator-gated** (see [Section 4](#4-operator-sign-off-checklist--unresolved-external-prerequisites)).

---

## 1. Full Acceptance Test Matrix (`docs/IMPLEMENTATION.md`)

All 25 required acceptance test IDs (`F01–F11`, `M01`, `G01–G08`, `S01–S03`, `U01`, `O01`) are mapped below to their exact passing test files and test names verified on `feat/m6b-verification-report`.

> **Note on browser E2E specs:** `tests/e2e/m1-ui.spec.ts` and `tests/e2e/m5-admin.spec.ts` are Playwright + `@axe-core/playwright` browser tests configured to run in CI (`.github/workflows/ci.yml`, job `e2e-playwright`) and are listed alongside the Vitest/jsdom + `axe-core` tests executed locally in `npm test`.

### 1.1 Feed (`F01–F11`)

| ID | Requirement Summary (`docs/IMPLEMENTATION.md`) | Verified Test File(s) | Exact Passing Test Name(s) | Local Status |
| --- | --- | --- | --- | --- |
| **F01** | Default 100-item feed yields 45/30/25 split; 10 due review slots included in totals | `tests/m2-feed-f01-f11.test.ts`<br>`tests/m1-preferences.test.ts` | `F01 & F11: default 100-slot feed yields 45/30/25 with 10 due reinforcement slots and traceable reason codes`<br>`computes 45 fundamentals, 30 applied, 25 discovery, and 10 reinforcement for default 100 slots` | **PASS** (Vitest) |
| **F02** | Custom ratio 0% CS excludes CS; 100% CS excludes discovery | `tests/m2-feed-f01-f11.test.ts` | `F02: custom ratios 0% CS excludes CS; 100% CS excludes discovery` | **PASS** (Vitest) |
| **F03** | Zero-weight topic excluded; invalid all-zero domain config rejected | `tests/m2-feed-f01-f11.test.ts`<br>`tests/config.test.ts`<br>`tests/m1-preferences.test.ts` | `F03: zero-weight domain is excluded and all-zero domain config is rejected with 400`<br>`rejects negative domain weights and all-zero weights when cs_share > 0`<br>`rejects invalid all-zero CS domain weights when CS share > 0` | **PASS** (Vitest) |
| **F04** | Parallel requests across devices & 100+ fetches never exceed 100 unique daily slots or duplicate positions | `tests/m2-feed-f01-f11.test.ts` | `F04: parallel fetches across devices never exceed 100 unique daily slots or duplicate positions` | **PASS** (Vitest) |
| **F05** | Refresh/back preserves ordering & slide state; stale cursor returns 409 on next local day; DST & timezone-change tested | `tests/m2-feed-f01-f11.test.ts`<br>`tests/e2e/m1-ui.spec.ts` (CI Playwright) | `F05: refresh preserves order, stale cursor returns 409 rollover metadata, DST & timezone edit take effect next rollover only`<br>*(CI E2E)* `supports keyboard arrow navigation, reduced motion, gesture separation & preserves slide position across tabs` | **PASS** (Vitest)<br>*CI E2E configured* |
| **F06** | Scarcity returns fewer items or explicit shortage; no silent excluded-topic fallback | `tests/m2-feed-f01-f11.test.ts` | `F06: scarcity returns fewer items with explicit shortage and never violates excluded topics` | **PASS** (Vitest) |
| **F07** | Changing settings recomposes undelivered slots only (with optimistic concurrency `version`) | `tests/m2-feed-f01-f11.test.ts` | `F07: settings change recomposes undelivered slots only and enforces optimistic concurrency version` | **PASS** (Vitest) |
| **F08** | Bookmarks survive archive/revision; withdrawn articles display notice | `tests/m2-feed-f01-f11.test.ts`<br>`tests/m1-fixtures.test.ts`<br>`tests/m5-admin-apis.test.ts` | `F08: bookmarks survive archive & new revision with revisionNotice, and withdrawn articles show notice`<br>`excludes withdrawn articles from active feed while keeping them accessible for Saved notices`<br>`POST /api/admin/articles/:id/withdraw supports revalidate and withdraw while preserving revisions & bookmarks` | **PASS** (Vitest) |
| **F09** | All AI providers offline still serves validated library & offline PWA queue works standalone | `tests/m1-u01-a11y-and-f09.test.ts`<br>`tests/m4-worker-g08-neuros.test.ts`<br>`tests/m1-offline-queue.test.ts`<br>`tests/m1-hardening.test.ts`<br>`tests/e2e/m1-ui.spec.ts` (CI Playwright) | `GET /api/feed requires auth and serves validated PostgreSQL library without any AI provider`<br>`POST /api/events handles idempotent event deduplication in PostgreSQL without allocating offline slots`<br>`ships valid xcura PWA webmanifest and offline service worker`<br>`F09 & NeurOs standalone CLI: mock/dry-run cycles succeed deterministically and fail-closed worker never blocks web feed`<br>`flushes queued events idempotently on reconnect and retains failed ones`<br>`returns 503 JSON { ok: false, offline: true } on /api/feed cold-offline cache miss`<br>*(CI E2E)* `functions offline, queues idempotent interactions without allocating offline slots, and flushes on reconnect` | **PASS** (Vitest)<br>*CI E2E configured* |
| **F10** | Assessment-disabled removes standalone assessment; no forced quiz | `tests/m2-feed-f01-f11.test.ts` | `F10: assessment-disabled removes standalone assessments, strips quizzes, and rejects answer submissions` | **PASS** (Vitest) |
| **F11** | Reason codes trace to actual ranking; deterministic tie-break | `tests/m2-feed-f01-f11.test.ts` | `F01 & F11: default 100-slot feed yields 45/30/25 with 10 due reinforcement slots and traceable reason codes`<br>`F11: deterministic ranker tie-break is identical for same (user, day, article)` | **PASS** (Vitest) |

### 1.2 Mastery (`M01`)

| ID | Requirement Summary (`docs/IMPLEMENTATION.md`) | Verified Test File(s) | Exact Passing Test Name(s) | Local Status |
| --- | --- | --- | --- | --- |
| **M01** | Read/like never implies understood; quiz correct without reveal promotes evidence; delayed review required for retention; repeated answer idempotent; wrong answer schedules review; no answer key leaked initially; anti-timezone-hopping | `tests/m2-mastery-m01.test.ts` | `M01: answer key is never leaked in initial /api/feed or /api/articles/:id payloads`<br>`M01: read, dwell, and likes never promote to understood; EWMA interest updates cleanly`<br>`M01: correct quiz without reveal promotes to understood, repeated answer is idempotent, delayed >=7d promotes to retained, wrong answer steps back & schedules next-day review`<br>`M01/anti-tz-hop: mid-day timezone PATCH cannot unlock a second credited assessment attempt on the same active feed day` | **PASS** (Vitest) |

### 1.3 Generation & Pipeline (`G01–G08`)

| ID | Requirement Summary (`docs/IMPLEMENTATION.md`) | Verified Test File(s) | Exact Passing Test Name(s) | Local Status |
| --- | --- | --- | --- | --- |
| **G01** | 100 concurrent brief claims `<= 25` distinct new briefs/day (failed attempts count); 100 concurrent publications `<= 25` first publishes/day | `tests/m3-pipeline-g01-g02-g05-g06.test.ts`<br>`tests/m6-benchmark.test.ts`<br>`tests/m4-manual-import.test.ts` | `100 concurrent brief claims create <=25 distinct new briefs/day and count failed attempts`<br>`100 concurrent publication attempts allow <=25 first publishes/day`<br>`executes a bounded <=25/day simulated batch, measures reserve/gate/reviewer distributions, enforces caps, and verifies <500ms feed p95`<br>`enforces daily 25/day cap with 429 RATE_LIMITED and retry-after header` | **PASS** (Vitest) |
| **G02** | Crash after draft checkpoint resumes same artifact without re-authoring; crash after publish creates no duplicate | `tests/m3-pipeline-g01-g02-g05-g06.test.ts` | `resumes same draft checkpoint after crash without re-authoring and avoids duplicate publish` | **PASS** (Vitest) |
| **G03** | Provider auth/quota errors bounded; no paid fallback or billing-enabled Gemini; outbound test transport blocked | `tests/m4-providers-g03-s03.test.ts`<br>`tests/providers.test.ts`<br>`tests/config.test.ts` | `G03: fails closed by default, forbids paid_fallback, and blocks real outbound transport in tests`<br>`G03: Gemini adapter fails closed on billing ambiguity or billing-enabled responses`<br>`G03: enforces daily attempt caps, Retry-After cooldowns, auth failure halts, and blocks real execution transport`<br>`G03: routes Codex for CS, Claude for discovery, Gemini for research/planning, and enforces independent reviewer`<br>`M4 hardening: atomically enforces daily attempt cap under concurrent claims and upserts provider failures` | **PASS** (Vitest) |
| **G04** | Invalid schema, unknown source/concept, injection, arbitrary JS, duplicate, fabricated source, and reviewer hard fail rejected | `tests/m3-planner-gate-g04-g07.test.ts`<br>`tests/m4-manual-import.test.ts`<br>`tests/fixtures.test.ts` | `passes valid mock-authored articles with strict visual templates`<br>`rejects invalid schema, unknown concept, fabricated source, injection payload, and arbitrary JS`<br>`rejects exact/title/objective duplicates and high Jaccard similarity unless distinct angle documented`<br>`rejects reviewer hard-failures and non-independent reviewer verdicts (G04)`<br>`enforces deterministic gate and independent review requirement, auditing rejections` | **PASS** (Vitest) |
| **G05** | Reviewer unavailable quarantines draft (never auto-approves) | `tests/m3-pipeline-g01-g02-g05-g06.test.ts` | `quarantines job when reviewer is unavailable and never auto-approves` | **PASS** (Vitest) |
| **G06** | Revision preserves stable article ID & history; withdrawal clears/tracks reason; stale frontier removed | `tests/m3-pipeline-g01-g02-g05-g06.test.ts`<br>`tests/m3-hardening.test.ts` | `preserves stable article ID, revision history & bookmarks on revision/withdrawal and expires stale frontier`<br>`clears withdrawal_reason to NULL when republishing a withdrawn article via revision` | **PASS** (Vitest) |
| **G07** | Planner respects shortage and reserve target; stops when sufficient absent approved freshness need | `tests/m3-planner-gate-g04-g07.test.ts` | `prioritizes shortages and stops when unseen reserve target is satisfied` | **PASS** (Vitest) |
| **G08** | Expired lease recovery with monotonic fencing tokens; bounded retry caps & backoff; idempotent scheduler catch-up | `tests/m4-worker-g08-neuros.test.ts`<br>`tests/m3-hardening.test.ts` | `G08: recovers expired leases with monotonic fencing tokens and rejects stale worker writes`<br>`G08: enforces bounded backoff jitter (1/5/30 min) and retry caps`<br>`G08: idempotent scheduler catch-up runs current windows once without backdating or exceeding daily caps`<br>`M4 hardening: drains remaining same-day queued/retry_wait/expired-lease jobs while keeping planner/sweeps idempotent`<br>`M4 hardening: reclaims failed and stale running schedule windows, and schedules retry on drainJobs catch`<br>`M3/M4 integration: real-provider worker path passes pre-acquired fencingToken to runPipelineJob without double-incrementing`<br>`prevents a second worker from stealing a job during in-process gate repair and reviewer revise`<br>`guards acquireJobLeaseById against hijacking an unexpired active lease unless resume=true` | **PASS** (Vitest) |

### 1.4 Security (`S01–S03`)

| ID | Requirement Summary (`docs/IMPLEMENTATION.md`) | Verified Test File(s) | Exact Passing Test Name(s) | Local Status |
| --- | --- | --- | --- | --- |
| **S01** | Cross-user isolation (app + non-superuser PostgreSQL RLS) and unauthorized admin access denied (`401`/`403`) | `tests/m2-auth-s01-s03.test.ts`<br>`tests/m5-admin-apis.test.ts`<br>`tests/m4-manual-import.test.ts`<br>`tests/e2e/m5-admin.spec.ts` (CI Playwright) | `S01: rejects unauthenticated requests with standard {code, message, request_id} 401 errors`<br>`S01: enforces invite-only registration, cross-user isolation, and owner-only admin routes`<br>`S01/RLS: non-superuser PostgreSQL role supports full auth flows while enforcing cross-user RLS isolation`<br>`S01: rejects unauthenticated (401) and non-owner reader (403) on every /api/admin/* route`<br>`enforces owner-only authorization (401 unauthenticated, 403 reader, 201 owner)`<br>*(CI E2E)* `S01: all /api/admin/* endpoints reject unauthenticated requests with 401`<br>*(CI E2E)* `S01: /admin shows owner sign-in gate when unauthenticated and 403 gate for non-owner` | **PASS** (Vitest)<br>*CI E2E configured* |
| **S02** | SSRF (redirects, private IPs, DNS rebinding, trailing-dot, TOCTOU IP pinning) blocked; XSS payloads rendered safely as plain text | `tests/m3-curriculum-ssrf-s02.test.ts`<br>`tests/m3-hardening.test.ts`<br>`tests/m1-xss-sanitize.test.ts`<br>`tests/e2e/m1-ui.spec.ts` (CI Playwright) | `blocks private, loopback, link-local, CGNAT, and IPv4-mapped IPv6 addresses`<br>`blocks non-HTTPS URLs, embedded credentials, non-443 ports, and private IP literals`<br>`blocks DNS rebinding to private IPs and redirects to private IPs`<br>`enforces response size limits and strips embedded prompt instructions while storing evidence hashes`<br>`blocks trailing-dot blocked hostnames prior to DNS lookup and normalizes curated catalog matches`<br>`cancels 3xx redirect response bodies before following the next hop`<br>`pins DNS lookup to pre-validated public IP records for both single and all-records callbacks`<br>`blocks javascript:, data:, vbscript:, and protocol-relative URLs`<br>`renders malicious script and HTML payloads in article text and visual params safely as escaped plain text`<br>`escapes malicious payloads across code, simulation, and comparison templates`<br>*(CI E2E)* `executes zero injected scripts and exposes valid PWA manifest` | **PASS** (Vitest)<br>*CI E2E configured* |
| **S03** | Credentials, password hashes, session tokens, cursor secrets, and provider keys never serialized or logged | `tests/m2-auth-s01-s03.test.ts`<br>`tests/m4-providers-g03-s03.test.ts`<br>`tests/config.test.ts`<br>`tests/healthz.test.ts` | `S03: credentials, password hashes, tokens, and secrets are never serialized or logged`<br>`S03/hardening: cursor secret fails fast in production when missing or short and never leaks secret value`<br>`S03/hardening: rate-limit prunes expired buckets, bounds map size, and emits Retry-After on 429`<br>`S03: never persists or serializes provider credentials in provider_state or /api/admin/health`<br>`exposes only allowlisted public config and redacts secrets`<br>`returns 200 with DB readiness only and no secrets or AI provider health`<br>`returns 503 degraded response without leaking secrets or stack traces when DB readiness fails` | **PASS** (Vitest) |

### 1.5 UX & Accessibility (`U01`)

| ID | Requirement Summary (`docs/IMPLEMENTATION.md`) | Verified Test File(s) | Exact Passing Test Name(s) | Local Status |
| --- | --- | --- | --- | --- |
| **U01** | 360/390/430px & desktop layouts, light/dark themes, horizontal/vertical gesture separation, keyboard & reduced motion, zero horizontal overflow, readable diagrams, `axe-core` zero violations | `tests/m1-u01-a11y-and-f09.test.ts`<br>`tests/m5-admin-ui-a11y.test.ts`<br>`tests/m1-hardening.test.ts`<br>`tests/e2e/m1-ui.spec.ts` (CI Playwright)<br>`tests/e2e/m5-admin.spec.ts` (CI Playwright) | `passes axe-core with zero violations on XcuraShell (Feed tab)`<br>`passes axe-core with zero violations on Explore, Saved, and You/Settings tabs`<br>`passes axe-core across all 11 data-only visual templates`<br>`enforces responsive 640px cap, >=44px touch targets, pan-y gesture separation, themes, and reduced motion in CSS`<br>`passes axe-core on unauthenticated owner sign-in gate`<br>`passes axe-core on 403 non-owner access denied view`<br>`passes axe-core on authenticated owner dashboard and renders reserve, capability evidence, unknown quota/cost, and controls`<br>`defines responsive admin layout styles with overflow-safe tables in globals.css`<br>`syncs initial theme button with existing documentElement[data-theme='dark'] and toggles on first click`<br>`syncs initial theme from prefers-color-scheme: dark when data-theme is unset`<br>*(CI E2E)* `renders without horizontal overflow and passes axe-core at mobile-360 / mobile-390 / mobile-430 / desktop-1280`<br>*(CI E2E)* `O01/U01: authenticated owner /admin dashboard renders without overflow and passes axe-core at mobile-360 / mobile-390 / mobile-430 / desktop-1280` | **PASS** (Vitest + jsdom `axe-core`)<br>*CI Playwright E2E configured* |

### 1.6 Operations (`O01`)

| ID | Requirement Summary (`docs/IMPLEMENTATION.md`) | Verified Test File(s) | Exact Passing Test Name(s) | Local Status |
| --- | --- | --- | --- | --- |
| **O01** | Backup/restore tested (`REPEATABLE READ`, 25 tables + JSONB); jobs, failures & reserve visible; budget/quota explicitly `unknown` if unavailable; offline worker catch-up; pause controls; no false health claims | `tests/m5-backup-restore-o01.test.ts`<br>`tests/m5-admin-apis.test.ts`<br>`tests/m5-admin-ui-a11y.test.ts`<br>`tests/healthz.test.ts`<br>`tests/m4-worker-g08-neuros.test.ts`<br>`tests/e2e/m5-admin.spec.ts` (CI Playwright) | `O01: backup -> wipe -> restore preserves articles, revisions, bookmarks, mastery, daily cap counters, and audit sequence`<br>`M5b hardening: exports inside a single REPEATABLE READ transaction and round-trips JSONB string values`<br>`O01: GET /api/admin/health exposes reserve by bucket/domain, provider state, and explicit unknown quota/cost`<br>`POST /api/admin/pause toggles durable pause state, audits, and pauses worker execution`<br>`POST /api/admin/briefs queues custom & planned briefs, obeys 25/day cap, and audits`<br>`GET /api/admin/jobs & POST /api/admin/jobs/:id/retry list, filter, requeue, bump fencing_token, and block active leases`<br>`M5a hardening: plan_next cap-race audits admin.brief.rejected and throws 429 RATE_LIMITED instead of returning 201 with created_count 0`<br>`M5a hardening: setPipelinePauseState rolls back pipeline_controls when audit_events write fails`<br>`M5a hardening: worker drainJobs re-checks pause state mid-cycle and stops claiming additional jobs`<br>`surfaces error banner when /api/admin/jobs returns non-OK on initial load and Refresh`<br>`catches network errors in all authenticated admin mutation handlers without unhandled rejections`<br>*(CI E2E)* `O01: owner controls toggle pause state and surface 429 brief cap-race rejection with audit refresh` | **PASS** (Vitest)<br>*CI E2E configured* |

---

## 2. Bounded Batch Benchmark & Tuning Recommendations

### 2.1 Observed M6a Bounded Batch Benchmark (`tests/m6-benchmark.test.ts`)

Executed locally in `npm test` (`6903ms` total test runtime) under strict `$0` paid inference (`paid_inference_budget_usd: 0`, `paid_fallback: false`, outbound `globalThis.fetch` spied and asserted zero calls):

| Metric | Observed Result (`tests/m6-benchmark.test.ts`) | Contract / Hard-Limit Target |
| --- | --- | --- |
| **Day-1 Brief Claims (30 candidates)** | `25` granted, `5` rejected (`daily_brief_cap_reached`) | `<= 25` new briefs/day (`HARD_LIMITS.MAX_DAILY_NEW_BRIEFS`) |
| **Day-1 `generation_days.briefs_started`** | `25` (failed gate + reviewer rejects counted toward cap) | Failed attempts must count (`G01`) |
| **Deterministic Gate Pass / Reject Rate** | `22 / 25` passed (**88.0%**), `3 / 25` rejected (**12.0%**) via injected unverified/fabricated sources | Deterministic rejection before review (`G04`) |
| **Independent Reviewer Enforcement** | `m6_benchmark_mock_reviewer !== m6_benchmark_mock_author` on 100% of published revisions | Independent author/reviewer (`G04`/`G05`) |
| **Reviewer Score Distribution (Deterministic Profile)** | Base score `91` + 10-step `SCORE_DELTAS` cycle `[0, 3, -2, 5, 1, -4, 4, 2, -9, -13]` → scores across `[78..96]` (`approve >= 85`, `revise 80..84`, `reject < 80`); `min < 85`, `median >= 85`, `max >= 90`; 100% of published revisions verified `quality_score >= 85` | Publish threshold `>= 85`, zero hard failures |
| **Day-2 First-Publication Cap (26 reservations)** | `25` granted, `1` blocked (`daily_publication_cap_reached`) | `<= 25` first publications/day (`HARD_LIMITS.MAX_DAILY_FIRST_PUBLICATIONS`) |
| **Reserve Accumulation (Bucket & Domain)** | Non-zero published reserve across all 3 buckets (`cs_fundamentals`, `cs_applied`, `discovery`) and `>= 5` distinct domains; Day-2 planner observes exact `unseenReserveCount` and refreshed `remainingDailyCap = 25` | Balanced reserve accumulation (`G07`) |
| **Feed Latency (Accumulated Corpus, 10 paginated fetches)** | `p95 < 500ms` | `< 500ms` p95 local target |
| **Outbound Network / Paid Spend** | `0` outbound `fetch` calls, `$0` paid inference | `$0` paid inference, mock-only test transport |

### 2.2 Observed M5 Feed Latency & Query Complexity Benchmark (`tests/m5-feed-latency.test.ts`)

Executed locally in `npm test` (`6339ms` total test runtime) against `120+` synthetic published articles in embedded PGlite:

| Metric | Observed Result (`tests/m5-feed-latency.test.ts`) | Target |
| --- | --- | --- |
| **Corpus Size** | `>= 120` published articles across categories & domains | Synthetic multi-category corpus |
| **Initial Daily Slot Allocation (Page 1, 10 items)** | `< 500ms` elapsed, `< 30` SQL queries (`O(1)` vs corpus size) | `< 500ms`, zero N+1 |
| **Paginated Steady-State (20 requests, Pages 1–2)** | `p95 < 500ms`, `<= 15` SQL queries steady-state (`<= 30` on new-page slot commit) | `< 500ms` p95, `O(1)` SQL queries |

> **Scale Note:** `docs/IMPLEMENTATION.md` proposes a 10k-article local `< 500ms` p95 target. The current automated test verifies `O(1)` query count (`<= 15` steady-state queries) and `< 500ms` p95 at `120+` articles on PGlite; operators should re-benchmark against a 10k-row dataset on their target PostgreSQL host before production scale-up.

### 2.3 Reserve Ramp Expectation & Tunable Defaults (`docs/IMPLEMENTATION.md`)

- **No expectation of 300 articles on Day 1:** Under the hard `25/day` brief and first-publication caps, reaching the `unseen_reserve_target: 300` requires a minimum of **12 full-throughput days** (and realistically **14–18 days** once deterministic gate rejections and reviewer rejections/revisions are accounted for). Operators should benchmark small real batches (e.g., `3–5` jobs/day via `--max-jobs=3`) and tune quality/reserve behavior before ramping toward `25/day`.
- **Proposed Defaults Subject to Operator Tuning** (per `docs/IMPLEMENTATION.md` & `seed/defaults.json`):
  1. **Scoring / domain weights:** `cs_share: 0.75`, `fundamentals_within_cs: 0.6`, `reinforcement_share: 0.1`, and 12 CS domain weights (`cpu: 7, memory: 13, os: 15, concurrency: 15, linux: 5, networking: 5, storage: 5, distributed: 13, system_design: 15, performance: 3, reliability: 2, language_systems: 2`).
  2. **Mastery & review intervals:** `>= 7d` delayed review threshold for `retained` promotion and next-day review scheduling on wrong answers.
  3. **Schedule & catch-up:** `daily_content_pipeline` at `30 0 * * *` (`America/Los_Angeles`, `on_missed: catch_up_one`, default `--max-jobs=3`).
  4. **Target host & database:** Self-hosted PostgreSQL 16 vs managed cloud host (deferred to M7a/operator choice).
  5. **Visual style:** Exact CSS palette/typography across the 11 data-only visual templates.
  6. **Review quality threshold:** `quality_score >= 85` for approval (`80..84` revise, `< 80` reject).
  7. **Throughput benchmark:** `< 500ms` p95 feed latency target on target PostgreSQL host with 10k articles.

---

## 3. Standalone & Platform Verification Results

All commands below were executed on branch `feat/m6b-verification-report` in `/paperclip/neuros/xcura` with **zero errors**:

| Check | Command | Exit Code | Exact Observed Summary |
| --- | --- | --- | --- |
| **TypeScript Typecheck** | `npm run typecheck` | `0` | `tsc --noEmit` — 0 errors |
| **ESLint** | `npm run lint` | `0` | `eslint .` — 0 errors, 0 warnings |
| **Unit & Integration Suite** | `npm test` (`vitest run`) | `0` | **26/26** test files passed, **128/128** tests passed (`161.62s` verbose run) |
| **Production Build** | `npm run build` | `0` | Next.js `16.5.3` (Turbopack) compiled in `489ms`, TypeScript in `5.4s`, `18/18` static pages, **23 App Router routes**, **0 Turbopack tracing warnings** |
| **NeurOs Manifest Validation** | `/opt/neuros/venv/bin/neuros validate --json /paperclip/neuros/xcura` | `0` | `{"ok": true, "errors": [], "warnings": [], "contract_version": "0.1"}` |
| **Worker Standalone Dry-Run (Mock)** | `npm run worker:run -- --mock --dry-run` | `0` | `{"status":"ok","mode":"dry_run_mock","paused":false,"dbReady":true,"dbEngine":"pglite","curriculumCount":178,"plannedBriefs":3,"jobsProcessed":0,"jobsPublished":0,"jobsDeferredOrQuarantined":0,"recoveredExpiredLeases":0,"providersReady":0,"paidInferenceBudgetUsd":0,"paidFallback":false,"errors":[]}` |

---

## 4. Operator Sign-Off Checklist & Unresolved External Prerequisites

### 4.1 Hard Constraints — Verified Locally / In Code

- [x] **`$0` paid inference enforced:** `paid_inference_budget_usd` is hard-validated to strictly `0` in `src/lib/config/schema.ts` and `tests/config.test.ts`.
- [x] **`paid_fallback: false` enforced:** Rejects `paid_fallback=true` via schema and environment; fail-closed provider routing never falls back to paid APIs (`tests/m4-providers-g03-s03.test.ts`).
- [x] **Standalone web app without AI provider:** `/`, `/admin`, `/healthz`, `/api/feed`, `/api/events`, and PWA offline caching operate with zero AI providers configured (`tests/m1-u01-a11y-and-f09.test.ts`, `tests/m4-worker-g08-neuros.test.ts`).
- [x] **Mock providers only in automated tests:** Real outbound provider transport is blocked under `NODE_ENV=test` / Vitest (`tests/m4-providers-g03-s03.test.ts`, `tests/m6-benchmark.test.ts`).
- [x] **No secrets or credentials committed / leaked:** Redaction enforced across logs, `/healthz`, `/api/admin/health`, `provider_state`, and error payloads (`S03`); `XCURA_CURSOR_SECRET` fails fast in production if missing or `< 32` chars.
- [x] **Honest operational telemetry:** Unavailable provider quota/cost telemetry is explicitly surfaced as `"unknown"` (`billing_telemetry_available: false`) rather than fabricated (`O01`).

### 4.2 Operator-Gated Prerequisites (Required Before Production Sign-Off)

The following items are **external to this repository** and have **NOT** been verified in production. Production readiness must **not** be claimed until the operator completes and signs off each item:

- [ ] **Target Host & PostgreSQL Provisioning:** Operator selects deployment host and provisions PostgreSQL 16 (`DATABASE_URL`), sets `NODE_ENV=production`, and configures a strong `XCURA_CURSOR_SECRET` (`>= 32` chars).
- [ ] **PostgreSQL Migration & Non-Superuser RLS Verification:** Run `DATABASE_URL=... npm run db:migrate` on the target PostgreSQL instance and verify application role RLS isolation (`0002_m2_auth_and_state.sql`, `0003_m2_rls_hardening.sql`).
- [ ] **Backup & Restore Drill on Target PostgreSQL:** Execute `npm run db:backup` and `npm run db:restore` (using a `BYPASSRLS`/owner role per `docs/RUNBOOK.md`) or `pg_dump`/`pg_restore` against a scratch DB and verify integrity.
- [ ] **CI PostgreSQL & Playwright Browser E2E Verification:** Confirm `.github/workflows/ci.yml` jobs `postgres-integration` and `e2e-playwright` (`tests/e2e/m1-ui.spec.ts`, `tests/e2e/m5-admin.spec.ts` across 360/390/430/1280px light/dark with `@axe-core/playwright`) pass in GitHub Actions or target staging environment.
- [ ] **Real AI Provider Eligibility & Billing Verification (Zero-Spend):**
  - Verify `codex_cli` and `claude_code` local CLI subscription auth and capability probes on the worker host.
  - If enabling `gemini_free_api`, explicitly verify billing is disabled on the Google AI project (`billingStatus: "free_only_verified"`, `billingEnabled: false`, `freeTierOnly: true`) before enabling.
  - Run a small real-provider bounded batch (`npm run worker:run -- --max-jobs=3`) and inspect gate rejection rate, independent reviewer scores, and source grounding quality before ramping toward `25/day`.
- [ ] **10k-Article Feed Latency Re-Benchmark:** Benchmark `GET /api/feed` on the target PostgreSQL host with a 10k-article corpus to confirm `< 500ms` p95 under production host I/O.
- [ ] **Operator Sign-Off:**
  - Deployment Target Approved By: `______________________` Date: `____________`
  - Real Provider Eligibility Signed Off By: `______________________` Date: `____________`
