import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { Pool, type PoolConfig } from "pg";

import type { DbClient, DbQueryResult, DbReadinessResult, DbTxClient } from "./types";

export interface CreateDbClientOptions {
  databaseUrl?: string;
  pgliteDataDir?: string;
}

export interface BuildPgPoolConfigOptions {
  caCert?: string;
  max?: number;
}

const SUPPORTED_SSL_MODES = new Set([
  "disable",
  "allow",
  "prefer",
  "require",
  "verify-ca",
  "verify-full",
]);

export function isSupabaseHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/\.$/, "");
  return normalized.endsWith(".supabase.co") || normalized.endsWith(".supabase.com");
}

/**
 * Builds a node-postgres PoolConfig with deterministic TLS and pool sizing for
 * Supabase Cloud Postgres (direct & Supavisor pooled URLs) while preserving
 * unencrypted local/CI PostgreSQL connections when sslmode is unset.
 */
export function buildPgPoolConfig(
  connectionString: string,
  options: BuildPgPoolConfigOptions = {},
): PoolConfig {
  let parsed: URL;
  try {
    parsed = new URL(connectionString);
  } catch {
    throw new Error("Invalid DATABASE_URL format");
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(`Unsupported PostgreSQL URL protocol: ${parsed.protocol}`);
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
  const sslModeRaw = parsed.searchParams.get("sslmode")?.trim().toLowerCase();
  if (sslModeRaw && !SUPPORTED_SSL_MODES.has(sslModeRaw)) {
    throw new Error(`Unsupported PostgreSQL sslmode: ${sslModeRaw}`);
  }

  const isPooled =
    parsed.port === "6543" ||
    parsed.searchParams.get("pgbouncer")?.trim().toLowerCase() === "true" ||
    hostname.includes(".pooler.supabase.com");

  // Strip sslmode and pgbouncer so pg-connection-string does not override our
  // explicit TLS config or choke on Supavisor/PgBouncer query parameters.
  parsed.searchParams.delete("sslmode");
  parsed.searchParams.delete("pgbouncer");

  const caCert = (options.caCert ?? process.env.DATABASE_CA_CERT)?.trim() || undefined;
  let ssl: PoolConfig["ssl"];

  if (sslModeRaw === "disable") {
    ssl = false;
  } else if (sslModeRaw === "verify-full" || sslModeRaw === "verify-ca") {
    ssl = caCert ? { rejectUnauthorized: true, ca: caCert } : { rejectUnauthorized: true };
  } else if (
    sslModeRaw === "require" ||
    sslModeRaw === "prefer" ||
    sslModeRaw === "allow"
  ) {
    ssl = caCert ? { rejectUnauthorized: true, ca: caCert } : { rejectUnauthorized: false };
  } else if (isSupabaseHost(hostname)) {
    ssl = caCert ? { rejectUnauthorized: true, ca: caCert } : { rejectUnauthorized: false };
  }

  const config: PoolConfig = {
    connectionString: parsed.toString(),
    max: options.max ?? (isPooled ? 5 : 10),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  };

  if (ssl !== undefined) {
    config.ssl = ssl;
  }

  return config;
}

class PgPoolAdapter implements DbClient {
  public readonly engine = "postgres" as const;
  private readonly pool: Pool;

  constructor(connectionString: string) {
    this.pool = new Pool(buildPgPoolConfig(connectionString));
    // Prevent unhandled EventEmitter errors when idle pooled connections
    // (e.g. Supavisor transaction pooler) are recycled by the server.
    this.pool.on("error", () => {});
  }

  async query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<DbQueryResult<T>> {
    const result = await this.pool.query<T>(sql, params ? [...params] : undefined);
    return {
      rows: result.rows,
      rowCount: result.rowCount ?? result.rows.length,
    };
  }

  async exec(sql: string): Promise<void> {
    await this.pool.query(sql);
  }

  async transaction<T>(fn: (tx: DbTxClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const tx: DbTxClient = {
        async query<R extends Record<string, unknown> = Record<string, unknown>>(
          sql: string,
          params?: readonly unknown[],
        ): Promise<DbQueryResult<R>> {
          const result = await client.query<R>(sql, params ? [...params] : undefined);
          return {
            rows: result.rows,
            rowCount: result.rowCount ?? result.rows.length,
          };
        },
        async exec(sql: string): Promise<void> {
          await client.query(sql);
        },
      };
      const value = await fn(tx);
      await client.query("COMMIT");
      return value;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

class PGliteAdapter implements DbClient {
  public readonly engine = "pglite" as const;
  private readonly db: PGlite;

  constructor(dataDir?: string) {
    this.db = new PGlite({
      ...(dataDir ? { dataDir } : {}),
      extensions: { pgcrypto, pg_trgm },
    });
  }

  async query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<DbQueryResult<T>> {
    const result = await this.db.query<T>(sql, params ? [...params] : undefined);
    return {
      rows: result.rows,
      rowCount: result.affectedRows ?? result.rows.length,
    };
  }

  async exec(sql: string): Promise<void> {
    await this.db.exec(sql);
  }

  async transaction<T>(fn: (tx: DbTxClient) => Promise<T>): Promise<T> {
    return this.db.transaction(async (rawTx) => {
      const tx: DbTxClient = {
        async query<R extends Record<string, unknown> = Record<string, unknown>>(
          sql: string,
          params?: readonly unknown[],
        ): Promise<DbQueryResult<R>> {
          const result = await rawTx.query<R>(sql, params ? [...params] : undefined);
          return {
            rows: result.rows,
            rowCount: result.affectedRows ?? result.rows.length,
          };
        },
        async exec(sql: string): Promise<void> {
          await rawTx.exec(sql);
        },
      };
      return fn(tx);
    });
  }

  async close(): Promise<void> {
    await this.db.close();
  }
}

export function createDbClient(options: CreateDbClientOptions = {}): DbClient {
  const databaseUrl = options.databaseUrl ?? process.env.DATABASE_URL?.trim();
  if (databaseUrl) {
    return new PgPoolAdapter(databaseUrl);
  }
  return new PGliteAdapter(options.pgliteDataDir);
}

const globalForDb = globalThis as unknown as { __xcuraDbClient?: DbClient };

export function getDbClient(): DbClient {
  if (!globalForDb.__xcuraDbClient) {
    globalForDb.__xcuraDbClient = createDbClient();
  }
  return globalForDb.__xcuraDbClient;
}

export async function resetDbClient(): Promise<void> {
  if (globalForDb.__xcuraDbClient) {
    const existing = globalForDb.__xcuraDbClient;
    globalForDb.__xcuraDbClient = undefined;
    await existing.close();
  }
}

export async function checkDbReadiness(client: DbClient = getDbClient()): Promise<DbReadinessResult> {
  try {
    const result = await client.query<{ ok: number }>("SELECT 1 AS ok");
    return {
      ready: result.rows[0]?.ok === 1,
      engine: client.engine,
    };
  } catch {
    return {
      ready: false,
      engine: client.engine,
    };
  }
}
