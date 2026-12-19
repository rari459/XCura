import { afterEach, describe, expect, it, vi } from "vitest";

import { GET } from "@/app/healthz/route";
import { getDbClient, resetDbClient } from "@/lib/db/client";

describe("GET /healthz", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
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

  it("returns 503 degraded response without leaking secrets or stack traces when DB readiness fails", async () => {
    const client = getDbClient();
    const secretError = new Error(
      "connection refused: postgres://xcura:supersecretpass@db.internal:5432/xcura api_key=sk-secret1234567890",
    );
    vi.spyOn(client, "query").mockRejectedValueOnce(secretError);

    const response = await GET();
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");

    const rawText = await response.text();
    expect(rawText).not.toContain("supersecretpass");
    expect(rawText).not.toContain("db.internal");
    expect(rawText).not.toContain("sk-secret1234567890");
    expect(rawText).not.toContain("connection refused");
    expect(rawText).not.toContain("stack");
    expect(rawText).not.toMatch(/\bat\s+\S+/);

    const body = JSON.parse(rawText) as Record<string, unknown>;
    expect(body).toEqual({
      service: "xcura",
      status: "unavailable",
      db: {
        ready: false,
        engine: "pglite",
      },
    });
    expect(Object.keys(body).sort()).toEqual(["db", "service", "status"]);
  });
});
