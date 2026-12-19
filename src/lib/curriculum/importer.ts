import fs from "node:fs/promises";
import path from "node:path";

import type { DbClient } from "@/lib/db/types";
import {
  curriculumListSchema,
  validateCurriculumGraph,
  type CurriculumNode,
} from "@/lib/schemas/curriculum";

export interface CurriculumImportResult {
  imported: number;
  updated: number;
  edgesInserted: number;
  totalConcepts: number;
}

export class CurriculumValidationError extends Error {
  public readonly errors: string[];

  constructor(errors: string[]) {
    super(`Invalid curriculum graph: ${errors.join("; ")}`);
    this.name = "CurriculumValidationError";
    this.errors = errors;
  }
}

export function defaultCurriculumSeedPath(): string {
  return path.join(process.cwd(), "seed", "curriculum.json");
}

/**
 * Loads and validates a curriculum JSON file from disk (schema + cycle detection + referential integrity).
 */
export async function loadAndValidateCurriculumFile(
  filePath: string = defaultCurriculumSeedPath(),
): Promise<CurriculumNode[]> {
  const raw = await fs.readFile(/*turbopackIgnore: true*/ filePath, "utf8");
  const parsedJson: unknown = JSON.parse(raw);
  const nodes = curriculumListSchema.parse(parsedJson);
  const validation = validateCurriculumGraph(nodes);
  if (!validation.valid) {
    throw new CurriculumValidationError(validation.errors);
  }
  return nodes;
}

/**
 * Validates a set of curriculum nodes (schema, duplicate IDs, missing prerequisites, cycles)
 * and idempotently imports them into `concepts` and `concept_edges`.
 *
 * When `upsert` is true (default), existing concept metadata/titles/domains are refreshed
 * while preserving existing IDs and edges; when false, existing rows are left untouched.
 */
export async function importCurriculum(
  db: DbClient,
  rawNodes: unknown,
  options: { upsert?: boolean } = {},
): Promise<CurriculumImportResult> {
  const upsert = options.upsert ?? true;
  const parsed = curriculumListSchema.safeParse(rawNodes);
  if (!parsed.success) {
    const schemaErrors = parsed.error.issues.map(
      (issue) => `${issue.path.join(".") || "root"}: ${issue.message}`,
    );
    throw new CurriculumValidationError(schemaErrors);
  }

  const nodes = parsed.data;
  const validation = validateCurriculumGraph(nodes);
  if (!validation.valid) {
    throw new CurriculumValidationError(validation.errors);
  }

  let imported = 0;
  let updated = 0;
  let edgesInserted = 0;

  await db.transaction(async (tx) => {
    for (const node of nodes) {
      const metadata = JSON.stringify({
        content_depths: node.content_depths,
        interview_relevance: node.interview_relevance,
        learning_objectives: node.learning_objectives,
        status: node.status,
      });

      if (upsert) {
        const res = await tx.query<{ inserted: boolean }>(
          `INSERT INTO concepts (id, domain, title, classification, metadata)
           VALUES ($1, $2, $3, $4, $5::jsonb)
           ON CONFLICT (id) DO UPDATE SET
             domain = EXCLUDED.domain,
             title = EXCLUDED.title,
             classification = EXCLUDED.classification,
             metadata = EXCLUDED.metadata
           RETURNING (xmax = 0) AS inserted`,
          [node.id, node.domain, node.title, node.classification, metadata],
        );
        if (res.rows[0]?.inserted) {
          imported += 1;
        } else {
          updated += 1;
        }
      } else {
        const res = await tx.query<{ id: string }>(
          `INSERT INTO concepts (id, domain, title, classification, metadata)
           VALUES ($1, $2, $3, $4, $5::jsonb)
           ON CONFLICT (id) DO NOTHING
           RETURNING id`,
          [node.id, node.domain, node.title, node.classification, metadata],
        );
        if (res.rows.length > 0) {
          imported += 1;
        }
      }
    }

    for (const node of nodes) {
      for (const prereq of node.prerequisites) {
        const res = await tx.query<{ from_id: string }>(
          `INSERT INTO concept_edges (from_id, to_id, kind)
           VALUES ($1, $2, 'prerequisite')
           ON CONFLICT (from_id, to_id, kind) DO NOTHING
           RETURNING from_id`,
          [prereq, node.id],
        );
        if (res.rows.length > 0) {
          edgesInserted += 1;
        }
      }
    }
  });

  const totalRes = await db.query<{ cnt: string }>("SELECT COUNT(*)::text AS cnt FROM concepts");
  return {
    imported,
    updated,
    edgesInserted,
    totalConcepts: Number(totalRes.rows[0]?.cnt ?? 0),
  };
}

/**
 * Expands the existing DB curriculum with additional/updated concept nodes.
 * Loads the current DB graph, merges the additions, validates the combined graph
 * for cycles and referential integrity, and persists atomically if valid.
 */
