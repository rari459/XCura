import { NextResponse } from "next/server";

import { ApiError, createRequestId, handleApiError } from "@/lib/api/errors";
import { requireAuth, setTransactionUserContext } from "@/lib/auth";
import { getDbClient } from "@/lib/db";
import { ensureDbReady } from "@/lib/db/bootstrap";
import { loadUserPreferences, sanitizeArticlePayloadForClient } from "@/lib/feed";
import type { ArticlePayload } from "@/lib/schemas/article";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = createRequestId(request);
  try {
    const { id } = await context.params;
    if (!UUID_REGEX.test(id)) {
      throw new ApiError(400, "VALIDATION_ERROR", "Article id must be a valid UUID.");
    }

    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });
    const auth = await requireAuth(request, db);

    const data = await db.transaction(async (tx) => {
      await setTransactionUserContext(tx, auth.userId);
      const { config: prefs } = await loadUserPreferences(tx, auth.userId);

      const res = await tx.query<{
        id: string;
        status: string;
        category: string;
        domain: string;
        concept_id: string | null;
        first_published_at: string | null;
        withdrawal_reason: string | null;
        revision_id: string | null;
        revision_version: number | null;
        payload: ArticlePayload | null;
        is_saved: boolean;
        saved_revision_number: number | null;
        progress: Record<string, unknown> | null;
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
           (b.article_id IS NOT NULL) AS is_saved,
           b.saved_revision_number,
           rs.progress
         FROM articles a
         LEFT JOIN revisions r ON r.id = a.current_revision
         LEFT JOIN bookmarks b ON b.user_id = $2 AND b.article_id = a.id
         LEFT JOIN reading_state rs ON rs.user_id = $2 AND rs.article_id = a.id
         WHERE a.id = $1`,
        [id, auth.userId],
      );

      const row = res.rows[0];
      if (!row) {
        throw new ApiError(404, "NOT_FOUND", "Article not found.");
      }

      if (row.status === "draft") {
        if (auth.role !== "owner") {
          throw new ApiError(404, "NOT_FOUND", "Article not found.");
        }
      }

      if (row.status === "withdrawn") {
        return {
          id: row.id,
          status: "withdrawn" as const,
          withdrawn: true,
          withdrawal_reason:
            row.withdrawal_reason ??
            "This article was withdrawn after factual or source verification review.",
          saved: row.is_saved,
          title: row.payload?.title ?? "Withdrawn article",
          domain: row.domain,
          category: row.category,
        };
      }

      if (!row.revision_id || !row.payload) {
        throw new ApiError(404, "NOT_FOUND", "Article has no published revision.");
      }

      const sanitizedPayload = sanitizeArticlePayloadForClient(row.payload, {
        assessmentsEnabled: prefs.assessments,
        includeAnswerKey: false,
      });

      const revisionNotice =
        row.is_saved &&
        row.saved_revision_number !== null &&
        row.revision_version !== null &&
        row.revision_version > row.saved_revision_number
          ? `Updated from v${row.saved_revision_number} to v${row.revision_version} since you saved it.`
          : undefined;

      return {
        id: row.id,
        status: row.status,
        withdrawn: false,
        revision_id: row.revision_id,
        revision_number: row.revision_version ?? 1,
        published_at: row.first_published_at,
        saved: row.is_saved,
        revision_notice: revisionNotice,
        progress: row.progress ?? {},
        payload: sanitizedPayload,
      };
    });

    return NextResponse.json(data, {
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
