import crypto from "node:crypto";

import curriculumJson from "../../../seed/curriculum.json";
import { M1_FIXTURE_ARTICLES } from "@/lib/fixtures/m1-articles";
import { curriculumListSchema, type CurriculumNode } from "@/lib/schemas/curriculum";
import type { DbClient } from "./types";
import { runMigrations } from "./migrations";

const globalBootstrap = globalThis as unknown as {
  __xcuraBootstrappedDb?: WeakSet<DbClient>;
};

function getBootstrappedSet(): WeakSet<DbClient> {
  if (!globalBootstrap.__xcuraBootstrappedDb) {
    globalBootstrap.__xcuraBootstrappedDb = new WeakSet();
  }
  return globalBootstrap.__xcuraBootstrappedDb;
}

export function getBundledSeedCurriculum(): CurriculumNode[] {
  return curriculumListSchema.parse(curriculumJson);
}

/**
 * Seeds concepts & concept_edges from the bundled seed curriculum idempotently.
 */
export async function seedCurriculum(db: DbClient): Promise<number> {
  const nodes = getBundledSeedCurriculum();
  await db.transaction(async (tx) => {
    for (const node of nodes) {
      await tx.query(
        `INSERT INTO concepts (id, domain, title, classification, metadata)
         VALUES ($1, $2, $3, $4, $5::jsonb)
         ON CONFLICT (id) DO NOTHING`,
        [
          node.id,
          node.domain,
          node.title,
          node.classification,
          JSON.stringify({
            content_depths: node.content_depths,
            interview_relevance: node.interview_relevance,
            learning_objectives: node.learning_objectives,
          }),
        ],
      );
    }

    for (const node of nodes) {
      for (const prereq of node.prerequisites) {
        if (prereq !== node.id) {
          await tx.query(
            `INSERT INTO concept_edges (from_id, to_id, kind)
             VALUES ($1, $2, 'prerequisite')
             ON CONFLICT (from_id, to_id, kind) DO NOTHING`,
            [prereq, node.id],
          );
        }
      }
    }
  });
  return nodes.length;
}

/**
 * Seeds the reviewed static fixture articles into PostgreSQL idempotently.
 * Uses deterministic UUIDs for revisions when fixture revisionId is not a UUID.
 */
function toDeterministicUuid(input: string): string {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input)) {
    return input;
  }
  const hash = crypto.createHash("sha256").update(input, "utf8").digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export async function seedFixtureArticles(db: DbClient): Promise<number> {
  await db.transaction(async (tx) => {
    for (const record of M1_FIXTURE_ARTICLES) {
      const revUuid = toDeterministicUuid(record.revisionId);
      const status = record.withdrawn ? "withdrawn" : "published";
      const conceptId = record.payload.primary_concept;

      // Ensure concept exists if referenced
      if (conceptId) {
        await tx.query(
          `INSERT INTO concepts (id, domain, title, classification, metadata)
           VALUES ($1, $2, $3, $4, '{}'::jsonb)
           ON CONFLICT (id) DO NOTHING`,
          [
            conceptId,
            record.payload.domain,
            record.payload.title,
            record.payload.category === "cs_applied" ? "applied" : "fundamental",
          ],
        );
      }

      await tx.query(
        `INSERT INTO articles (
           id, status, category, domain, concept_id, current_revision,
           first_published_at, withdrawal_reason
         )
         VALUES ($1, $2, $3, $4, $5, NULL, $6, $7)
         ON CONFLICT (id) DO NOTHING`,
        [
          record.id,
          status,
          record.payload.category,
          record.payload.domain,
          conceptId,
          record.publishedAt,
          record.withdrawalReason ?? null,
        ],
      );

      await tx.query(
        `INSERT INTO revisions (
           id, article_id, version, payload, fingerprint, author_provider, quality_score, review
         )
         VALUES ($1, $2, $3, $4::jsonb, $5, 'static_fixture', 90, '{"status":"reviewed_fixture"}'::jsonb)
         ON CONFLICT (article_id, version) DO NOTHING`,
        [
          revUuid,
          record.id,
          record.revisionNumber,
          JSON.stringify(record.payload),
          crypto.createHash("sha256").update(JSON.stringify(record.payload)).digest("hex"),
        ],
      );

      await tx.query(
        `UPDATE articles
         SET current_revision = $2
         WHERE id = $1 AND current_revision IS NULL`,
        [record.id, revUuid],
      );
    }
  });

  return M1_FIXTURE_ARTICLES.length;
}

/**
 * Ensures migrations have run on the given DbClient (once per client instance).
 */
export async function ensureDbReady(
  db: DbClient,
  options: { seedIfEmpty?: boolean } = {},
): Promise<void> {
  const set = getBootstrappedSet();
  if (!set.has(db)) {
    await runMigrations(db);
    set.add(db);
  }

  if (options.seedIfEmpty) {
    const countRes = await db.query<{ cnt: string }>("SELECT COUNT(*)::text AS cnt FROM articles");
    if (Number(countRes.rows[0]?.cnt ?? 0) === 0) {
      await seedCurriculum(db);
      await seedFixtureArticles(db);
    }
  }
}
