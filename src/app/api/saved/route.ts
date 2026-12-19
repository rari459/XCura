import { NextResponse } from "next/server";

import { createRequestId, handleApiError } from "@/lib/api/errors";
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
    const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();

    const items = await db.transaction(async (tx) => {
      await setTransactionUserContext(tx, auth.userId);
      const { config: prefs } = await loadUserPreferences(tx, auth.userId);

      // F08: Bookmarks survive archive, revision, and withdrawal (with explicit notices)
      const res = await tx.query<{
        article_id: string;
        saved_at: string;
        saved_revision_number: number;
        status: string;
        category: string;
        domain: string;
        first_published_at: string | null;
        withdrawal_reason: string | null;
        revision_id: string | null;
        revision_version: number | null;
        payload: ArticlePayload | null;
      }>(
        `SELECT
           b.article_id,
           b.created_at AS saved_at,
           b.saved_revision_number,
           a.status,
           a.category,
           a.domain,
           a.first_published_at,
           a.withdrawal_reason,
           r.id AS revision_id,
           r.version AS revision_version,
           r.payload
         FROM bookmarks b
         JOIN articles a ON a.id = b.article_id
         LEFT JOIN revisions r ON r.id = a.current_revision
         WHERE b.user_id = $1
         ORDER BY b.created_at DESC`,
        [auth.userId],
      );

      const mapped = res.rows.map((row) => {
        const isWithdrawn = row.status === "withdrawn";
        const currentVersion = row.revision_version ?? row.saved_revision_number;
        const revisionNotice =
          !isWithdrawn && currentVersion > row.saved_revision_number
            ? `Updated from v${row.saved_revision_number} to v${currentVersion} since you saved it.`
            : undefined;

        const sanitizedPayload =
          row.payload && !isWithdrawn
            ? sanitizeArticlePayloadForClient(row.payload, {
                assessmentsEnabled: prefs.assessments,
                includeAnswerKey: false,
              })
            : row.payload
              ? {
                  ...sanitizeArticlePayloadForClient(row.payload, {
                    assessmentsEnabled: false,
                    includeAnswerKey: false,
                  }),
                }
              : null;

        return {
          articleId: row.article_id,
          savedAt: row.saved_at,
          savedRevisionNumber: row.saved_revision_number,
          status: row.status,
          article: {
            id: row.article_id,
            revisionId: row.revision_id ?? "",
            revisionNumber: currentVersion,
            reviewStatus: "reviewed_fixture" as const,
            publishedAt: row.first_published_at ?? row.saved_at,
            withdrawn: isWithdrawn,
            withdrawalReason: isWithdrawn
              ? (row.withdrawal_reason ??
                "This article was withdrawn after factual or source verification review.")
              : undefined,
            revisionNotice,
            reasonCodes: [],
            whyThisPost: "Saved in your personal library.",
            payload: sanitizedPayload,
          },
        };
      });

      if (!q) return mapped;
      return mapped.filter((entry) => {
        const title = entry.article.payload?.title?.toLowerCase() ?? "";
        const takeaway = entry.article.payload?.takeaway?.toLowerCase() ?? "";
        const domain = entry.article.payload?.domain?.toLowerCase() ?? "";
        return title.includes(q) || takeaway.includes(q) || domain.includes(q);
      });
    });

    return NextResponse.json(
      { items },
      {
        status: 200,
        headers: {
          "cache-control": "private, no-store",
          "x-request-id": requestId,
        },
      },
    );
  } catch (err) {
    return handleApiError(err, requestId);
  }
}
