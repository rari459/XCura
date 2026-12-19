import crypto from "node:crypto";

import { ApiError } from "@/lib/api/errors";

export interface FeedCursorPayload {
  userId: string;
  day: string;
  position: number;
}

const FALLBACK_SECRET = "xcura-local-dev-cursor-secret-v1";
export const MIN_PRODUCTION_CURSOR_SECRET_LENGTH = 32;

function getCursorSecret(): string {
  const configured = process.env.XCURA_CURSOR_SECRET?.trim();
  if (configured && configured.length >= MIN_PRODUCTION_CURSOR_SECRET_LENGTH) {
    return configured;
  }
  if (process.env.NODE_ENV === "production") {
    throw new Error(
      `XCURA_CURSOR_SECRET must be set to at least ${MIN_PRODUCTION_CURSOR_SECRET_LENGTH} characters in production.`,
    );
  }
  return configured || FALLBACK_SECRET;
}

function signPayload(encodedPayload: string): string {
  return crypto
    .createHmac("sha256", getCursorSecret())
    .update(encodedPayload, "utf8")
    .digest("base64url");
}

export function encodeFeedCursor(payload: FeedCursorPayload): string {
  const json = JSON.stringify({
    u: payload.userId,
    d: payload.day,
    p: payload.position,
  });
  const encoded = Buffer.from(json, "utf8").toString("base64url");
  const sig = signPayload(encoded);
  return `${encoded}.${sig}`;
}

export function decodeFeedCursor(cursor: string): FeedCursorPayload {
  const parts = cursor.split(".");
  if (parts.length !== 2) {
    throw new ApiError(400, "VALIDATION_ERROR", "Invalid feed cursor format.");
  }
  const [encoded, sig] = parts;
  if (!encoded || !sig) {
    throw new ApiError(400, "VALIDATION_ERROR", "Invalid feed cursor format.");
  }

  const expectedSig = signPayload(encoded);
  const sigBuf = Buffer.from(sig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    throw new ApiError(400, "VALIDATION_ERROR", "Invalid feed cursor signature.");
  }

  let parsed: unknown;
  try {
    const raw = Buffer.from(encoded, "base64url").toString("utf8");
    parsed = JSON.parse(raw);
  } catch {
    throw new ApiError(400, "VALIDATION_ERROR", "Malformed feed cursor payload.");
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    typeof (parsed as { u?: unknown }).u !== "string" ||
    typeof (parsed as { d?: unknown }).d !== "string" ||
    typeof (parsed as { p?: unknown }).p !== "number" ||
    !Number.isInteger((parsed as { p: number }).p) ||
    (parsed as { p: number }).p < 0 ||
    !/^\d{4}-\d{2}-\d{2}$/.test((parsed as { d: string }).d)
  ) {
    throw new ApiError(400, "VALIDATION_ERROR", "Invalid feed cursor fields.");
  }

  const typed = parsed as { u: string; d: string; p: number };
  return {
    userId: typed.u,
    day: typed.d,
    position: typed.p,
  };
}
