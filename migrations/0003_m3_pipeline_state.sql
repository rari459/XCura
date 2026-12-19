-- 0003_m3_pipeline_state.sql
-- M3 additive migration: pipeline job state tracking, revision budget,
-- source evidence hashes, duplicate fingerprints, and stale frontier expiry.
-- Preserves all 0001_init.sql and 0002_m2_auth_and_state.sql invariants.

ALTER TABLE generation_days
  ADD COLUMN IF NOT EXISTS revision_jobs_started integer NOT NULL DEFAULT 0
    CHECK (revision_jobs_started BETWEEN 0 AND 5);

ALTER TABLE jobs
  ADD COLUMN IF NOT EXISTS review_attempts integer NOT NULL DEFAULT 0
    CHECK (review_attempts >= 0),
  ADD COLUMN IF NOT EXISTS job_kind text NOT NULL DEFAULT 'new_article'
    CHECK (job_kind IN ('new_article', 'revision')),
  ADD COLUMN IF NOT EXISTS target_article_id uuid REFERENCES articles(id),
  ADD COLUMN IF NOT EXISTS generation_day date,
  ADD COLUMN IF NOT EXISTS last_error text,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

ALTER TABLE articles
  ADD COLUMN IF NOT EXISTS stale_after timestamptz;

ALTER TABLE revisions
  ADD COLUMN IF NOT EXISTS title_fingerprint text,
  ADD COLUMN IF NOT EXISTS objective_fingerprint text;

ALTER TABLE sources
  ADD COLUMN IF NOT EXISTS evidence_hash text,
  ADD COLUMN IF NOT EXISTS publisher text;

CREATE INDEX IF NOT EXISTS jobs_status_lease_idx
  ON jobs(status, lease_until);

CREATE INDEX IF NOT EXISTS jobs_generation_day_idx
  ON jobs(generation_day);

CREATE INDEX IF NOT EXISTS revisions_fingerprint_idx
  ON revisions(fingerprint);

CREATE INDEX IF NOT EXISTS revisions_title_fingerprint_idx
  ON revisions(title_fingerprint);

CREATE INDEX IF NOT EXISTS revisions_objective_fingerprint_idx
  ON revisions(objective_fingerprint);

CREATE INDEX IF NOT EXISTS sources_evidence_hash_idx
  ON sources(evidence_hash);

CREATE INDEX IF NOT EXISTS articles_stale_after_idx
  ON articles(category, status, stale_after);
