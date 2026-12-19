import { NextResponse } from "next/server";

import { listAdminJobsAndArticles, writeAdminAuditEvent } from "@/lib/admin/service";
import { ApiError, createRequestId, handleApiError } from "@/lib/api/errors";
import { requireOwner } from "@/lib/auth";
import { ensureDbReady } from "@/lib/db/bootstrap";
import { getDbClient } from "@/lib/db/client";

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  try {
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });
    const owner = await requireOwner(request, db);

    const url = new URL(request.url);
    const status = url.searchParams.get("status");
    const limitParam = url.searchParams.get("limit");
    let limit = 50;
    if (limitParam !== null && limitParam !== "") {
      const parsed = Number(limitParam);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
        throw new ApiError(400, "VALIDATION_ERROR", "limit must be an integer between 1 and 100.");
      }
      limit = parsed;
    }

    const data = await listAdminJobsAndArticles(db, { status, limit });

    await writeAdminAuditEvent(db, "admin.jobs.read", owner.userId, {
      request_id: requestId,
      status_filter: status ?? null,
      limit,
    });

    return NextResponse.json(data, {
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
