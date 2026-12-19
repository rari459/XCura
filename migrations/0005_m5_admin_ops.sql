-- 0005_m5_admin_ops.sql
-- M5 additive migration: durable operator pipeline pause controls and audit query index.
-- Preserves all 0001_init.sql through 0004_m4_providers_scheduler.sql invariants.

CREATE TABLE IF NOT EXISTS pipeline_controls (
  key text PRIMARY KEY,
  paused boolean NOT NULL DEFAULT false,
  reason text,
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO pipeline_controls (key, paused, reason, updated_by)
VALUES ('generation', false, NULL, 'system')
ON CONFLICT (key) DO NOTHING;

CREATE INDEX IF NOT EXISTS audit_events_created_at_idx
  ON audit_events(created_at DESC);
