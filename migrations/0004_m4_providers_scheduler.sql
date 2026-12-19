-- 0004_m4_providers_scheduler.sql
-- M4 additive migration: provider quota/probe tracking and idempotent scheduler catch-up windows.
-- Preserves all 0001_init.sql, 0002_m2_auth_and_state.sql, 0003_m2_rls_hardening.sql,
-- and 0003_m3_pipeline_state.sql invariants.

ALTER TABLE provider_state
  ADD COLUMN IF NOT EXISTS consecutive_failures integer NOT NULL DEFAULT 0
    CHECK (consecutive_failures >= 0),
  ADD COLUMN IF NOT EXISTS attempts_today integer NOT NULL DEFAULT 0
    CHECK (attempts_today >= 0),
  ADD COLUMN IF NOT EXISTS attempts_day date,
  ADD COLUMN IF NOT EXISTS last_error text,
  ADD COLUMN IF NOT EXISTS last_probe_at timestamptz;

CREATE TABLE IF NOT EXISTS scheduler_runs (
  job_name text NOT NULL
    CHECK (job_name IN ('planner', 'worker', 'health_sweep', 'stale_source_check')),
  window_key text NOT NULL,
  status text NOT NULL
    CHECK (status IN ('running', 'completed', 'skipped', 'failed')),
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (job_name, window_key)
);

CREATE INDEX IF NOT EXISTS scheduler_runs_job_started_idx
  ON scheduler_runs(job_name, started_at DESC);
