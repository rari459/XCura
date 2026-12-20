# xcura v1.1 — Canonical Project State

Updated: 2026-12-20 | Branch: `main` | Head: `8152c7c` (pre-state commit)

## 1. Completed Milestones
- **M0 (`NEU-75` / review `NEU-82`):** `feat/m0-scaffold` (`d4d4710`) — Next.js 16/TS monolith, SQL migrations (`pg` + `@electric-sql/pglite`), config/hard-constraint validation, fixtures, mock providers, `/healthz`, `neuros.yaml` (contract `0.1`). Tests: 16/16.
- **M0 Hardening (`NEU-83` / review `NEU-84`):** `fix/m0-hardening` (`3a4efbe`) — Scoped `/healthz` DB import & config loader, added `/healthz` 503 degraded test.
- **M1 (`NEU-76` / review `NEU-85`):** `feat/m1-ui-pwa` (`2c9f3b6`) — Responsive PWA shell (`Feed`, `Explore`, `Saved`, `You`), carousel, 11 data-only visual templates, offline SW & event queue (`U01`, `F09`, `S02` XSS). Tests: 38/38.
- **M1 Hardening (`NEU-86` / review `NEU-87`):** `fix/m1-hardening` (`d447e6a`) — `YouTab` external theme sync, SW cold-offline fallbacks (`503` JSON / `Response.error()`), 5xx event queueing, SW `/api/feed` priming.
- **M2 (`NEU-77` / review `NEU-88`):** `feat/m2-db-ranker-api` (`1ced7b0`, merged `d0f9bf2`) — PostgreSQL persistence, invite-only auth & RLS, deterministic ranker/daily slots (`F01–F11`), mastery/assessments (`M01`), core APIs (`S01`/`S03`). Tests: 60/60.
- **M2 Hardening (`NEU-89` / review `NEU-90`):** `fix/m2-hardening` (`f78045d`, merged `7290eed`) — Non-superuser RLS (`0003_m2_rls_hardening.sql`), assessment anti-timezone-hopping, production `XCURA_CURSOR_SECRET` fail-fast (`>=32` chars), bounded rate-limit pruning + `retry-after`.
- **M3 (`NEU-78` / review `NEU-91`):** `feat/m3-pipeline-gate` (`23a860f`, merged `7290eed`) — Curriculum importer/expansion (`178` concepts DAG), curated 15-root allowlist & SSRF-guarded retrieval (`S02`), planner (`G07`), 11-template visual schemas & deterministic gate (`G04`), mock pipeline, independent reviewer & 25/day transactional caps (`G01`/`G02`/`G05`/`G06`). Tests: 82/82.
- **M3 Hardening (`NEU-92` / review `NEU-93`):** `fix/m3-hardening` (`108ebec`, merged `d1d808d`) — Active-lease hijack protection & `fencingToken` verification (`runner.ts`), SSRF trailing-dot/redirect-body/IP-pinned TOCTOU (`ssrf.ts`), clearing `withdrawal_reason` on republish (`revisions.ts`), transactional `expandCurriculum` (`importer.ts`).
- **M4 + Hardening + Fencing (`NEU-79`/`NEU-94`, `NEU-95`/`NEU-96`, `NEU-97`/`NEU-98`):** `feat/m4-providers-worker` (`d633bbe`) + `fix/m4-hardening` (`f146336`) + `fix/m3-m4-worker-fencing` (`d1d808d`) — Fail-closed provider probes/adapters & zero paid fallback (`G03`, `S03`), atomic provider caps/cooldowns, owner-only `/api/admin/import` manual artifact import, DB-backed worker lease/fencing/catch-up (`G08`), runnable `npm run worker:run` / `neuros.yaml`. Tests: 106/106.
- **M5a + Hardening (`NEU-99`/`NEU-102`, `NEU-103`/`NEU-104`):** `feat/m5a-admin-apis` (`6654e59`) + `fix/m5a-hardening` (`1dae24e`) — Migration `0005_m5_admin_ops.sql` (`pipeline_controls`), owner-only audited `/api/admin/*` APIs (`S01`, explicit `unknown` quota/cost), atomic pause+audit transaction, `429` + `admin.brief.rejected` on `plan_next` cap-race, mid-cycle worker pause re-check. Tests: 115/115.
- **M5b + Hardening (`NEU-100`/`NEU-105`, `NEU-106`/`NEU-107`):** `feat/m5b-backup-runbook-ci` (`1d78c9f`) + `fix/m5b-hardening` (`8152c7c`) — Transactional (`REPEATABLE READ`) DB backup/restore library & CLIs (`db:backup`, `db:restore`, 25 tables + JSONB round-trip, `O01`), `<500ms` p95 feed latency benchmark, `docs/RUNBOOK.md`, `.github/workflows/ci.yml` (`--no-file-parallelism` + `tests/helpers/db-reset.ts`). Verified on `main`: `typecheck`, `lint`, `build` (0 Turbopack warnings), `neuros validate --json`, `worker:run -- --mock --dry-run`, **24/24 test files (118/118 tests)**.

