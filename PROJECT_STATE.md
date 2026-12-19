# xcura v1.1 — Canonical Project State

Updated: 2026-12-19 | Branch: `main` | Head: `7290eed` (pre-state commit)

## 1. Completed Milestones
- **M0 (`NEU-75` / review `NEU-82`):** `feat/m0-scaffold` (`d4d4710`) — Next.js 16/TS monolith, SQL migrations (`pg` + `@electric-sql/pglite`), config/hard-constraint validation, fixtures, mock providers, `/healthz`, `neuros.yaml` (contract `0.1`). Tests: 16/16.
- **M0 Hardening (`NEU-83` / review `NEU-84`):** `fix/m0-hardening` (`3a4efbe`) — Scoped `/healthz` DB import & config loader, added `/healthz` 503 degraded test.
- **M1 (`NEU-76` / review `NEU-85`):** `feat/m1-ui-pwa` (`2c9f3b6`) — Responsive PWA shell (`Feed`, `Explore`, `Saved`, `You`), carousel, 11 data-only visual templates, offline SW & event queue (`U01`, `F09`, `S02` XSS). Tests: 38/38.
- **M1 Hardening (`NEU-86` / review `NEU-87`):** `fix/m1-hardening` (`d447e6a`) — `YouTab` external theme sync, SW cold-offline fallbacks (`503` JSON / `Response.error()`), 5xx event queueing, SW `/api/feed` priming.
- **M2 (`NEU-77` / review `NEU-88`):** `feat/m2-db-ranker-api` (`1ced7b0`, merged `d0f9bf2`) — PostgreSQL persistence, invite-only auth & RLS, deterministic ranker/daily slots (`F01–F11`), mastery/assessments (`M01`), core APIs (`S01`/`S03`). Tests: 60/60.
- **M2 Hardening (`NEU-89` / review `NEU-90`):** `fix/m2-hardening` (`f78045d`, merged `7290eed`) — Non-superuser RLS compatibility (`0003_m2_rls_hardening.sql`), assessment anti-timezone-hopping via `resolveActiveFeedDay`, production `XCURA_CURSOR_SECRET` fail-fast (`>=32` chars), bounded rate-limit pruning + `retry-after` on `429`.
- **M3 (`NEU-78` / review `NEU-91`):** `feat/m3-pipeline-gate` (`23a860f`, merged `7290eed`) — Curriculum importer & expansion (`178` concepts DAG), curated 15-root allowlist & SSRF-guarded source retrieval (`S02`), inventory planner (`G07`), 11-template visual schemas & deterministic gate (`G04`), mock end-to-end pipeline, independent reviewer & 25/day transactional caps (`G01`/`G02`/`G05`/`G06`). Verified on `main`: `typecheck`, `lint`, `build` (0 Turbopack warnings), `neuros validate --json`, **17/17 test files (82/82 tests)**.

## 2. Key Modules & Interfaces
- **DB & Migrations:** `migrations/0001_init.sql`, `0002_m2_auth_and_state.sql`, `0003_m2_rls_hardening.sql`, `0003_m3_pipeline_state.sql`, `src/lib/db/{client,migrations,bootstrap}.ts` (`ensureDbReady`, `seedCurriculum`, `seedFixtureArticles`). Next additive migration prefix: `0004_*`.
- **Config, Schemas, Fixtures, Providers:** `src/lib/config/loader.ts`, `src/lib/schemas/article.ts`, `src/lib/fixtures/{loader,m1-articles}.ts`, `src/lib/providers/*`, `schemas/article.schema.json`, `seed/{defaults,curriculum,example-article.unreviewed}.json`, `neuros.yaml`.
- **Auth & Security:** `src/lib/auth/{index,password,session}.ts`, `src/lib/security/redact.ts`, `src/lib/api/{errors,rate-limit}.ts` (`pruneExpiredRateLimits`, `retry-after` on `429`).
- **Feed & Mastery:** `src/lib/feed/{calendar,cursor,ranker,service,index}.ts` (`MIN_PRODUCTION_CURSOR_SECRET_LENGTH`), `src/lib/mastery/{assessment,events,progress,index}.ts`.
- **Curriculum, Sources & Pipeline:** `src/lib/curriculum/{importer,index}.ts`, `src/lib/sources/{catalog,ssrf,retriever,index}.ts`, `src/lib/pipeline/{types,caps,planner,visual-schemas,gate,reviewer,runner,revisions,index}.ts`.
- **UI & PWA:** `src/components/{shell/XcuraShell,feed/ArticleCard,visuals/*,explore/ExploreTab,saved/SavedTab,you/YouTab}.tsx`, `src/lib/ui/{types,offline-queue,preferences,sanitize}.ts`, `public/{manifest.webmanifest,sw.js}`.
- **Routes:** `/`, `/healthz`, `/api/auth/{register,login,logout,me}`, `/api/feed`, `/api/articles/[id]`, `/api/explore`, `/api/saved`, `/api/saved/[id]`, `/api/preferences`, `/api/events`, `/api/assessments/[id]/answer`, `/api/progress`, `/api/admin/health`.

## 3. Architectural Decisions & Conventions
- **Stack:** Modular monolith — Next.js 16.5 (App Router, Turbopack), TypeScript strict, PostgreSQL (`pg` runtime; `@electric-sql/pglite` in Vitest), `neuros.yaml` contract `0.1`.
- **Hard Constraints:** `$0` paid inference (`paid_fallback: false`), standalone web app without AI provider, mock providers only in tests (block outbound transport), no secret/credential leakage (`S03`).
- **Auth & DB:** Invite-only accounts (`reader`/`owner`), session-derived identity only, PostgreSQL RLS via `app.current_user_id` (non-superuser safe), additive-only migrations (preserve all `0001_init.sql` invariants; use `0004_*` next).
- **Pipeline & Caps:** `<=25` daily brief starts (counting failed attempts) and `<=25` first publications enforced transactionally with `FOR UPDATE` locks on `generation_days`; unavailable reviewer quarantines (`G05`), never auto-approves.
- **API & Turbopack Hygiene:** `ApiError` + `handleApiError` (`{ code, message, request_id }`); preferences use optimistic concurrency (`version`); keep App Router routes free of `src/lib/db/migrations.ts` barrel imports (0 Turbopack tracing warnings).

## 4. Known Issues / Hardening Follow-ups
- **NEU-92 (in progress, worktree `/paperclip/neuros/xcura-m3-hardening` on `fix/m3-hardening`):** In-process repair lease race (`runner.ts`), SSRF trailing-dot/redirect-body/IP-pinned TOCTOU (`ssrf.ts`), clearing `withdrawal_reason` on revision republish (`revisions.ts`), and transactional `expandCurriculum` (`importer.ts`). Do not remove or modify that worktree.

## 5. Active / Next Milestones
- **Active — M4 (`NEU-79`, `todo`, `feat/m4-providers-worker`):** Fail-closed provider probes & adapters (`G03`), manual import, quota/cooldown controls, worker lease/fencing/catch-up (`G08`), runnable `neuros.yaml` workflow wiring.
- **Parked (`backlog`):** M5 (`NEU-80`), M6 (`NEU-81`).
