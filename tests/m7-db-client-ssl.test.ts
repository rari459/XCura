import { describe, expect, it } from "vitest";

import { buildPgPoolConfig, createDbClient, isSupabaseHost } from "@/lib/db/client";

describe("M7a Supabase Cloud Postgres TLS & connection-string helper", () => {
  it("recognizes Supabase direct and pooler hostnames", () => {
    expect(isSupabaseHost("db.abcdefghijkl.supabase.co")).toBe(true);
    expect(isSupabaseHost("db.abcdefghijkl.supabase.co.")).toBe(true);
    expect(isSupabaseHost("aws-0-us-west-1.pooler.supabase.com")).toBe(true);
    expect(isSupabaseHost("localhost")).toBe(false);
    expect(isSupabaseHost("127.0.0.1")).toBe(false);
    expect(isSupabaseHost("postgres.internal")).toBe(false);
  });

  it("preserves unencrypted local/CI Postgres connections when sslmode is unset", () => {
    const config = buildPgPoolConfig("postgres://postgres:postgres@127.0.0.1:5432/xcura", {
      caCert: "",
    });
    expect(config.ssl).toBeUndefined();
    expect(config.max).toBe(10);
    expect(config.connectionString).toBe("postgres://postgres:postgres@127.0.0.1:5432/xcura");
  });

  it("honors explicit sslmode=disable and strips sslmode from connectionString", () => {
    const config = buildPgPoolConfig(
      "postgresql://postgres:secret@db.abcdefghijkl.supabase.co:5432/postgres?sslmode=disable",
      { caCert: "" },
    );
    expect(config.ssl).toBe(false);
    expect(config.connectionString).not.toContain("sslmode=");
  });

  it("configures TLS for Supabase direct connection strings with sslmode=require", () => {
    const config = buildPgPoolConfig(
      "postgresql://postgres:secret@db.abcdefghijkl.supabase.co:5432/postgres?sslmode=require",
      { caCert: "" },
    );
    expect(config.ssl).toEqual({ rejectUnauthorized: false });
    expect(config.max).toBe(10);
    expect(config.connectionString).toBe(
      "postgresql://postgres:secret@db.abcdefghijkl.supabase.co:5432/postgres",
    );
  });

  it("configures TLS, smaller pool size, and strips pgbouncer for Supavisor transaction pooler", () => {
    const config = buildPgPoolConfig(
      "postgresql://postgres.abcdefghijkl:secret@aws-0-us-west-1.pooler.supabase.com:6543/postgres?sslmode=require&pgbouncer=true&application_name=xcura",
      { caCert: "" },
    );
    expect(config.ssl).toEqual({ rejectUnauthorized: false });
    expect(config.max).toBe(5);
    expect(config.connectionString).not.toContain("sslmode=");
    expect(config.connectionString).not.toContain("pgbouncer=");
    expect(config.connectionString).toContain("application_name=xcura");
  });

  it("enforces TLS automatically for Supabase pooler hosts even when sslmode is omitted", () => {
    const config = buildPgPoolConfig(
      "postgresql://postgres.abcdefghijkl:secret@aws-0-us-west-1.pooler.supabase.com:5432/postgres",
      { caCert: "" },
    );
    expect(config.ssl).toEqual({ rejectUnauthorized: false });
    expect(config.max).toBe(5);
  });

  it("enforces strict certificate verification for verify-ca/verify-full and custom CA", () => {
    const verifyFull = buildPgPoolConfig(
      "postgresql://postgres:secret@db.abcdefghijkl.supabase.co:5432/postgres?sslmode=verify-full",
      { caCert: "" },
    );
    expect(verifyFull.ssl).toEqual({ rejectUnauthorized: true });

    const withCa = buildPgPoolConfig(
      "postgresql://postgres:secret@db.abcdefghijkl.supabase.co:5432/postgres?sslmode=require",
      { caCert: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----" },
    );
    expect(withCa.ssl).toEqual({
      rejectUnauthorized: true,
      ca: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----",
    });
  });

  it("fails closed on invalid URLs, protocols, or sslmodes without leaking credentials", () => {
    expect(() => buildPgPoolConfig("not-a-valid-url-with-supersecretpassword")).toThrow(
      "Invalid DATABASE_URL format",
    );
    expect(() =>
      buildPgPoolConfig("http://user:supersecret@db.example.com:5432/xcura"),
    ).toThrow("Unsupported PostgreSQL URL protocol: http:");
    expect(() =>
      buildPgPoolConfig("postgresql://user:supersecret@db.example.com:5432/xcura?sslmode=bogus"),
    ).toThrow("Unsupported PostgreSQL sslmode: bogus");
  });

  it("keeps PGlite fallback working when DATABASE_URL is unset", async () => {
    const db = createDbClient({ databaseUrl: "" });
    try {
      expect(db.engine).toBe("pglite");
      const res = await db.query<{ ok: number }>("SELECT 1 AS ok");
      expect(res.rows[0]?.ok).toBe(1);
    } finally {
      await db.close();
    }
  });
});
