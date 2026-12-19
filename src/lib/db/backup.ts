import crypto from "node:crypto";

import type { DbClient } from "@/lib/db/types";

export const SNAPSHOT_SCHEMA_VERSION = 1 as const;

/**
 * Dependency-ordered list of application tables for deterministic logical backup/restore.
 * Circular reference between `articles.current_revision` and `revisions.article_id`
 * is handled by inserting `articles` with `current_revision = NULL`, inserting `revisions`,
 * and then updating `articles.current_revision`.
 */
export const BACKUP_TABLES = [
  "app_users",
  "user_credentials",
  "user_sessions",
  "invite_codes",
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
  "user_interest",
  "assessment_attempts",
  "generation_days",
  "jobs",
  "provider_state",
  "scheduler_runs",
  "pipeline_controls",
  "audit_events",
] as const;

export type BackupTableName = (typeof BACKUP_TABLES)[number];

const TABLE_ORDER_BY: Record<BackupTableName, string> = {
  app_users: "id ASC",
  user_credentials: "user_id ASC",
  user_sessions: "id ASC",
  invite_codes: "code_hash ASC",
  preferences: "user_id ASC",
  concepts: "id ASC",
  concept_edges: "from_id ASC, to_id ASC, kind ASC",
  articles: "id ASC",
  revisions: "id ASC",
  sources: "id ASC",
  revision_sources: "revision_id ASC, source_id ASC",
  feed_days: "user_id ASC, day ASC",
  feed_slots: "user_id ASC, day ASC, position ASC",
  bookmarks: "user_id ASC, article_id ASC",
  interactions: "user_id ASC, event_id ASC",
  reading_state: "user_id ASC, article_id ASC",
  mastery: "user_id ASC, concept_id ASC",
  user_interest: "user_id ASC, domain ASC",
  assessment_attempts: "id ASC",
  generation_days: "day ASC",
  jobs: "id ASC",
  provider_state: "provider ASC",
  scheduler_runs: "job_name ASC, window_key ASC",
  pipeline_controls: "key ASC",
  audit_events: "id ASC",
};

const JSONB_COLUMNS: Partial<Record<BackupTableName, ReadonlySet<string>>> = {
  preferences: new Set(["config"]),
  concepts: new Set(["metadata"]),
  revisions: new Set(["payload", "review"]),
  sources: new Set(["evidence"]),
  feed_slots: new Set(["reason_codes"]),
  interactions: new Set(["payload"]),
  reading_state: new Set(["progress"]),
  mastery: new Set(["evidence"]),
  jobs: new Set(["brief", "artifact"]),
  provider_state: new Set(["capability_evidence"]),
  scheduler_runs: new Set(["summary"]),
  audit_events: new Set(["details"]),
};

export interface DatabaseSnapshot {
  schema_version: typeof SNAPSHOT_SCHEMA_VERSION;
  created_at: string;
  tables: Record<BackupTableName, Array<Record<string, unknown>>>;
  row_counts: Record<BackupTableName, number>;
  sha256: string;
}

export interface RestoreSummary {
  restored_tables: number;
  total_rows: number;
  row_counts: Record<BackupTableName, number>;
  sha256: string;
}

function normalizeRowValue(value: unknown): unknown {
  if (value instanceof Date) {
    return value.toISOString();
  }
  return value;
}

function computeTablesChecksum(
  tables: Record<BackupTableName, Array<Record<string, unknown>>>,
): string {
  return crypto.createHash("sha256").update(JSON.stringify(tables)).digest("hex");
}

export async function exportDatabaseSnapshot(
  db: DbClient,
  options: { now?: Date } = {},
): Promise<DatabaseSnapshot> {
  const tables = {} as Record<BackupTableName, Array<Record<string, unknown>>>;
  const rowCounts = {} as Record<BackupTableName, number>;

  await db.transaction(async (tx) => {
    await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");

    for (const table of BACKUP_TABLES) {
      const res = await tx.query<Record<string, unknown>>(
        `SELECT * FROM ${table} ORDER BY ${TABLE_ORDER_BY[table]}`,
      );
      const normalized = res.rows.map((row) => {
        const out: Record<string, unknown> = {};
        for (const key of Object.keys(row).sort()) {
          out[key] = normalizeRowValue(row[key]);
        }
        return out;
      });
      tables[table] = normalized;
      rowCounts[table] = normalized.length;
    }
  });

  const sha256 = computeTablesChecksum(tables);

  return {
    schema_version: SNAPSHOT_SCHEMA_VERSION,
    created_at: (options.now ?? new Date()).toISOString(),
    tables,
    row_counts: rowCounts,
    sha256,
  };
}

