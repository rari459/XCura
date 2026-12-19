import { NextResponse } from "next/server";

import { withdrawOrRevalidateAdminArticle } from "@/lib/admin/service";
import { ApiError, createRequestId, handleApiError } from "@/lib/api/errors";
import { requireOwner } from "@/lib/auth";
import { ensureDbReady } from "@/lib/db/bootstrap";
import { getDbClient } from "@/lib/db/client";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = createRequestId(request);
  try {
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });
    const owner = await requireOwner(request, db);
    const { id } = await context.params;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      throw new ApiError(400, "VALIDATION_ERROR", "Request body must be valid JSON.");
    }

    const result = await withdrawOrRevalidateAdminArticle(db, body, {
      articleId: id,
      actorUserId: owner.userId,
      requestId,
    });

    return NextResponse.json(result, {
      status: 200,
      headers: {
        "cache-control": "no-store",
        "x-request-id": requestId,
      },
    });
  } catch (err) {
    return handleApiError(err, requestId);
  }
}
