import { NextResponse } from "next/server";

import { ApiError, createRequestId, handleApiError } from "@/lib/api/errors";
import { requireAuth } from "@/lib/auth";
import { loadConfig } from "@/lib/config";
import { getDbClient } from "@/lib/db";
import { ensureDbReady } from "@/lib/db/bootstrap";
import { DEFAULT_FEED_PAGE_LIMIT, getFeedPage, MAX_FEED_PAGE_LIMIT } from "@/lib/feed";

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  try {
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });

    const auth = await requireAuth(request, db);

    const url = new URL(request.url);
    const cursor = url.searchParams.get("cursor");
    const limitParam = url.searchParams.get("limit");
    const hideInteracted = url.searchParams.get("include_interacted") !== "true";

    let limit = DEFAULT_FEED_PAGE_LIMIT;
    if (limitParam !== null && limitParam !== "") {
      const parsed = Number(limitParam);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_FEED_PAGE_LIMIT) {
        throw new ApiError(
          400,
          "VALIDATION_ERROR",
          `limit must be an integer between 1 and ${MAX_FEED_PAGE_LIMIT}.`,
        );
      }
      limit = parsed;
    }

    const config = loadConfig();
    const response = await getFeedPage(db, auth, {
      cursor,
      limit,
      dailyMax: config.daily_feed_max,
      hideInteracted,
    });

    return NextResponse.json(response, {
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
