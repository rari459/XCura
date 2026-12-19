import { afterEach, describe, expect, it } from "vitest";

import { GET } from "@/app/healthz/route";
import { resetDbClient } from "@/lib/db";

describe("GET /healthz", () => {
  afterEach(async () => {
    await resetDbClient();
  });

  it("returns 200 with DB readiness only and no secrets or AI provider health", async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");

    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual({
      service: "xcura",
      status: "ok",
      db: {
        ready: true,
        engine: "pglite",
      },
    });
    expect(Object.keys(body).sort()).toEqual(["db", "service", "status"]);
  });
});
