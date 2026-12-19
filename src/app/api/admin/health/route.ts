import { NextResponse } from "next/server";

import { createRequestId, handleApiError } from "@/lib/api/errors";
import { requireOwner } from "@/lib/auth";
import { checkDbReadiness, getDbClient } from "@/lib/db/client";
import { ensureDbReady } from "@/lib/db/bootstrap";

export async function GET(request: Request) {
  const requestId = createRequestId(request);
  try {
    const db = getDbClient();
    await ensureDbReady(db, { seedIfEmpty: true });
    const owner = await requireOwner(request, db);

    const readiness = await checkDbReadiness(db);
    const statsRes = await db.query<{
      published_articles: string;
      total_concepts: string;
      total_users: string;
    }>(
      `SELECT
         (SELECT COUNT(*)::text FROM articles WHERE status = 'published') AS published_articles,
         (SELECT COUNT(*)::text FROM concepts) AS total_concepts,
         (SELECT COUNT(*)::text FROM app_users) AS total_users`,
    );

    await db.query(
      `INSERT INTO audit_events (action, actor, details)
       VALUES ('admin.health.read', $1, $2::jsonb)`,
      [owner.userId, JSON.stringify({ request_id: requestId })],
    );

    const stats = statsRes.rows[0];
    return NextResponse.json(
      {
        status: readiness.ready ? "ok" : "degraded",
        db: { ready: readiness.ready, engine: readiness.engine },
        library: {
          published_articles: Number(stats?.published_articles ?? 0),
          total_concepts: Number(stats?.total_concepts ?? 0),
          total_users: Number(stats?.total_users ?? 0),
        },
        ai_providers: {
          status: "offline_standalone",
          paid_inference_enabled: false,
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
