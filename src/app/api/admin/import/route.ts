import { NextResponse } from "next/server";

import { ApiError, createRequestId, handleApiError } from "@/lib/api/errors";
import { requireOwner } from "@/lib/auth";
import { loadConfig } from "@/lib/config/loader";
import { ensureDbReady } from "@/lib/db/bootstrap";
import { getDbClient } from "@/lib/db/client";
import { importManualArticle } from "@/lib/pipeline/manual-import";

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  try {
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });
    const owner = await requireOwner(request, db);

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      throw new ApiError(400, "VALIDATION_ERROR", "Request body must be valid JSON.");
    }

    const config = loadConfig();
    const result = await importManualArticle(db, body, {
      actorUserId: owner.userId,
      timezone: config.timezone,
      dailyNewBriefsCap: config.daily_new_briefs_max,
      dailyFirstPublicationsCap: config.daily_first_publications_max,
      requestId,
    });

    return NextResponse.json(result, {
      status: 201,
      headers: {
        "cache-control": "no-store",
        "x-request-id": requestId,
      },
    });
  } catch (err) {
    return handleApiError(err, requestId);
  }
}
