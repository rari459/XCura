import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { Pool } from "pg";

import type { DbClient, DbQueryResult, DbReadinessResult, DbTxClient } from "./types";

export interface CreateDbClientOptions {
  databaseUrl?: string;
  pgliteDataDir?: string;
}

class PgPoolAdapter implements DbClient {
  public readonly engine = "postgres" as const;
  private readonly pool: Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString });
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