export async function expandCurriculum(
  db: DbClient,
  additions: unknown,
): Promise<CurriculumImportResult> {
  const parsed = curriculumListSchema.safeParse(additions);
  if (!parsed.success) {
    const schemaErrors = parsed.error.issues.map(
      (issue) => `${issue.path.join(".") || "root"}: ${issue.message}`,
    );
    throw new CurriculumValidationError(schemaErrors);
  }

  const incoming = parsed.data;
  const incomingIds = new Set<string>();
  const dupErrors: string[] = [];
  for (const node of incoming) {
    if (incomingIds.has(node.id)) {
      dupErrors.push(`Duplicate concept ID in expansion batch: ${node.id}`);
    }
    incomingIds.add(node.id);
  }
  if (dupErrors.length > 0) {
    throw new CurriculumValidationError(dupErrors);
  }

  return db.transaction(async (tx) => {
    // Serialize concurrent curriculum expansions so read + cycle validation + write are atomic
    await tx.query("LOCK TABLE concepts IN SHARE ROW EXCLUSIVE MODE");

    // Load existing graph inside the transaction to validate combined referential integrity and acyclicity
    const [existingConcepts, existingEdges] = await Promise.all([
      tx.query<{
        id: string;
        domain: string;
        title: string;
        classification: "fundamental" | "applied";
        metadata: Record<string, unknown>;
      }>("SELECT id, domain, title, classification, metadata FROM concepts"),
      tx.query<{ from_id: string; to_id: string }>(
        "SELECT from_id, to_id FROM concept_edges WHERE kind = 'prerequisite'",
      ),
    ]);

    const prereqsByToId = new Map<string, string[]>();
    for (const edge of existingEdges.rows) {
      const list = prereqsByToId.get(edge.to_id) ?? [];
      list.push(edge.from_id);
      prereqsByToId.set(edge.to_id, list);
    }

    const combinedMap = new Map<string, CurriculumNode>();
    for (const row of existingConcepts.rows) {
      const meta = row.metadata ?? {};
      const objectives =
        Array.isArray(meta.learning_objectives) && meta.learning_objectives.length > 0
          ? meta.learning_objectives.map(String)
          : [`Understand ${row.title}`];
      const depths =
        Array.isArray(meta.content_depths) && meta.content_depths.length > 0
          ? meta.content_depths.map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 5)
          : [1, 2];
      const rel = typeof meta.interview_relevance === "number" ? meta.interview_relevance : 0.5;
      const status =
        typeof meta.status === "string" && meta.status.length > 0 ? meta.status : "active";

      combinedMap.set(row.id, {
        id: row.id,
        domain: row.domain,
        title: row.title,
        classification: row.classification,
        prerequisites: prereqsByToId.get(row.id) ?? [],
        learning_objectives: objectives,
        content_depths: depths.length > 0 ? depths : [1, 2],
        interview_relevance: rel,
        status,
      });
    }

    for (const node of incoming) {
      combinedMap.set(node.id, node);
    }

    const combinedValidation = validateCurriculumGraph([...combinedMap.values()]);
    if (!combinedValidation.valid) {
      throw new CurriculumValidationError(combinedValidation.errors);
    }

    let imported = 0;
    let updated = 0;
    let edgesInserted = 0;

    for (const node of incoming) {
      const metadata = JSON.stringify({
        content_depths: node.content_depths,
        interview_relevance: node.interview_relevance,
        learning_objectives: node.learning_objectives,
        status: node.status,
      });

      const res = await tx.query<{ inserted: boolean }>(
        `INSERT INTO concepts (id, domain, title, classification, metadata)
         VALUES ($1, $2, $3, $4, $5::jsonb)
         ON CONFLICT (id) DO UPDATE SET
           domain = EXCLUDED.domain,
           title = EXCLUDED.title,
           classification = EXCLUDED.classification,
           metadata = EXCLUDED.metadata
         RETURNING (xmax = 0) AS inserted`,
        [node.id, node.domain, node.title, node.classification, metadata],
      );
      if (res.rows[0]?.inserted) {
        imported += 1;
      } else {
        updated += 1;
      }
    }

    for (const node of incoming) {
      await tx.query(
        `DELETE FROM concept_edges WHERE to_id = $1 AND kind = 'prerequisite'`,
        [node.id],
      );
      for (const prereq of node.prerequisites) {
        const res = await tx.query<{ from_id: string }>(
          `INSERT INTO concept_edges (from_id, to_id, kind)
           VALUES ($1, $2, 'prerequisite')
           ON CONFLICT (from_id, to_id, kind) DO NOTHING
           RETURNING from_id`,
          [prereq, node.id],
        );
        if (res.rows.length > 0) {
          edgesInserted += 1;
        }
      }
    }

    const totalRes = await tx.query<{ cnt: string }>("SELECT COUNT(*)::text AS cnt FROM concepts");
    return {
      imported,
      updated,
      edgesInserted,
      totalConcepts: Number(totalRes.rows[0]?.cnt ?? 0),
    };
  });
}
