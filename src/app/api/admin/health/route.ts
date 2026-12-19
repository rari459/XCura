import { NextResponse } from "next/server";

import { getAdminHealthSnapshot, writeAdminAuditEvent } from "@/lib/admin/service";
import { createRequestId, handleApiError } from "@/lib/api/errors";
import { requireOwner } from "@/lib/auth";
import { loadConfig } from "@/lib/config/loader";
import { ensureDbReady } from "@/lib/db/bootstrap";
import { getDbClient } from "@/lib/db/client";

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  try {
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });
    const owner = await requireOwner(request, db);

    const config = loadConfig();
    const snapshot = await getAdminHealthSnapshot(db, config);

    await writeAdminAuditEvent(db, "admin.health.read", owner.userId, {
      request_id: requestId,
    });

    return NextResponse.json(snapshot, {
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
