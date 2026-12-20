# Deploying xcura to Firebase App Hosting + Supabase Cloud Postgres

This guide covers deploying **xcura v1.1** (Next.js 16 App Router SSR + `/api/*` routes) to **Firebase App Hosting** from `rari459/XCura` with **Supabase** as the managed Cloud PostgreSQL database.

> **Security rule:** Never commit real `DATABASE_URL` credentials, `XCURA_CURSOR_SECRET` values, or Supabase keys to git. Store all production secrets in Google Cloud Secret Manager via Firebase App Hosting.

---

## 1. Prerequisites

- GitHub repository: `rari459/XCura` (`main` branch)
- A **Supabase** project (PostgreSQL 15+)
- A **Firebase** project on the Blaze plan (required by Firebase App Hosting / Cloud Secret Manager)
- Node.js `>=22 <25` and Firebase CLI (`npm i -g firebase-tools`, authenticated via `firebase login` or `GOOGLE_APPLICATION_CREDENTIALS`)

---

## 2. Supabase Cloud PostgreSQL Setup

### 2.1 Extensions & Row-Level Security (RLS)
xcura uses `pgcrypto` (enabled in `migrations/0001_init.sql`) and optional `pg_trgm`, plus non-superuser-safe PostgreSQL RLS policies (`0002_m2_auth_and_state.sql`, `0003_m2_rls_hardening.sql`) scoped via transaction-local `set_config('app.current_user_id', $1, true)`.

In the Supabase SQL Editor (or via `psql` as the `postgres` role), verify extensions are available:

```sql
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
```

### 2.2 Connection Strings (Direct vs. Pooled)
In **Supabase Dashboard → Project Settings → Database → Connection string**, collect two URLs:

1. **Direct / Session Pooler URL (for migrations & backups):**
   ```text
   postgresql://postgres:<PASSWORD>@db.<PROJECT_REF>.supabase.co:5432/postgres?sslmode=require
   ```
   *(If IPv4-only, use the Supavisor Session Pooler on port `5432`.)*
2. **Supavisor Transaction Pooler URL (for Firebase App Hosting runtime `DATABASE_URL`):**
   ```text
   postgresql://postgres.<PROJECT_REF>:<PASSWORD>@aws-0-<REGION>.pooler.supabase.com:6543/postgres?sslmode=require&pgbouncer=true
   ```

`src/lib/db/client.ts` (`buildPgPoolConfig`) automatically handles Supabase TLS (`sslmode=require`, `verify-ca`, `verify-full`, optional `DATABASE_CA_CERT`), strips `pgbouncer=true` for `node-postgres`, and sizes the pool conservatively (`max: 5`) for pooled serverless connections. Because xcura uses unnamed queries and transaction-local `SET LOCAL` (`set_config(..., true)`), RLS works cleanly through both Supavisor transaction mode (`:6543`) and direct connections (`:5432`).

### 2.3 Run Database Migrations
Run the additive SQL migrations against Supabase using the **direct** (or session pooler `:5432`) connection string:

```bash
DATABASE_URL="postgresql://postgres:<PASSWORD>@db.<PROJECT_REF>.supabase.co:5432/postgres?sslmode=require" \
  npm run db:migrate
```

Verify the output reports `engine: "postgres"` and all `migrations/*.sql` files applied cleanly.

*(For backup/restore operations via `npm run db:backup` / `npm run db:restore`, use a role with `BYPASSRLS` or table ownership as documented in `docs/RUNBOOK.md`.)*

---

## 3. Firebase App Hosting Deployment (Non-Interactive CLI)

The repository already includes:
- `apphosting.yaml` — runtime sizing (`minInstances: 0`, `maxInstances: 4`), `RUNTIME`-only secrets (`DATABASE_URL`, `XCURA_CURSOR_SECRET`), and hard-enforced `$0` inference constraints (`XCURA_PAID_INFERENCE_BUDGET_USD="0"`, `XCURA_PAID_FALLBACK="false"`).
- `firebase.json` — `apphosting` backend configuration (`backendId: "xcura-web"`, `rootDir: "/"`).
- `next.config.ts` — keeps `pg` and `@electric-sql/pglite` external for App Router SSR + `/api/*` routes.

Replace `<FIREBASE_PROJECT_ID>` with your Firebase project ID.

### 3.1 Create the App Hosting Backend
Create the backend in `us-central1` (or your preferred App Hosting region) and connect it to `rari459/XCura` (`main` branch):

```bash
firebase apphosting:backends:create \
  --project <FIREBASE_PROJECT_ID> \
  --backend xcura-web \
  --primary-region us-central1 \
  --non-interactive
```

*(If connecting GitHub for the first time, authorize the Firebase App Hosting GitHub App for `rari459/XCura` in the Firebase Console and set the live branch to `main`.)*

### 3.2 Provision Runtime Secrets in Cloud Secret Manager
Generate a `>= 32`-character cursor secret and store both secrets without writing them to disk or git:

