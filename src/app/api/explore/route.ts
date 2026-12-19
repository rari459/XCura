import { NextResponse } from "next/server";

import { ApiError, createRequestId, handleApiError } from "@/lib/api/errors";
import { requireAuth, setTransactionUserContext } from "@/lib/auth";
import { getDbClient } from "@/lib/db";
import { ensureDbReady } from "@/lib/db/bootstrap";
import { loadUserPreferences, sanitizeArticlePayloadForClient } from "@/lib/feed";
import type { ArticlePayload } from "@/lib/schemas/article";

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  try {
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });
    const auth = await requireAuth(request, db);

    const url = new URL(request.url);
    const q = (url.searchParams.get("q") ?? "").trim();
    const domain = (url.searchParams.get("domain") ?? "").trim();
    const cursorParam = url.searchParams.get("cursor");
    const limitParam = url.searchParams.get("limit");

    let offset = 0;
    if (cursorParam !== null && cursorParam !== "") {
      const parsedOffset = Number(cursorParam);
      if (!Number.isInteger(parsedOffset) || parsedOffset < 0) {
        throw new ApiError(400, "VALIDATION_ERROR", "Invalid explore cursor.");
      }
      offset = parsedOffset;
    }

    let limit = 20;
    if (limitParam !== null && limitParam !== "") {
      const parsedLimit = Number(limitParam);
      if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 50) {
        throw new ApiError(400, "VALIDATION_ERROR", "limit must be an integer between 1 and 50.");
      }
      limit = parsedLimit;
    }

    const result = await db.transaction(async (tx) => {
      await setTransactionUserContext(tx, auth.userId);
      const { config: prefs } = await loadUserPreferences(tx, auth.userId);

      const conditions: string[] = [
        "(a.status = 'published' OR (a.status IN ('archived', 'withdrawn') AND b.article_id IS NOT NULL))",
        "a.current_revision IS NOT NULL",
      ];
      const params: unknown[] = [auth.userId];

      if (domain) {
        params.push(domain);
        conditions.push(`a.domain = $${params.length}`);
      }

      if (q) {
        params.push(q);
        const qIdx = params.length;
        params.push(`%${q}%`);
        const likeIdx = params.length;
        conditions.push(`(
          to_tsvector('english', coalesce(r.payload->>'title', '') || ' ' || coalesce(r.payload->>'takeaway', ''))
            @@ plainto_tsquery('english', $${qIdx})
          OR coalesce(r.payload->>'title', '') ILIKE $${likeIdx}
          OR coalesce(r.payload->>'takeaway', '') ILIKE $${likeIdx}
          OR a.domain ILIKE $${likeIdx}
          OR coalesce(a.concept_id, '') ILIKE $${likeIdx}
        )`);
      }

      params.push(limit + 1);
      const limitIdx = params.length;
      params.push(offset);
      const offsetIdx = params.length;

      const articlesRes = await tx.query<{
        id: string;
        status: string;
        category: string;
        domain: string;
        concept_id: string | null;
        first_published_at: string | null;
        withdrawal_reason: string | null;
        revision_id: string;
        revision_version: number;
        payload: ArticlePayload;
        is_saved: boolean;
      }>(
        `SELECT
           a.id,
           a.status,
           a.category,
           a.domain,
           a.concept_id,
           a.first_published_at,
           a.withdrawal_reason,
           r.id AS revision_id,
           r.version AS revision_version,
           r.payload,
           (b.article_id IS NOT NULL) AS is_saved
         FROM articles a
         JOIN revisions r ON r.id = a.current_revision
         LEFT JOIN bookmarks b ON b.user_id = $1 AND b.article_id = a.id
         WHERE ${conditions.join(" AND ")}
         ORDER BY a.first_published_at DESC NULLS LAST, a.id ASC
         LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        params,
      );

      const hasMore = articlesRes.rows.length > limit;
      const sliced = hasMore ? articlesRes.rows.slice(0, limit) : articlesRes.rows;

      const items = sliced.map((row) => ({
        id: row.id,
        revisionId: row.revision_id,
        revisionNumber: row.revision_version,
        status: row.status,
        withdrawn: row.status === "withdrawn",
        withdrawalReason: row.withdrawal_reason ?? undefined,
        saved: row.is_saved,
        publishedAt: row.first_published_at,
        payload: sanitizeArticlePayloadForClient(row.payload, {
          assessmentsEnabled: prefs.assessments,
          includeAnswerKey: false,
        }),
      }));

      // Matching concepts with prerequisites & related links (Explore is never locked by prerequisites)
      const conceptConds: string[] = [];
      const conceptParams: unknown[] = [];
      if (domain) {
        conceptParams.push(domain);
        conceptConds.push(`c.domain = $${conceptParams.length}`);
      }
      if (q) {
        conceptParams.push(`%${q}%`);
        const idx = conceptParams.length;
        conceptConds.push(`(c.title ILIKE $${idx} OR c.id ILIKE $${idx} OR c.domain ILIKE $${idx})`);
      }

      const conceptsRes = await tx.query<{
        id: string;
        domain: string;
        title: string;
        classification: string;
        metadata: Record<string, unknown>;
      }>(
        `SELECT c.id, c.domain, c.title, c.classification, c.metadata
         FROM concepts c
         ${conceptConds.length > 0 ? `WHERE ${conceptConds.join(" AND ")}` : ""}
         ORDER BY c.domain ASC, c.id ASC
         LIMIT 50`,
        conceptParams,
      );

      const conceptIds = conceptsRes.rows.map((c) => c.id);
      const prereqsMap = new Map<string, string[]>();
      const relatedMap = new Map<string, string[]>();

      if (conceptIds.length > 0) {
        const edgesRes = await tx.query<{ from_id: string; to_id: string; kind: string }>(
          `SELECT from_id, to_id, kind
           FROM concept_edges
           WHERE to_id = ANY($1::text[]) OR from_id = ANY($1::text[])`,
          [conceptIds],
        );
        for (const edge of edgesRes.rows) {
          if (edge.kind === "prerequisite") {
            const list = prereqsMap.get(edge.to_id) ?? [];
            list.push(edge.from_id);
            prereqsMap.set(edge.to_id, list);
          } else {
            const list = relatedMap.get(edge.from_id) ?? [];
            list.push(edge.to_id);
            relatedMap.set(edge.from_id, list);
          }
        }
      }

      const concepts = conceptsRes.rows.map((c) => ({
        id: c.id,
        domain: c.domain,
        title: c.title,
        classification: c.classification,
        metadata: c.metadata,
        prerequisites: prereqsMap.get(c.id) ?? [],
        related: relatedMap.get(c.id) ?? [],
      }));

      return {
        items,
        concepts,
        next_cursor: hasMore ? String(offset + limit) : null,
      };
    });

    return NextResponse.json(result, {
      status: 200,
      headers: {
        "cache-control": "private, no-store",
        "x-request-id": requestId,
      },
    });
  } catch (err) {
    return handleApiError(err, requestId);
  }
}
