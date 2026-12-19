import { NextResponse } from "next/server";
import { z } from "zod";

import { ApiError, createRequestId, handleApiError } from "@/lib/api/errors";
import { checkRateLimit } from "@/lib/api/rate-limit";
import {
  buildSessionCookieHeader,
  createSessionForUser,
  createUserAccount,
} from "@/lib/auth";
import { isValidIanaTimezone } from "@/lib/config/schema";
import { ensureDbReady } from "@/lib/db/bootstrap";
import { getDbClient } from "@/lib/db";

const registerSchema = z
  .object({
    email: z.string().email().max(254),
    password: z.string().min(8).max(128),
    invite_code: z.string().min(4).max(128),
    timezone: z.string().min(1).max(64).optional(),
  })
  .strict();

export async function POST(request: Request) {
  const requestId = createRequestId(request);
  try {
    const clientIp = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
    checkRateLimit(`auth:register:${clientIp}`, { maxRequests: 20, windowMs: 60_000 });

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      throw new ApiError(400, "VALIDATION_ERROR", "Invalid JSON payload.");
    }

    const parsed = registerSchema.safeParse(body);
    if (!parsed.success) {
      throw new ApiError(400, "VALIDATION_ERROR", "Invalid registration payload.", {
        issues: parsed.error.issues,
      });
    }

    if (parsed.data.timezone && !isValidIanaTimezone(parsed.data.timezone)) {
      throw new ApiError(400, "VALIDATION_ERROR", "Invalid IANA timezone identifier.");
    }

    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });

    let user;
    try {
      user = await createUserAccount(db, {
        email: parsed.data.email,
        password: parsed.data.password,
        inviteCode: parsed.data.invite_code,
        timezone: parsed.data.timezone,
      });
    } catch (err) {
      if (err instanceof ApiError) throw err;
      const msg = err instanceof Error ? err.message : "";
      if (msg.toLowerCase().includes("unique") || msg.toLowerCase().includes("duplicate")) {
        throw new ApiError(409, "CONFLICT", "An account with this email already exists.");
      }
      throw err;
    }

    const session = await createSessionForUser(db, user.id);

    // S03: Never serialize credentials, password hashes, or raw session tokens in JSON body
    return NextResponse.json(
      { ok: true, user },
      {
        status: 201,
        headers: {
          "set-cookie": buildSessionCookieHeader(session.token, session.expiresAt),
          "cache-control": "no-store",
          "x-request-id": requestId,
        },
      },
    );
  } catch (err) {
    return handleApiError(err, requestId);
  }
}
