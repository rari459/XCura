-- 0002_m2_auth_and_state.sql
-- M2 additive migration: invite-only authentication, sessions, EWMA interest,
-- assessment attempt deduplication, bookmark revision tracking, withdrawal metadata,
-- row-level security policies, and performance indexes.
-- Preserves all 0001_init.sql invariants without weakening any constraint.

ALTER TABLE articles
  ADD COLUMN IF NOT EXISTS withdrawal_reason text,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

ALTER TABLE bookmarks
  ADD COLUMN IF NOT EXISTS saved_revision_number integer NOT NULL DEFAULT 1 CHECK(saved_revision_number >= 1);

CREATE TABLE IF NOT EXISTS user_credentials(
  user_id uuid PRIMARY KEY REFERENCES app_users(id) ON DELETE CASCADE,
  email text UNIQUE NOT NULL,
  password_hash text NOT NULL,
  invite_code_used text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS user_sessions(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  token_hash text UNIQUE NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS invite_codes(
  code_hash text PRIMARY KEY,
  role text NOT NULL DEFAULT 'reader' CHECK(role IN ('reader','owner')),
  max_uses integer NOT NULL DEFAULT 1 CHECK(max_uses >= 1),
  uses integer NOT NULL DEFAULT 0 CHECK(uses >= 0 AND uses <= max_uses),
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS user_interest(
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  domain text NOT NULL,
  score double precision NOT NULL DEFAULT 0.5 CHECK(score >= 0.0 AND score <= 1.0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(user_id, domain)
);

CREATE TABLE IF NOT EXISTS assessment_attempts(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  article_id uuid NOT NULL REFERENCES articles(id),
  revision_id uuid NOT NULL REFERENCES revisions(id),
  question_version integer NOT NULL DEFAULT 1 CHECK(question_version >= 1),
  answered_day date NOT NULL,
  selected_option integer NOT NULL CHECK(selected_option >= 0),
  correct boolean NOT NULL,
  revealed_before_answer boolean NOT NULL DEFAULT false,
  credited boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(user_id, article_id, revision_id, question_version, answered_day)
);

CREATE INDEX IF NOT EXISTS feed_slots_user_day ON feed_slots(user_id, day, position);
CREATE INDEX IF NOT EXISTS interactions_user_article ON interactions(user_id, article_id, created_at DESC);
CREATE INDEX IF NOT EXISTS user_sessions_user_expires ON user_sessions(user_id, expires_at);
CREATE INDEX IF NOT EXISTS assessment_attempts_user_day ON assessment_attempts(user_id, answered_day);
CREATE INDEX IF NOT EXISTS revisions_fts_idx ON revisions USING gin(
  to_tsvector('english', coalesce(payload->>'title', '') || ' ' || coalesce(payload->>'takeaway', ''))
);

-- Row-Level Security (enforced for non-superuser database roles; server-side queries also scope by user_id)
ALTER TABLE preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE feed_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE feed_slots ENABLE ROW LEVEL SECURITY;
ALTER TABLE bookmarks ENABLE ROW LEVEL SECURITY;
ALTER TABLE interactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE reading_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE mastery ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_interest ENABLE ROW LEVEL SECURITY;
ALTER TABLE assessment_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_sessions ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'preferences' AND policyname = 'preferences_owner_isolation') THEN
    CREATE POLICY preferences_owner_isolation ON preferences
      USING (user_id::text = current_setting('app.current_user_id', true))
      WITH CHECK (user_id::text = current_setting('app.current_user_id', true));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'feed_days' AND policyname = 'feed_days_owner_isolation') THEN
    CREATE POLICY feed_days_owner_isolation ON feed_days
      USING (user_id::text = current_setting('app.current_user_id', true))
      WITH CHECK (user_id::text = current_setting('app.current_user_id', true));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'feed_slots' AND policyname = 'feed_slots_owner_isolation') THEN
    CREATE POLICY feed_slots_owner_isolation ON feed_slots
      USING (user_id::text = current_setting('app.current_user_id', true))
      WITH CHECK (user_id::text = current_setting('app.current_user_id', true));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'bookmarks' AND policyname = 'bookmarks_owner_isolation') THEN
    CREATE POLICY bookmarks_owner_isolation ON bookmarks
      USING (user_id::text = current_setting('app.current_user_id', true))
      WITH CHECK (user_id::text = current_setting('app.current_user_id', true));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'interactions' AND policyname = 'interactions_owner_isolation') THEN
    CREATE POLICY interactions_owner_isolation ON interactions
      USING (user_id::text = current_setting('app.current_user_id', true))
      WITH CHECK (user_id::text = current_setting('app.current_user_id', true));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'reading_state' AND policyname = 'reading_state_owner_isolation') THEN
    CREATE POLICY reading_state_owner_isolation ON reading_state
      USING (user_id::text = current_setting('app.current_user_id', true))
      WITH CHECK (user_id::text = current_setting('app.current_user_id', true));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'mastery' AND policyname = 'mastery_owner_isolation') THEN
    CREATE POLICY mastery_owner_isolation ON mastery
      USING (user_id::text = current_setting('app.current_user_id', true))
      WITH CHECK (user_id::text = current_setting('app.current_user_id', true));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'user_interest' AND policyname = 'user_interest_owner_isolation') THEN
    CREATE POLICY user_interest_owner_isolation ON user_interest
      USING (user_id::text = current_setting('app.current_user_id', true))
      WITH CHECK (user_id::text = current_setting('app.current_user_id', true));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'assessment_attempts' AND policyname = 'assessment_attempts_owner_isolation') THEN
    CREATE POLICY assessment_attempts_owner_isolation ON assessment_attempts
      USING (user_id::text = current_setting('app.current_user_id', true))
      WITH CHECK (user_id::text = current_setting('app.current_user_id', true));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'user_sessions' AND policyname = 'user_sessions_owner_isolation') THEN
    CREATE POLICY user_sessions_owner_isolation ON user_sessions
      USING (user_id::text = current_setting('app.current_user_id', true))
      WITH CHECK (user_id::text = current_setting('app.current_user_id', true));
  END IF;
END
$$;
