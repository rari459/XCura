import { NextResponse } from "next/server";

import { checkDbReadiness } from "@/lib/db/client";

export const dynamic = "force-dynamic";

/**
 * GET /healthz
 * Reports database readiness only. Never returns secrets or AI provider health.
 */
export async function GET() {
  const db = await checkDbReadiness();
  const status = db.ready ? "ok" : "unavailable";

  return NextResponse.json(
    {
      service: "xcura",
      status,
      db: {
        ready: db.ready,
        engine: db.engine,
      },
    },
    {
      status: db.ready ? 200 : 503,
      headers: {
        "cache-control": "no-store",
      },
    },
  );
}
