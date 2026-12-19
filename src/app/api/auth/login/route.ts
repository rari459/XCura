import { NextResponse } from "next/server";
import { z } from "zod";

import { ApiError, createRequestId, handleApiError } from "@/lib/api/errors";
import { checkRateLimit } from "@/lib/api/rate-limit";
import { buildSessionCookieHeader, signInWithPassword } from "@/lib/auth";
import { ensureDbReady } from "@/lib/db/bootstrap";
import { getDbClient } from "@/lib/db";

const loginSchema = z
  .object({
    email: z.string().email().max(254),
    password: z.string().min(1).max(128),
  })
  .strict();

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  try {
    const clientIp = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
    checkRateLimit(`auth:login:${clientIp}`, { maxRequests: 30, windowMs: 60_000 });

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      throw new ApiError(400, "VALIDATION_ERROR", "Invalid JSON payload.");
    }

    const parsed = loginSchema.safeParse(body);
    if (!parsed.success) {
      throw new ApiError(400, "VALIDATION_ERROR", "Email and password are required.");
    }

    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });

    const { user, token, expiresAt } = await signInWithPassword(
      db,
      parsed.data.email,
      parsed.data.password,
    );

    // S03: Session token is delivered only via HttpOnly cookie, never serialized in JSON
    return NextResponse.json(
      { ok: true, user },
      {
        status: 200,
        headers: {
          "set-cookie": buildSessionCookieHeader(token, expiresAt),
          "cache-control": "no-store",
          "x-request-id": requestId,
        },
      },
    );
  } catch (err) {
    return handleApiError(err, requestId);
  }
}