export function verifySnapshotChecksum(snapshot: DatabaseSnapshot): boolean {
  if (!snapshot || snapshot.schema_version !== SNAPSHOT_SCHEMA_VERSION) {
    return false;
  }
  if (!snapshot.tables || typeof snapshot.sha256 !== "string") {
    return false;
  }
  return computeTablesChecksum(snapshot.tables) === snapshot.sha256;
}

export async function wipeDatabaseTables(db: DbClient): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.query("UPDATE articles SET current_revision = NULL");
    const reverseOrder = [...BACKUP_TABLES].reverse();
    for (const table of reverseOrder) {
      await tx.query(`DELETE FROM ${table}`);
    }
  });
}

function serializeParam(
  table: BackupTableName,
  column: string,
  value: unknown,
): unknown {
  if (value === null || value === undefined) return null;
  const jsonbCols = JSONB_COLUMNS[table];
  if (jsonbCols?.has(column)) {
    return JSON.stringify(value);
  }
  return value;
}

export async function restoreDatabaseSnapshot(
  db: DbClient,
  snapshot: DatabaseSnapshot,
): Promise<RestoreSummary> {
  if (!verifySnapshotChecksum(snapshot)) {
    throw new Error("Snapshot integrity verification failed (checksum or schema mismatch).");
  }

  return db.transaction(async (tx) => {
    // 1. Clear all application tables in reverse dependency order
    await tx.query("UPDATE articles SET current_revision = NULL");
    for (const table of [...BACKUP_TABLES].reverse()) {
      await tx.query(`DELETE FROM ${table}`);
    }

    const articleRevisionsToLink: Array<{ id: string; current_revision: string }> = [];
    const rowCounts = {} as Record<BackupTableName, number>;
    let totalRows = 0;

    // 2. Restore tables in dependency order
    for (const table of BACKUP_TABLES) {
      const rows = snapshot.tables[table] ?? [];
      rowCounts[table] = rows.length;
      totalRows += rows.length;

      for (const rawRow of rows) {
        const row = { ...rawRow };
        if (table === "articles" && typeof row.current_revision === "string") {
          articleRevisionsToLink.push({
            id: String(row.id),
            current_revision: row.current_revision,
          });
          row.current_revision = null;
        }

        const columns = Object.keys(row);
        if (columns.length === 0) continue;
        for (const col of columns) {
          if (!/^[a-z_][a-z0-9_]*$/.test(col)) {
            throw new Error(`Invalid column identifier in snapshot table "${table}": ${col}`);
          }
        }

        const placeholders = columns.map((col, idx) => {
          const isJsonb = JSONB_COLUMNS[table]?.has(col);
          return isJsonb ? `$${idx + 1}::jsonb` : `$${idx + 1}`;
        });
        const values = columns.map((col) => serializeParam(table, col, row[col]));

        const overriding = table === "audit_events" ? " OVERRIDING SYSTEM VALUE" : "";
        await tx.query(
          `INSERT INTO ${table} (${columns.join(", ")})${overriding}
           VALUES (${placeholders.join(", ")})`,
          values,
        );
      }

      // Immediately re-link articles.current_revision once revisions have been inserted
      if (table === "revisions") {
        for (const link of articleRevisionsToLink) {
          await tx.query(
            `UPDATE articles SET current_revision = $1 WHERE id = $2`,
            [link.current_revision, link.id],
          );
        }
      }
    }

    // 3. Reset audit_events identity sequence so subsequent inserts never collide
    const maxAuditRes = await tx.query<{ max_id: string | number | null }>(
      `SELECT MAX(id) AS max_id FROM audit_events`,
    );
    const maxId = Number(maxAuditRes.rows[0]?.max_id ?? 0);
    if (maxId > 0) {
      await tx.query(
        `SELECT setval(pg_get_serial_sequence('audit_events', 'id'), $1, true)`,
        [maxId],
      );
    } else {
      await tx.query(
        `SELECT setval(pg_get_serial_sequence('audit_events', 'id'), 1, false)`,
      );
    }

    return {
      restored_tables: BACKUP_TABLES.length,
      total_rows: totalRows,
      row_counts: rowCounts,
      sha256: snapshot.sha256,
    };
  });
}
