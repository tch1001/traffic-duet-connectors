// All of the connector's storage: one small SQLite database that lives inside the Worker (a Durable
// Object), so there is no separate database to create. What people searched for is never stored.
import { DurableObject } from "cloudflare:workers";
import { loadStops, ToolError } from "./bus";

export type Value = string | number | null;
export type Row = Record<string, Value>;
export type Statement = [sql: string, ...values: Value[]];
export interface Result {
  rows: Row[];
  changes: number;
}

const DAY = 24 * 3600_000;
const KEEP_DAYS = 90;

const TABLES = `
  CREATE TABLE IF NOT EXISTS people (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL, handle TEXT, status TEXT NOT NULL DEFAULT 'new',
    owner INTEGER NOT NULL DEFAULT 0, maps INTEGER NOT NULL DEFAULT 0,
    asked_at INTEGER NOT NULL DEFAULT 0, alerted INTEGER NOT NULL DEFAULT 0);
  CREATE UNIQUE INDEX IF NOT EXISTS one_owner ON people (owner) WHERE owner = 1;
  CREATE TABLE IF NOT EXISTS calls (person INTEGER NOT NULL, at INTEGER NOT NULL, tool TEXT NOT NULL, kind TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS calls_by_person ON calls (person, at);
  CREATE TABLE IF NOT EXISTS codes (hash TEXT PRIMARY KEY, person INTEGER NOT NULL, expires INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS stops (code TEXT PRIMARY KEY, name TEXT, road TEXT, lat REAL, lng REAL, words TEXT);
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT, at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS sign_ins (key TEXT PRIMARY KEY, value TEXT NOT NULL, metadata TEXT, expires INTEGER);`;

export class Store extends DurableObject {
  private sql = this.ctx.storage.sql;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    this.sql.exec(TABLES);
    // Once a day at most, drop what is no longer needed.
    const now = Date.now();
    const { rows } = this.one(["SELECT at FROM meta WHERE key = 'tidied'"]);
    if (rows.length && now - Number(rows[0].at) < DAY) return;
    this.run([
      ["DELETE FROM calls WHERE at < ?", now - KEEP_DAYS * DAY],
      ["DELETE FROM codes WHERE expires < ?", now],
      ["DELETE FROM sign_ins WHERE expires < ?", now],
      ["DELETE FROM people WHERE status IN ('new', 'out') AND asked_at < ?", now - KEEP_DAYS * DAY],
      ["INSERT OR REPLACE INTO meta VALUES ('tidied', '', ?)", now],
    ]);
  }

  private one([text, ...values]: Statement): Result {
    const rows = this.sql.exec<Row>(text, ...values).toArray();
    return { rows, changes: this.sql.exec<{ n: number }>("SELECT changes() AS n").one().n };
  }

  /** Run statements in order, all or none. */
  run(statements: Statement[]): Result[] {
    return this.ctx.storage.transactionSync(() => statements.map((s) => this.one(s)));
  }

  /** Fetch LTA's stop list from in here, where there is far more processor time. Returns what went wrong, if anything. */
  async loadStops(key: string | undefined): Promise<string | null> {
    try {
      await loadStops(key, { run: async (statements) => this.run(statements) });
      return null;
    } catch (e) {
      if (e instanceof ToolError) return e.message;
      throw e;
    }
  }
}

export type Db = DurableObjectStub<Store>;
export const openStore = (space: DurableObjectNamespace<Store>): Db => space.getByName("main", { locationHint: "apac" });

/** The OAuth library expects Cloudflare KV. This gives it the same few calls on our own database. */
export function signInStore(db: Db): KVNamespace {
  const now = () => Date.now();
  const kv = {
    async get(key: string, how?: string | { type?: string }) {
      const [{ rows }] = await db.run([["SELECT value FROM sign_ins WHERE key = ? AND (expires IS NULL OR expires > ?)", key, now()]]);
      if (!rows.length) return null;
      const value = String(rows[0].value);
      return (typeof how === "string" ? how : how?.type) === "json" ? JSON.parse(value) : value;
    },
    async put(key: string, value: string, o: { expiration?: number; expirationTtl?: number; metadata?: unknown } = {}) {
      const expires = o.expiration ? o.expiration * 1000 : o.expirationTtl ? now() + o.expirationTtl * 1000 : null;
      await db.run([["INSERT OR REPLACE INTO sign_ins VALUES (?, ?, ?, ?)", key, value, o.metadata === undefined ? null : JSON.stringify(o.metadata), expires]]);
    },
    async delete(key: string) {
      await db.run([["DELETE FROM sign_ins WHERE key = ?", key]]);
    },
    async list(o: { prefix?: string; limit?: number; cursor?: string } = {}) {
      const prefix = o.prefix ?? "";
      const limit = o.limit ?? 1000;
      const [{ rows }] = await db.run([
        [
          "SELECT key, metadata, expires FROM sign_ins WHERE key > ? AND substr(key, 1, ?) = ? AND (expires IS NULL OR expires > ?) ORDER BY key LIMIT ?",
          o.cursor ?? "", prefix.length, prefix, now(), limit + 1,
        ],
      ]);
      const keys = rows.slice(0, limit).map((r) => ({
        name: String(r.key),
        ...(r.expires !== null && { expiration: Math.floor(Number(r.expires) / 1000) }),
        ...(r.metadata !== null && { metadata: JSON.parse(String(r.metadata)) }),
      }));
      const list_complete = rows.length <= limit;
      return { keys, list_complete, ...(!list_complete && { cursor: keys[keys.length - 1].name }), cacheStatus: null };
    },
  };
  return kv as unknown as KVNamespace;
}
