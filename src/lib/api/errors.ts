import crypto from "node:crypto";
import { NextResponse } from "next/server";

import { redactSensitiveData, redactString } from "@/lib/security/redact";

export type ApiErrorCode =
  | "VALIDATION_ERROR"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "STALE_CURSOR"
  | "RATE_LIMITED"
  | "SERVICE_UNAVAILABLE"
  | "INTERNAL_ERROR";

export interface ApiErrorBody {
  code: ApiErrorCode;
  message: string;
  request_id: string;
  details?: unknown;
}

export class ApiError extends Error {
  public readonly status: number;
  public readonly code: ApiErrorCode;
  public readonly details?: unknown;

  constructor(status: number, code: ApiErrorCode, message: string, details?: unknown) {
    super(redactString(message));
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details !== undefined ? redactSensitiveData(details) : undefined;
  }
}

export function createRequestId(request?: Request): string {
  const existing = request?.headers.get("x-request-id")?.trim();
  if (existing && /^[a-zA-Z0-9._-]{8,64}$/.test(existing)) {
    return existing;
  }
  return crypto.randomUUID();
}

export function jsonErrorResponse(
  status: number,
  code: ApiErrorCode,
  message: string,
  requestId: string = createRequestId(),
  details?: unknown,
): NextResponse<ApiErrorBody> {
  const body: ApiErrorBody = {
    code,
    message: redactString(message),
    request_id: requestId,
    ...(details !== undefined ? { details: redactSensitiveData(details) } : {}),
  };

  return NextResponse.json(body, {
    status,
    headers: {
      "x-request-id": requestId,
      "cache-control": "no-store",
    },
  });
}

export function handleApiError(err: unknown, requestId: string = createRequestId()): NextResponse<ApiErrorBody> {
  if (err instanceof ApiError) {
    return jsonErrorResponse(err.status, err.code, err.message, requestId, err.details);
  }
  return jsonErrorResponse(503, "SERVICE_UNAVAILABLE", "Service temporarily unavailable.", requestId);
}
