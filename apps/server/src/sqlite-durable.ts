// The store on Cloudflare: the SQLite database of one Durable Object. The object handles one event
// at a time and is the only connection to its database, so nothing else commits under the store.
// Cloudflare refuses some of SQLite here (VACUUM, most PRAGMAs, sqlite_version()), and keeps its own
// point-in-time history of the database for 30 days, which nothing in the object can clear.
import type { DurableObjectStorage } from "@cloudflare/workers-types/index";
import { z } from "zod";
import type { SqlDriver, SqlValue } from "./store";

export const RETENTION = "host history, up to 30 days";

const Changes = z.object({ n: z.number() });
const Layout = z.object({ value: z.number().int() });

export function durableDriver(storage: Pick<DurableObjectStorage, "sql" | "transactionSync">): SqlDriver {
  const exec = (sql: string, params: SqlValue[]) => storage.sql.exec(sql, ...params);
  /** PRAGMA user_version is refused, so the layout number lives in a table. */
  exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)", []);
  /** Moves only when a change is rolled back, because the store may have cached what that change read. */
  let version = 0;

  return {
    label: "the Durable Object's database",
    retention: RETENTION,
    all: (sql, ...params) => exec(sql, params).toArray(),
    /** The cursor's rowsWritten counts index writes too, so the count comes from SQLite's changes(). */
    run(sql, ...params) {
      exec(sql, params).toArray();
      return Changes.parse(exec("SELECT changes() AS n", []).one()).n;
    },
    transaction(change) {
      try {
        return storage.transactionSync(change);
      } catch (error) {
        version += 1;
        throw error;
      }
    },
    dataVersion: () => version,
    layout: () => {
      const row = exec("SELECT value FROM meta WHERE key = 'layout'", []).toArray()[0];
      return row ? Layout.parse(row).value : 0;
    },
    setLayout: (layout) => {
      exec("INSERT INTO meta (key, value) VALUES ('layout', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [z.number().int().min(0).parse(layout)]);
    },
    /** Deleted rows leave every read at once. VACUUM is refused here, and the host's history keeps them anyway; `retention` says so. */
    markErasure: () => {},
    finishErasing: () => true,
    backup: () => Promise.reject(new Error("A Durable Object has no snapshot files. Cloudflare keeps 30 days of point-in-time history of its database.")),
    /** integrity_check is refused; quick_check is allowed and checks every page, without comparing indexes with their tables. */
    integrityCheck: () => exec("PRAGMA quick_check", []).toArray().map((row) => String(Object.values(row)[0])),
    /** The platform owns the database and closes it with the object. */
    close: () => {},
  };
}
