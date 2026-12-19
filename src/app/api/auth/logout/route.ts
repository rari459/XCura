import { NextResponse } from "next/server";

import { createRequestId, handleApiError } from "@/lib/api/errors";
import {
  buildClearSessionCookieHeader,
  parseSessionTokenFromRequest,
  revokeSessionByToken,
} from "@/lib/auth";
import { ensureDbReady } from "@/lib/db/bootstrap";
import { getDbClient } from "@/lib/db";

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  try {
    const token = parseSessionTokenFromRequest(request);
    if (token) {
      const db = getDbClient();
      await ensureDbReady(db);
      await revokeSessionByToken(db, token);
    }

    return NextResponse.json(
      { ok: true },
      {
        status: 200,
        headers: {
          "set-cookie": buildClearSessionCookieHeader(),
          "cache-control": "no-store",
          "x-request-id": requestId,
        },
      },
    );
  } catch (err) {
    return handleApiError(err, requestId);
  }
}
