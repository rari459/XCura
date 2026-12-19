import { getDbClient, resetDbClient } from "@/lib/db";
import { wipeDatabaseTables } from "@/lib/db/backup";
import { ensureDbReady } from "@/lib/db/bootstrap";
import type { DbClient } from "@/lib/db/types";

async function resetPostgresState(db: DbClient): Promise<void> {
  await wipeDatabaseTables(db);
  await db.query(
    `INSERT INTO pipeline_controls (key, paused, reason, updated_by)
     VALUES ('generation', false, NULL, 'system')
     ON CONFLICT (key) DO NOTHING`,
  );
  await db.query(`SELECT setval(pg_get_serial_sequence('audit_events', 'id'), 1, false)`);
}

/**
 * Resets test database state cleanly for both embedded PGlite and shared
 * PostgreSQL (`DATABASE_URL` in CI).
 *
 * When running against PostgreSQL, wipes all application tables, restores the
 * default `pipeline_controls` row, and resets the `audit_events` sequence so
 * sequential tests never collide on unique keys or leak pause/cap state.
 */
export async function resetTestDb(options: { seedIfEmpty?: boolean } = {}): Promise<DbClient> {
  await resetDbClient();
  const db = getDbClient();
  await ensureDbReady(db, { seedIfEmpty: false });

  if (db.engine === "postgres") {
    await resetPostgresState(db);
  }

  if (options.seedIfEmpty) {
    await ensureDbReady(db, { seedIfEmpty: true });
  }

  return db;
}

/**
 * Cleans up database state in `afterEach`. For PostgreSQL, wipes application
 * tables and restores the default `pipeline_controls` row before closing the
 * pool so no test leaves mutated pause/cap/user state behind.
 */
export async function cleanupTestDb(): Promise<void> {
  if (!process.env.DATABASE_URL?.trim()) {
    await resetDbClient();
    return;
  }

  const db = getDbClient();
  try {
    if (db.engine === "postgres") {
      await ensureDbReady(db, { seedIfEmpty: false });
      await resetPostgresState(db);
    }
  } finally {
    await resetDbClient();
  }
}
