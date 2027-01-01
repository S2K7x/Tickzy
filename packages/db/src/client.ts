import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema.ts";

export type Schema = typeof schema;
export type Db = NodePgDatabase<Schema>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export interface Database {
  db: Db;
  pool: pg.Pool;
  close(): Promise<void>;
}

/** Runtime connection. In production this MUST be the `tickzy_app` role (no BYPASSRLS). */
export function createDatabase(url: string, opts: { max?: number; onConnectionError?: (err: Error) => void } = {}): Database {
  // keepAlive notices a peer that vanished without a word; without a connect timeout a request would wait for ever.
  const pool = new pg.Pool({ connectionString: url, max: opts.max ?? 10, keepAlive: true, connectionTimeoutMillis: 10_000 });
  // A lost connection (the database restarts, fails over) is an "error" event on the client, idle or in use. Unheard, it
  // would end the process; the pool replaces the connection by itself, and a query under way fails on its own.
  pool.on("error", () => undefined); // idle ones are announced here again
  pool.on("connect", (client) => client.on("error", (err) => opts.onConnectionError?.(err)));
  const db = drizzle(pool, { schema });
  return { db, pool, close: () => pool.end() };
}
