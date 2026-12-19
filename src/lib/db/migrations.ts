import fs from "node:fs/promises";
import path from "node:path";

import type { DbClient } from "./types";

export interface MigrationRunResult {
  applied: string[];
  skipped: string[];
}

export function defaultMigrationsDir(): string {
  return path.join(process.cwd(), "migrations");
}

export async function runMigrations(
  db: DbClient,
  migrationsDir: string = defaultMigrationsDir(),
): Promise<MigrationRunResult> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    );
  `);

  const entries = await fs.readdir(/*turbopackIgnore: true*/ migrationsDir);
  const sqlFiles = entries.filter((name) => name.endsWith(".sql")).sort();

  const existingResult = await db.query<{ filename: string }>(
    "SELECT filename FROM schema_migrations ORDER BY filename ASC",
  );
  const appliedSet = new Set(existingResult.rows.map((row) => row.filename));

  const applied: string[] = [];
  const skipped: string[] = [];

  for (const filename of sqlFiles) {
    if (appliedSet.has(filename)) {
      skipped.push(filename);
      continue;
    }

    const fullPath = path.join(/*turbopackIgnore: true*/ migrationsDir, filename);
    const sql = await fs.readFile(/*turbopackIgnore: true*/ fullPath, "utf8");

    await db.transaction(async (tx) => {
      await tx.exec(sql);
      await tx.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [filename]);
    });

    applied.push(filename);
  }

  return { applied, skipped };
}
