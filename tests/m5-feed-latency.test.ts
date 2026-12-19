import crypto from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";

import { createUserAccount } from "@/lib/auth";
import { getDbClient, resetDbClient, type DbClient, type DbTxClient } from "@/lib/db";
import { ensureDbReady } from "@/lib/db/bootstrap";
import { getFeedPage } from "@/lib/feed/service";
import type { ArticlePayload } from "@/lib/schemas/article";

function createQueryCountingDb(inner: DbClient): {
  db: DbClient;
  getCount: () => number;
  resetCount: () => void;
} {
  let count = 0;

  const wrapTx = (tx: DbTxClient): DbTxClient => ({
    query: (sql, params) => {
      count += 1;
      return tx.query(sql, params);
    },
    exec: (sql) => {
      count += 1;
      return tx.exec(sql);
    },
  });

  const db: DbClient = {
    engine: inner.engine,
    query: (sql, params) => {
      count += 1;
      return inner.query(sql, params);
    },
    exec: (sql) => {
      count += 1;
      return inner.exec(sql);
    },
    transaction: (fn) => inner.transaction((tx) => fn(wrapTx(tx))),
    close: () => inner.close(),
  };

  return {
    db,
    getCount: () => count,
    resetCount: () => {
      count = 0;
    },
  };
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx] ?? 0;
}

describe("M5 Feed Latency Benchmark & Zero N+1 Regression", () => {
  afterEach(async () => {
    await resetDbClient();
  });

  it("serves feed pages in <500ms p95 locally with 120+ synthetic articles and O(1) SQL queries (zero N+1)", async () => {
    await resetDbClient();
    const rawDb = getDbClient();
    await ensureDbReady(rawDb, { seedIfEmpty: true });

    const user = await createUserAccount(rawDb, {
      email: "bench-reader@example.com",
      password: "BenchPassword123!",
      role: "reader",
    });

    // Seed 120 synthetic published articles across categories & domains
    const seededRes = await rawDb.query<{ payload: ArticlePayload }>(
      `SELECT r.payload
       FROM articles a
       JOIN revisions r ON r.id = a.current_revision
       WHERE a.status = 'published'
       ORDER BY a.created_at ASC`,
    );
    const templates = seededRes.rows;
    expect(templates.length).toBeGreaterThan(0);

    const totalToSeed = 120;
    await rawDb.transaction(async (tx) => {
      for (let i = 0; i < totalToSeed; i++) {
        const base = templates[i % templates.length]!;
        const articleId = crypto.randomUUID();
        const revisionId = crypto.randomUUID();
        const payload = {
          ...base.payload,
          title: `${base.payload.title} [Synthetic #${i + 1}]`,
        };
        const publishedAt = new Date(Date.now() - i * 3_600_000).toISOString();

        await tx.query(
          `INSERT INTO articles (id, status, category, domain, concept_id, current_revision, first_published_at)
           VALUES ($1, 'published', $2, $3, $4, NULL, $5)`,
          [articleId, payload.category, payload.domain, payload.primary_concept ?? null, publishedAt],
        );
        await tx.query(
          `INSERT INTO revisions (id, article_id, version, payload, fingerprint, author_provider, quality_score, review)
           VALUES ($1, $2, 1, $3::jsonb, $4, 'synthetic_bench', 92, '{"seeded":true}'::jsonb)`,
          [
            revisionId,
            articleId,
            JSON.stringify(payload),
            crypto.createHash("sha256").update(`bench-${i}`).digest("hex"),
          ],
        );
        await tx.query(
          `UPDATE articles SET current_revision = $1 WHERE id = $2`,
          [revisionId, articleId],
        );
      }
    });

    const countRes = await rawDb.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM articles WHERE status = 'published'`,
    );
    expect(Number(countRes.rows[0]!.cnt)).toBeGreaterThanOrEqual(120);

    const { db, getCount, resetCount } = createQueryCountingDb(rawDb);
    const session = {
      sessionId: crypto.randomUUID(),
      userId: user.id,
      role: user.role,
      timezone: user.timezone,
    };

    // Measure initial page (generates daily slots)
    resetCount();
    const firstStart = performance.now();
    const page1 = await getFeedPage(db, session, { limit: 10 });
    const firstElapsed = performance.now() - firstStart;
    const firstQueries = getCount();

    expect(page1.items.length).toBe(10);
    // O(1) SQL queries regardless of 120+ articles (no per-article N+1 queries)
    expect(firstQueries).toBeLessThan(30);
    expect(firstElapsed).toBeLessThan(500);

    // Measure 20 feed page requests (initial + paginated cursor)
    const latenciesMs: number[] = [];
    const steadyStateQueries: number[] = [];

    for (let i = 0; i < 20; i++) {
      resetCount();
      const start = performance.now();
      const res = await getFeedPage(db, session, {
        limit: 10,
        cursor: i % 2 === 1 ? page1.next_cursor ?? undefined : undefined,
      });
      const elapsed = performance.now() - start;
      latenciesMs.push(elapsed);
      const qCount = getCount();
      // Even when committing a new 10-slot page, query count is bounded (no O(corpus_size) N+1)
      expect(qCount).toBeLessThanOrEqual(30);
      // After the first two iterations have committed pages 1 & 2, steady-state reads are O(1)
      if (i >= 2) {
        steadyStateQueries.push(qCount);
      }
      expect(res.items.length).toBeGreaterThan(0);
    }

    const p95 = percentile(latenciesMs, 95);
    const maxSteadyQueries = Math.max(...steadyStateQueries);

    expect(p95).toBeLessThan(500);
    expect(maxSteadyQueries).toBeLessThanOrEqual(15);
  });
});
