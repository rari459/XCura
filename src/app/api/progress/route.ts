import { NextResponse } from "next/server";

import { createRequestId, handleApiError } from "@/lib/api/errors";
import { requireAuth } from "@/lib/auth";
import { getDbClient } from "@/lib/db";
import { ensureDbReady } from "@/lib/db/bootstrap";
import { getUserProgress } from "@/lib/mastery";

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  try {
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });
    const auth = await requireAuth(request, db);

    const progress = await getUserProgress(db, auth);

    return NextResponse.json(progress, {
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