```bash
# 1. Store Supabase pooled DATABASE_URL
printf '%s' "postgresql://postgres.<PROJECT_REF>:<PASSWORD>@aws-0-<REGION>.pooler.supabase.com:6543/postgres?sslmode=require&pgbouncer=true" | \
  firebase apphosting:secrets:set DATABASE_URL \
    --project <FIREBASE_PROJECT_ID> \
    --data-file - \
    --non-interactive

# 2. Generate and store XCURA_CURSOR_SECRET (>= 32 chars)
openssl rand -hex 32 | tr -d '\n' | \
  firebase apphosting:secrets:set XCURA_CURSOR_SECRET \
    --project <FIREBASE_PROJECT_ID> \
    --data-file - \
    --non-interactive

# 3. Grant the App Hosting backend access to both secrets
firebase apphosting:secrets:grantaccess DATABASE_URL \
  --backend xcura-web \
  --project <FIREBASE_PROJECT_ID> \
  --non-interactive

firebase apphosting:secrets:grantaccess XCURA_CURSOR_SECRET \
  --backend xcura-web \
  --project <FIREBASE_PROJECT_ID> \
  --non-interactive
```

### 3.3 Trigger a Rollout from `rari459/XCura`
Once `main` is pushed to `rari459/XCura`, trigger a rollout non-interactively:

```bash
firebase apphosting:rollouts:create xcura-web \
  --git-branch main \
  --project <FIREBASE_PROJECT_ID> \
  --non-interactive
```

---

## 4. Post-Deploy Verification

1. **Health & DB readiness:**
   ```bash
   curl -fsS "https://<YOUR_APPHOSTING_DOMAIN>/healthz"
   ```
   Confirm `200 OK` with `"status":"ok"` and `"engine":"postgres"`.
2. **Hard constraints:**
   - `XCURA_PAID_INFERENCE_BUDGET_USD=0` and `XCURA_PAID_FALLBACK=false` are enforced in `apphosting.yaml` and validated by `src/lib/config/schema.ts`.
   - The web app runs standalone with zero AI providers configured.
3. **Secrets hygiene:**
   - Both `DATABASE_URL` and `XCURA_CURSOR_SECRET` are scoped to `availability: [RUNTIME]` only and never exposed during `next build`.

---

## 5. NeurOs DBOS Scheduled Worker (Supabase Cloud Postgres)

The feed-generation worker (`npm run worker:run`) is wired as a NeurOs DBOS scheduled workflow in `neuros.yaml` (`daily_content_pipeline`, cron `30 0 * * *`, timezone `America/Los_Angeles`, `on_missed: catch_up_one`) with container assets in `deploy/dbos-worker/Dockerfile` and `deploy/dbos-worker/compose.yaml`.

### 5.1 Environment Variables
Supply `DATABASE_URL` at runtime (never commit credentials to git):
- **`DATABASE_URL`** *(required for live runs)*: Use the **Supabase direct or Supavisor session pooler (`:5432`)** connection string with `?sslmode=require` (or `verify-ca`/`verify-full` with optional `DATABASE_CA_CERT`):
  ```text
  postgresql://postgres:<PASSWORD>@db.<PROJECT_REF>.supabase.co:5432/postgres?sslmode=require
  ```
- **Hard `$0` paid inference & daily cap defaults** (baked into `deploy/dbos-worker/Dockerfile` and `deploy/dbos-worker/compose.yaml`, validated fail-closed by `src/lib/config/schema.ts`):
  - `XCURA_PAID_INFERENCE_BUDGET_USD=0`
  - `XCURA_PAID_FALLBACK=false`
  - `XCURA_DAILY_NEW_BRIEFS_MAX=25`
  - `XCURA_DAILY_FIRST_PUBLICATIONS_MAX=25`
  - `XCURA_TIMEZONE=America/Los_Angeles`

### 5.2 One-Shot Smoke Test (`--once --mock --dry-run`)
Verify the worker locally or in Docker without mutating articles/caps or making outbound provider calls:

```bash
# Local Node smoke test (uses local PGlite if DATABASE_URL is unset)
npm run worker:run -- --once --mock --dry-run

# Containerized smoke test via Compose
docker compose -f deploy/dbos-worker/compose.yaml --profile smoke run --rm xcura-dbos-worker-smoke
```

Confirm the JSON output reports `"status":"ok"`, `"mode":"dry_run_mock"`, `"paidInferenceBudgetUsd":0`, and `"paidFallback":false`.

### 5.3 Live Scheduled Runs
1. **Via NeurOs DBOS (recommended — single owner for cron + catch-up):**
   Validate and register `neuros.yaml` with the NeurOs CLI, or run a single container cycle against Supabase:
   ```bash
   neuros validate --json /paperclip/neuros/xcura
   DATABASE_URL="postgresql://postgres:<PASSWORD>@db.<PROJECT_REF>.supabase.co:5432/postgres?sslmode=require" \
     docker compose -f deploy/dbos-worker/compose.yaml run --rm xcura-dbos-worker
   ```
2. **Standalone Docker Compose scheduled daemon** (when running without an external NeurOs DBOS host):
   ```bash
   DATABASE_URL="postgresql://postgres:<PASSWORD>@db.<PROJECT_REF>.supabase.co:5432/postgres?sslmode=require" \
     docker compose -f deploy/dbos-worker/compose.yaml --profile scheduled up -d xcura-dbos-worker-loop
   ```
   Idempotent `scheduler_runs` windows and transactional `FOR UPDATE` daily caps (`<=25` briefs started and `<=25` first publications per `America/Los_Angeles` day) prevent duplicate runs or cap overruns.
