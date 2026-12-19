import { NextResponse } from "next/server";

import { ApiError, createRequestId, handleApiError } from "@/lib/api/errors";
import { requireAuth, setTransactionUserContext } from "@/lib/auth";
import { getDbClient } from "@/lib/db";
import { ensureDbReady } from "@/lib/db/bootstrap";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function PUT(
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

    const bookmark = await db.transaction(async (tx) => {
      await setTransactionUserContext(tx, auth.userId);

      const artRes = await tx.query<{ id: string; version: number | null }>(
        `SELECT a.id, r.version
         FROM articles a
         LEFT JOIN revisions r ON r.id = a.current_revision
         WHERE a.id = $1`,
        [id],
      );
      const art = artRes.rows[0];
      if (!art) {
        throw new ApiError(404, "NOT_FOUND", "Article not found.");
      }

      const revVer = art.version ?? 1;
      await tx.query(
        `INSERT INTO bookmarks (user_id, article_id, saved_revision_number)
         VALUES ($1, $2, $3)
         ON CONFLICT (user_id, article_id) DO NOTHING`,
        [auth.userId, id, revVer],
      );

      const savedRes = await tx.query<{
        article_id: string;
        created_at: string;
        saved_revision_number: number;
      }>(
        `SELECT article_id, created_at, saved_revision_number
         FROM bookmarks
         WHERE user_id = $1 AND article_id = $2`,
        [auth.userId, id],
      );
      return savedRes.rows[0]!;
    });

    return NextResponse.json(
      {
        ok: true,
        saved: true,
        bookmark: {
          articleId: bookmark.article_id,
          savedAt: bookmark.created_at,
          savedRevisionNumber: bookmark.saved_revision_number,
        },
      },
      {
        status: 200,
        headers: {
          "cache-control": "no-store",
          "x-request-id": requestId,
        },
      },
    );
  } catch (err) {
    return handleApiError(err, requestId);
  }
}

export async function DELETE(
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

    await db.transaction(async (tx) => {
      await setTransactionUserContext(tx, auth.userId);
      await tx.query("DELETE FROM bookmarks WHERE user_id = $1 AND article_id = $2", [
        auth.userId,
        id,
      ]);
    });

    return NextResponse.json(
      { ok: true, saved: false, article_id: id },
      {
        status: 200,
        headers: {
          "cache-control": "no-store",
          "x-request-id": requestId,
        },
      },
    );
  } catch (err) {
    return handleApiError(err, requestId);
  }
}
