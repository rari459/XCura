import { afterEach, describe, expect, it } from "vitest";

import { createDbClient, runMigrations, type DbClient } from "@/lib/db";

const EXPECTED_TABLES = [
  "app_users",
  "preferences",
  "concepts",
  "concept_edges",
  "articles",
  "revisions",
  "sources",
  "revision_sources",
  "feed_days",
  "feed_slots",
  "bookmarks",
  "interactions",
  "reading_state",
  "mastery",
  "generation_days",
  "jobs",
  "provider_state",
  "audit_events",
  "user_credentials",
  "user_sessions",
  "invite_codes",
  "user_interest",
  "assessment_attempts",
  "scheduler_runs",
  "pipeline_controls",
] as const;

const EXPECTED_INDEXES = [
  "articles_eligibility",
  "jobs_claim",
  "mastery_due",
  "feed_slots_user_day",
  "interactions_user_article",
  "user_sessions_user_expires",
  "assessment_attempts_user_day",
  "revisions_fts_idx",
  "scheduler_runs_job_started_idx",
  "audit_events_created_at_idx",
] as const;

describe("SQL migrations against PostgreSQL", () => {
  let db: DbClient | undefined;

  afterEach(async () => {
    if (db) {
      await db.close();
      db = undefined;
    }
  });

  it("applies migrations cleanly, is idempotent, and creates all tables, indexes, and constraints", async () => {
    db = createDbClient({ databaseUrl: "" });

    const first = await runMigrations(db);
    expect(first.applied).toEqual([
      "0001_init.sql",
      "0002_m2_auth_and_state.sql",
      "0003_m2_rls_hardening.sql",
      "0003_m3_pipeline_state.sql",
      "0004_m4_providers_scheduler.sql",
      "0005_m5_admin_ops.sql",
    ]);
    expect(first.skipped).toEqual([]);

    const second = await runMigrations(db);
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual([
      "0001_init.sql",
      "0002_m2_auth_and_state.sql",
      "0003_m2_rls_hardening.sql",
      "0003_m3_pipeline_state.sql",
      "0004_m4_providers_scheduler.sql",
      "0005_m5_admin_ops.sql",
    ]);

    const tablesResult = await db.query<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public'
       ORDER BY table_name`,
    );
    const tableNames = new Set(tablesResult.rows.map((r) => r.table_name));
    for (const expected of EXPECTED_TABLES) {
      expect(tableNames.has(expected), `missing table ${expected}`).toBe(true);
    }

    const indexesResult = await db.query<{ indexname: string }>(
      `SELECT indexname
       FROM pg_indexes
       WHERE schemaname = 'public'`,
    );
    const indexNames = new Set(indexesResult.rows.map((r) => r.indexname));
    for (const expected of EXPECTED_INDEXES) {
      expect(indexNames.has(expected), `missing index ${expected}`).toBe(true);
    }

    // Verify generation_days caps (<= 25 briefs_started and <= 25 first_publications)
    await expect(
      db.query(
        `INSERT INTO generation_days(day, timezone, briefs_started, first_publications)
         VALUES ('2026-12-19', 'America/Los_Angeles', 26, 0)`,
      ),
    ).rejects.toThrow();

    await expect(
      db.query(
        `INSERT INTO generation_days(day, timezone, briefs_started, first_publications)
         VALUES ('2026-12-19', 'America/Los_Angeles', 0, 26)`,
      ),
    ).rejects.toThrow();

    // Verify valid generation_days insert succeeds
    await db.query(
      `INSERT INTO generation_days(day, timezone, briefs_started, first_publications)
       VALUES ('2026-12-19', 'America/Los_Angeles', 25, 25)`,
    );

    // Verify concept_edges rejects self-edges
    await db.query(
      `INSERT INTO concepts(id, domain, title, classification, metadata)
       VALUES ('os.processes', 'os', 'Processes', 'fundamental', '{}')`,
    );
    await expect(
      db.query(
        `INSERT INTO concept_edges(from_id, to_id, kind)
         VALUES ('os.processes', 'os.processes', 'prerequisite')`,
      ),
    ).rejects.toThrow();

    // Verify app_users role constraint
    await expect(
      db.query(
        `INSERT INTO app_users(id, role)
         VALUES ('11111111-1111-4111-8111-111111111111', 'superadmin')`,
      ),
    ).rejects.toThrow();

    // Verify mastery evidence_level range 0..5
    await db.query(
      `INSERT INTO app_users(id, role)
       VALUES ('11111111-1111-4111-8111-111111111111', 'owner')`,
    );
    await expect(
      db.query(
        `INSERT INTO mastery(user_id, concept_id, evidence_level)
         VALUES ('11111111-1111-4111-8111-111111111111', 'os.processes', 6)`,
      ),
    ).rejects.toThrow();
  });
});
