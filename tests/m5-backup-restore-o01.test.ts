import { afterEach, describe, expect, it } from "vitest";

import { createUserAccount } from "@/lib/auth";
import { loadConfig } from "@/lib/config/loader";
import {
  BACKUP_TABLES,
  exportDatabaseSnapshot,
  restoreDatabaseSnapshot,
  verifySnapshotChecksum,
  wipeDatabaseTables,
} from "@/lib/db/backup";
import type { DbClient } from "@/lib/db/types";
import { getLocalDay } from "@/lib/feed/calendar";
import { setPipelinePauseState, writeAdminAuditEvent } from "@/lib/admin/service";
import { cleanupTestDb, resetTestDb } from "./helpers/db-reset";

describe("M5 Backup & Restore Round-Trip (O01)", () => {
  afterEach(async () => {
    await cleanupTestDb();
  });

  it("O01: backup -> wipe -> restore preserves articles, revisions, bookmarks, mastery, daily cap counters, and audit sequence", async () => {
    const db = await resetTestDb({ seedIfEmpty: true });

    const config = loadConfig();
    const today = getLocalDay(new Date(), config.timezone);

    // Create owner + reader users and realistic operational state
    const owner = await createUserAccount(db, {
      email: "owner-backup@example.com",
      password: "OwnerPassword123!",
      role: "owner",
    });
    const reader = await createUserAccount(db, {
      email: "reader-backup@example.com",
      password: "ReaderPassword123!",
      role: "reader",
    });

    const articleRes = await db.query<{ id: string; concept_id: string | null }>(
      `SELECT id, concept_id FROM articles WHERE status = 'published' ORDER BY created_at ASC LIMIT 2`,
    );
    const article1 = articleRes.rows[0]!;
    const article2 = articleRes.rows[1]!;

    // Bookmarks
    await db.query(
      `INSERT INTO bookmarks (user_id, article_id) VALUES ($1, $2), ($1, $3)`,
      [reader.id, article1.id, article2.id],
    );

    // Mastery
    const conceptRes = await db.query<{ id: string }>(`SELECT id FROM concepts ORDER BY id ASC LIMIT 1`);
    const conceptId = conceptRes.rows[0]!.id;
    await db.query(
      `INSERT INTO mastery (user_id, concept_id, evidence_level, evidence, due_at)
       VALUES ($1, $2, 3, $3::jsonb, now() + interval '7 days')`,
      [reader.id, conceptId, JSON.stringify({ correct_assessments: 2, reads: 3 })],
    );

    // Daily cap counters in generation_days
    await db.query(
      `INSERT INTO generation_days (day, timezone, briefs_started, first_publications, revision_jobs_started)
       VALUES ($1, $2, 17, 12, 3)
       ON CONFLICT (day) DO UPDATE
         SET briefs_started = EXCLUDED.briefs_started,
             first_publications = EXCLUDED.first_publications,
             revision_jobs_started = EXCLUDED.revision_jobs_started`,
      [today, config.timezone],
    );

    // Pause control & audit events
    await setPipelinePauseState(
      db,
      { paused: true, reason: "Pre-backup maintenance" },
      { actorUserId: owner.id, requestId: "req-backup-test" },
    );

    // 1. Export deterministic snapshot
    const snapshot = await exportDatabaseSnapshot(db);
    expect(verifySnapshotChecksum(snapshot)).toBe(true);
    expect(snapshot.row_counts.articles).toBeGreaterThan(0);
    expect(snapshot.row_counts.revisions).toBeGreaterThan(0);
    expect(snapshot.row_counts.bookmarks).toBe(2);
    expect(snapshot.row_counts.mastery).toBe(1);
    expect(snapshot.row_counts.generation_days).toBe(1);

    // Tampered snapshot must fail checksum verification
    const tampered = structuredClone(snapshot);
    tampered.tables.generation_days[0]!.briefs_started = 0;
    expect(verifySnapshotChecksum(tampered)).toBe(false);
    await expect(restoreDatabaseSnapshot(db, tampered)).rejects.toThrow(/integrity/i);

    // 2. Wipe database completely
    await wipeDatabaseTables(db);
    const wipedCounts = await db.query<{
      articles: string;
      revisions: string;
      bookmarks: string;
      mastery: string;
      gen_days: string;
    }>(
      `SELECT
         (SELECT COUNT(*)::text FROM articles) AS articles,
         (SELECT COUNT(*)::text FROM revisions) AS revisions,
         (SELECT COUNT(*)::text FROM bookmarks) AS bookmarks,
         (SELECT COUNT(*)::text FROM mastery) AS mastery,
         (SELECT COUNT(*)::text FROM generation_days) AS gen_days`,
    );
    expect(wipedCounts.rows[0]).toEqual({
      articles: "0",
      revisions: "0",
      bookmarks: "0",
      mastery: "0",
      gen_days: "0",
    });

    // 3. Restore snapshot
    const restoreSummary = await restoreDatabaseSnapshot(db, snapshot);
    expect(restoreSummary.sha256).toBe(snapshot.sha256);

    // 4. Re-export and verify exact checksum & row-for-row parity
    const postRestoreSnapshot = await exportDatabaseSnapshot(db);
    expect(postRestoreSnapshot.sha256).toBe(snapshot.sha256);
    expect(postRestoreSnapshot.row_counts).toEqual(snapshot.row_counts);

    // Verify specific domain invariants
    const genDayRes = await db.query<{
      briefs_started: number;
      first_publications: number;
      revision_jobs_started: number;
    }>(
      `SELECT briefs_started, first_publications, revision_jobs_started
       FROM generation_days WHERE day = $1`,
      [today],
    );
    expect(genDayRes.rows[0]).toEqual({
      briefs_started: 17,
      first_publications: 12,
      revision_jobs_started: 3,
    });

    const masteryRes = await db.query<{
      evidence_level: number;
      evidence: { correct_assessments: number; reads: number };
    }>(
      `SELECT evidence_level, evidence FROM mastery WHERE user_id = $1 AND concept_id = $2`,
      [reader.id, conceptId],
    );
    expect(masteryRes.rows[0]).toEqual({
      evidence_level: 3,
      evidence: { correct_assessments: 2, reads: 3 },
    });

    const bmRes = await db.query<{ article_id: string }>(
      `SELECT article_id FROM bookmarks WHERE user_id = $1 ORDER BY article_id ASC`,
      [reader.id],
    );
    expect(bmRes.rows.map((r) => r.article_id).sort()).toEqual([article1.id, article2.id].sort());

    // Verify audit_events identity sequence works cleanly after restore
    await writeAdminAuditEvent(db, "admin.post_restore.check", owner.id, { ok: true });
    const postAudit = await db.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM audit_events WHERE action = 'admin.post_restore.check'`,
    );
    expect(Number(postAudit.rows[0]!.cnt)).toBe(1);
  });

  it("M5b hardening: exports inside a single REPEATABLE READ transaction and round-trips JSONB string values", async () => {
    const db = await resetTestDb({ seedIfEmpty: true });

    // Insert a JSONB column whose value is a JSON string (not an object/array)
    await db.query(
      `INSERT INTO audit_events (actor, action, details)
       VALUES ($1, $2, $3::jsonb)`,
      ["system", "backup.jsonb_string.test", JSON.stringify("plain-jsonb-string-value")],
    );

    let transactionCalls = 0;
    let outerQueryCalls = 0;
    const txSqlLog: string[] = [];

    const spyDb: DbClient = {
      engine: db.engine,
      query: (sql, params) => {
        outerQueryCalls += 1;
        return db.query(sql, params);
      },
      exec: (sql) => db.exec(sql),
      close: () => db.close(),
      transaction: (fn) => {
        transactionCalls += 1;
        return db.transaction((tx) =>
          fn({
            exec: (sql) => tx.exec(sql),
            query: (sql, params) => {
              txSqlLog.push(sql);
              return tx.query(sql, params);
            },
          }),
        );
      },
    };

    const snapshot = await exportDatabaseSnapshot(spyDb);
    expect(transactionCalls).toBe(1);
    expect(outerQueryCalls).toBe(0);
    expect(txSqlLog[0]).toBe("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    expect(txSqlLog.length).toBe(1 + BACKUP_TABLES.length);
    expect(verifySnapshotChecksum(snapshot)).toBe(true);

    // Wipe and restore — must properly JSON.stringify JSONB string values
    await wipeDatabaseTables(db);
    const restoreSummary = await restoreDatabaseSnapshot(db, snapshot);
    expect(restoreSummary.sha256).toBe(snapshot.sha256);

    const restoredRow = await db.query<{ details: unknown }>(
      `SELECT details FROM audit_events WHERE action = 'backup.jsonb_string.test'`,
    );
    expect(restoredRow.rows[0]?.details).toBe("plain-jsonb-string-value");

    const postRestoreSnapshot = await exportDatabaseSnapshot(db);
    expect(postRestoreSnapshot.sha256).toBe(snapshot.sha256);
  });
});
