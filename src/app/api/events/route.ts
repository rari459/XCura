import { NextResponse } from "next/server";

import { ApiError, createRequestId, handleApiError } from "@/lib/api/errors";
import { requireAuth } from "@/lib/auth";
import { getDbClient } from "@/lib/db";
import { ensureDbReady } from "@/lib/db/bootstrap";
import { recordUserEvent, userEventSchema } from "@/lib/mastery";

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  try {
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });
    const auth = await requireAuth(request, db);

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      throw new ApiError(400, "VALIDATION_ERROR", "Invalid JSON payload.");
    }

    const parsed = userEventSchema.safeParse(body);
    if (!parsed.success) {
      throw new ApiError(400, "VALIDATION_ERROR", "Invalid event schema.", {
        issues: parsed.error.issues,
      });
    }

    const result = await recordUserEvent(db, auth, parsed.data);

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
