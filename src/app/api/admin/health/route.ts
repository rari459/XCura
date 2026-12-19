import { NextResponse } from "next/server";

import { createRequestId, handleApiError } from "@/lib/api/errors";
import { requireOwner } from "@/lib/auth";
import { checkDbReadiness, getDbClient } from "@/lib/db/client";
import { ensureDbReady } from "@/lib/db/bootstrap";
import { listProviderStates } from "@/lib/providers/state";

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

    const providers = await listProviderStates(db);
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
          status: providers.some((p) => p.status === "ready")
            ? "probed_ready"
            : "offline_standalone",
          paid_inference_enabled: false,
          paid_fallback: false,
          states: providers.map((p) => ({
            provider: p.provider,
            status: p.status,
            cooldown_until: p.cooldown_until,
            attempts_today: p.attempts_today,
            attempts_day: p.attempts_day,
            consecutive_failures: p.consecutive_failures,
            verified: p.capability_evidence?.verified === true,
            last_probe_at: p.last_probe_at,
            last_error: p.last_error,
          })),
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
