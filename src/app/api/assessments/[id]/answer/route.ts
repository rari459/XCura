import { NextResponse } from "next/server";

import { ApiError, createRequestId, handleApiError } from "@/lib/api/errors";
import { requireAuth } from "@/lib/auth";
import { getDbClient } from "@/lib/db";
import { ensureDbReady } from "@/lib/db/bootstrap";
import { assessmentAnswerSchema, submitAssessmentAnswer } from "@/lib/mastery";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = createRequestId(request);
  try {
    const { id } = await context.params;
    if (!UUID_REGEX.test(id)) {
      throw new ApiError(400, "VALIDATION_ERROR", "Article id must be a valid UUID.");
    }

    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });
    const auth = await requireAuth(request, db);

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      throw new ApiError(400, "VALIDATION_ERROR", "Invalid JSON payload.");
    }

    const parsed = assessmentAnswerSchema.safeParse(body);
    if (!parsed.success) {
      throw new ApiError(400, "VALIDATION_ERROR", "Invalid assessment answer payload.", {
        issues: parsed.error.issues,
      });
    }

    const result = await submitAssessmentAnswer(db, auth, id, parsed.data);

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
