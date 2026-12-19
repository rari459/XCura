export type DbEngine = "postgres" | "pglite";

export interface DbQueryResult<T extends Record<string, unknown> = Record<string, unknown>> {
  rows: T[];
  rowCount: number;
}

export interface DbTxClient {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<DbQueryResult<T>>;
  exec(sql: string): Promise<void>;
}

export interface DbClient extends DbTxClient {
  readonly engine: DbEngine;
  transaction<T>(fn: (tx: DbTxClient) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export interface DbReadinessResult {
  ready: boolean;
  engine: DbEngine;
}
