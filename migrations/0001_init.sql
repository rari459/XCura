-- 0001_init.sql
-- Initial schema derived directly from schemas/database.sql without weakening any invariants.
-- Authorization/RLS and transactional RPCs will be added in subsequent milestones (M2+).
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE app_users(
  id uuid PRIMARY KEY,
  role text NOT NULL DEFAULT 'reader' CHECK(role IN ('reader','owner')),
  timezone text NOT NULL DEFAULT 'America/Los_Angeles'
);

CREATE TABLE preferences(
  user_id uuid PRIMARY KEY REFERENCES app_users,
  version integer NOT NULL DEFAULT 1,
  config jsonb NOT NULL,
  updated_at timestamptz DEFAULT now()
);

CREATE TABLE concepts(
  id text PRIMARY KEY,
  domain text NOT NULL,
  title text NOT NULL,
  classification text NOT NULL CHECK(classification IN ('fundamental','applied')),
  metadata jsonb NOT NULL
);

CREATE TABLE concept_edges(
  from_id text REFERENCES concepts,
  to_id text REFERENCES concepts,
  kind text NOT NULL CHECK(kind IN ('prerequisite','builds_on','contrasts','applied_in','related')),
  PRIMARY KEY(from_id,to_id,kind),
  CHECK(from_id<>to_id)
);

CREATE TABLE articles(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  status text NOT NULL CHECK(status IN ('draft','published','archived','withdrawn')),
  category text NOT NULL CHECK(category IN ('cs_fundamentals','cs_applied','discovery')),
  domain text NOT NULL,
  concept_id text REFERENCES concepts,
  current_revision uuid,
  first_published_at timestamptz,
  created_at timestamptz DEFAULT now()
);

CREATE TABLE revisions(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  article_id uuid NOT NULL REFERENCES articles,
  version integer NOT NULL,
  payload jsonb NOT NULL,
  fingerprint text NOT NULL,
  author_provider text NOT NULL,
  quality_score numeric CHECK(quality_score BETWEEN 0 AND 100),
  review jsonb,
  created_at timestamptz DEFAULT now(),
  UNIQUE(article_id,version),
  UNIQUE(article_id,id)
);

ALTER TABLE articles
  ADD FOREIGN KEY(id,current_revision) REFERENCES revisions(article_id,id);

CREATE TABLE sources(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  url text NOT NULL,
  title text NOT NULL,
  retrieved_at timestamptz NOT NULL,
  evidence jsonb NOT NULL,
  license_note text
);

CREATE TABLE revision_sources(
  revision_id uuid REFERENCES revisions,
  source_id uuid REFERENCES sources,
  PRIMARY KEY(revision_id,source_id)
);

CREATE TABLE feed_days(
  user_id uuid REFERENCES app_users,
  day date NOT NULL,
  timezone text NOT NULL,
  prefs_version integer NOT NULL,
  PRIMARY KEY(user_id,day)
);

CREATE TABLE feed_slots(
  user_id uuid,
  day date,
  position integer CHECK(position BETWEEN 1 AND 100),
  article_id uuid NOT NULL REFERENCES articles,
  revision_id uuid NOT NULL REFERENCES revisions,
  reason_codes jsonb NOT NULL,
  reinforcement boolean DEFAULT false,
  PRIMARY KEY(user_id,day,position),
  UNIQUE(user_id,day,article_id),
  FOREIGN KEY(user_id,day) REFERENCES feed_days
);

CREATE TABLE bookmarks(
  user_id uuid REFERENCES app_users,
  article_id uuid REFERENCES articles,
  created_at timestamptz DEFAULT now(),
  PRIMARY KEY(user_id,article_id)
);

CREATE TABLE interactions(
  user_id uuid REFERENCES app_users,
  event_id uuid,
  article_id uuid NOT NULL REFERENCES articles,
  revision_id uuid REFERENCES revisions,
  event_type text NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamptz DEFAULT now(),
  PRIMARY KEY(user_id,event_id)
);

CREATE TABLE reading_state(
  user_id uuid REFERENCES app_users,
  article_id uuid REFERENCES articles,
  first_exposed_at timestamptz,
  completed_at timestamptz,
  progress jsonb NOT NULL DEFAULT '{}',
  PRIMARY KEY(user_id,article_id)
);

CREATE TABLE mastery(
  user_id uuid REFERENCES app_users,
  concept_id text REFERENCES concepts,
  evidence_level integer NOT NULL DEFAULT 0 CHECK(evidence_level BETWEEN 0 AND 5),
  evidence jsonb NOT NULL DEFAULT '{}',
  due_at timestamptz,
  PRIMARY KEY(user_id,concept_id)
);

CREATE TABLE generation_days(
  day date PRIMARY KEY,
  timezone text NOT NULL,
  briefs_started integer NOT NULL DEFAULT 0 CHECK(briefs_started BETWEEN 0 AND 25),
  first_publications integer NOT NULL DEFAULT 0 CHECK(first_publications BETWEEN 0 AND 25)
);

CREATE TABLE jobs(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brief_key text UNIQUE NOT NULL,
  status text NOT NULL,
  brief jsonb NOT NULL,
  artifact jsonb,
  attempts integer NOT NULL DEFAULT 0,
  lease_until timestamptz,
  fencing_token bigint NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(),
  article_id uuid UNIQUE REFERENCES articles,
  created_at timestamptz DEFAULT now()
);

CREATE TABLE provider_state(
  provider text PRIMARY KEY,
  status text NOT NULL,
  cooldown_until timestamptz,
  capability_evidence jsonb,
  updated_at timestamptz DEFAULT now()
);

CREATE TABLE audit_events(
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  action text NOT NULL,
  actor text NOT NULL,
  details jsonb NOT NULL,
  created_at timestamptz DEFAULT now()
);

CREATE INDEX articles_eligibility ON articles(category,domain,status);
CREATE INDEX jobs_claim ON jobs(status,available_at);
CREATE INDEX mastery_due ON mastery(user_id,due_at);