## 2. Key Modules & Interfaces
- **DB & Migrations:** `migrations/0001_init.sql`, `0002_m2_auth_and_state.sql`, `0003_m2_rls_hardening.sql`, `0003_m3_pipeline_state.sql`, `0004_m4_providers_scheduler.sql`, `0005_m5_admin_ops.sql`; `src/lib/db/{client,migrations,bootstrap,backup,backup-cli,restore-cli}.ts` (`npm run db:backup` / `db:restore`); `tests/helpers/db-reset.ts`. Next additive migration prefix: `0006_*`.
- **Ops & CI:** `docs/RUNBOOK.md` (env vars, backup/restore `BYPASSRLS`/owner-role note, incident playbooks), `.github/workflows/ci.yml` (typecheck, lint, vitest, Postgres integration with `--no-file-parallelism`, build, `neuros validate`).
- **Config, Schemas, Fixtures:** `src/lib/config/loader.ts`, `src/lib/schemas/article.ts`, `src/lib/fixtures/{loader,m1-articles}.ts`, `schemas/article.schema.json`, `seed/{defaults,curriculum,example-article.unreviewed}.json`, `neuros.yaml`.
- **Providers & Worker:** `src/lib/providers/{adapters,policy,router,state,index}.ts`, `src/worker/{index,lease,scheduler}.ts` (`npm run worker:run`, supports `--mock` / `--dry-run`, forwards `claim.fencingToken` to `runPipelineJob`, re-checks `getPipelinePauseState` before each job claim).
- **Auth, Admin & Security:** `src/lib/auth/{index,password,session}.ts`, `src/lib/admin/{index,service}.ts` (`writeAdminAuditEvent` accepts `DbTxClient`), `src/lib/security/redact.ts`, `src/lib/api/{errors,rate-limit}.ts` (`pruneExpiredRateLimits`, `retry-after` on `429`).
- **Feed & Mastery:** `src/lib/feed/{calendar,cursor,ranker,service,index}.ts` (`MIN_PRODUCTION_CURSOR_SECRET_LENGTH`), `src/lib/mastery/{assessment,events,progress,index}.ts`.
- **Curriculum, Sources & Pipeline:** `src/lib/curriculum/{importer,index}.ts`, `src/lib/sources/{catalog,ssrf,retriever,index}.ts`, `src/lib/pipeline/{types,caps,planner,visual-schemas,gate,reviewer,runner,revisions,manual-import,index}.ts`.
- **UI & PWA:** `src/components/{shell/XcuraShell,feed/ArticleCard,visuals/*,explore/ExploreTab,saved/SavedTab,you/YouTab}.tsx`, `src/lib/ui/{types,offline-queue,preferences,sanitize}.ts`, `public/{manifest.webmanifest,sw.js}`.
- **Routes:** `/`, `/healthz`, `/api/auth/{register,login,logout,me}`, `/api/feed`, `/api/articles/[id]`, `/api/explore`, `/api/saved`, `/api/saved/[id]`, `/api/preferences`, `/api/events`, `/api/assessments/[id]/answer`, `/api/progress`, `/api/admin/{health,import,jobs,jobs/[id]/retry,briefs,pause,articles/[id]/withdraw}`.

## 3. Architectural Decisions & Conventions
- **Stack:** Modular monolith — Next.js 16.5 (App Router, Turbopack), TypeScript strict, PostgreSQL (`pg` runtime; `@electric-sql/pglite` in Vitest), `neuros.yaml` contract `0.1`.
- **Hard Constraints:** `$0` paid inference (`paid_fallback: false`, fail-closed Gemini billing check), standalone web app without AI provider, mock providers only in tests (block outbound transport), no secret/credential leakage (`S03`), explicit `unknown` quota/cost when not verified.
- **Auth & DB:** Invite-only accounts (`reader`/`owner`), session-derived identity only, PostgreSQL RLS via `app.current_user_id` (non-superuser safe), additive-only migrations (preserve all `0001_init.sql` invariants; use `0006_*` next), transactional admin state+audit writes.
- **Pipeline, Caps & Worker:** `<=25` daily brief starts (counting failed attempts) and `<=25` first publications enforced transactionally with `FOR UPDATE` locks on `generation_days`; unavailable reviewer quarantines (`G05`); DB-backed worker leases use monotonic `fencing_token` forwarded to `runPipelineJob`; operator pause halts worker drain mid-cycle.
- **API & Turbopack Hygiene:** `ApiError` + `handleApiError` (`{ code, message, request_id }`); preferences use optimistic concurrency (`version`); keep App Router routes free of `src/lib/db/migrations.ts` barrel imports (0 Turbopack tracing warnings).

## 4. Known Issues / Hardening Follow-ups
- None open (all M0–M5b hardening items merged and verified on `main`). WIP snapshot for remaining M5c slice preserved on `wip/m5-snapshot` (`6cc3e8b`).

## 5. Active / Next Milestones
- **Active — M5c (`NEU-101`, `todo`, `feat/m5c-admin-ui-e2e`):** Owner Admin dashboard UI (`/admin`, `AdminDashboard.tsx`, `XcuraShell.tsx`, `globals.css`) & Playwright + axe-core E2E/a11y suite (`U01`, `tests/e2e/m5-admin.spec.ts`).
- **Parked (`backlog`):** M6 (`NEU-81` — bounded batch benchmark, full acceptance test matrix, operator sign-off report).
