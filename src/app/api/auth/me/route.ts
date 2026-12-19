import { NextResponse } from "next/server";

import { createRequestId, handleApiError } from "@/lib/api/errors";
import { authenticateRequest } from "@/lib/auth";
import { ensureDbReady } from "@/lib/db/bootstrap";
import { getDbClient } from "@/lib/db";

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  try {
    const db = getDbClient();
    await ensureDbReady(db);
    const session = await authenticateRequest(request, db);

    if (!session) {
      return NextResponse.json(
        { authenticated: false, user: null },
        {
          status: 200,
          headers: {
            "cache-control": "no-store",
            "x-request-id": requestId,
          },
        },
      );
    }

    return NextResponse.json(
      {
        authenticated: true,
        user: {
          id: session.userId,
          role: session.role,
          timezone: session.timezone,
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
