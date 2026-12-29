// The store on a file: `spaces.db` in the server's data folder, opened with node:sqlite. Each change is
// flushed to the disk before it's acknowledged, and SQLite's write lock covers a second server started
// on the same folder by mistake.
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { backup, DatabaseSync, type StatementSync } from "node:sqlite";
import { z } from "zod";
import { SemanticIndex } from "./semantic";
import type { Classifier } from "./projects";
import { type LedgerLine, makeStore, type SqlDriver, type Store } from "./store";

/** How long a statement waits for another connection's lock, and a start for the database as a whole. */
export const BUSY_MS = 5_000;

export function nodeDriver(dataDir: string): SqlDriver {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const path = join(dataDir, "spaces.db");
  const db = new DatabaseSync(path);
  /** On macOS an ordinary flush can stop at the drive's own cache, which a power cut empties. `fullfsync` waits for the disk itself; other systems ignore it. `secure_delete` overwrites deleted rows. `erasing` holds a row for each erasure not finished yet; `finishErasing` says why that takes more. */
  try {
    db.exec(`
      PRAGMA busy_timeout = ${BUSY_MS};
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA fullfsync = ON;
      PRAGMA secure_delete = ON;
      PRAGMA cache_size = -16384;
      CREATE TABLE IF NOT EXISTS erasing (id INTEGER PRIMARY KEY AUTOINCREMENT);
    `);
  } catch (error) {
    db.close();
    throw error;
  }
  const statements = new Map<string, StatementSync>();
  const prepared = (sql: string): StatementSync => {
    const known = statements.get(sql);
    if (known) return known;
    const statement = db.prepare(sql);
    statements.set(sql, statement);
    return statement;
  };

  /**
   * Clears deleted text out of the files, and says whether it's all gone. Deleting a row isn't enough:
   * SQLite can leave a copy in a page's unused space when it moves rows, and the write-ahead log holds
   * the old pages. VACUUM rebuilds the file from live rows, then emptying the log drops the rest. The
   * work is recorded in `erasing` until it's done, so a crash or another reader only postpones it. Rows
   * added by another server while this runs have higher ids and stay for the next call.
   */
  const finishErasing = (): boolean => {
    const last = prepared("SELECT max(id) AS last FROM erasing").get()?.last;
    if (typeof last !== "number") return true;
    try {
      db.exec("VACUUM");
      if (prepared("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy !== 0) return false;
      prepared("DELETE FROM erasing WHERE id <= ?").run(last);
      return true;
    } catch (error) {
      process.stderr.write(`Erasing isn't finished and will be tried again: ${error instanceof Error ? error.message : String(error)}\n`);
      return false;
    }
  };

  return {
    label: path,
    all: (sql, ...params) => prepared(sql).all(...params),
    run: (sql, ...params) => Number(prepared(sql).run(...params).changes),
    /** IMMEDIATE takes the write lock first, so `change` sees the latest state. */
    transaction(change) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = change();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    dataVersion: () => prepared("PRAGMA data_version").get()?.data_version,
    layout: () => z.object({ user_version: z.number() }).parse(prepared("PRAGMA user_version").get()).user_version,
    setLayout: (version) => db.exec(`PRAGMA user_version = ${z.number().int().min(0).parse(version)}`),
    markErasure: () => {
      prepared("INSERT INTO erasing DEFAULT VALUES").run();
    },
    finishErasing,
    /** A complete copy, taken a few pages at a time so requests keep being served. */
    backup: (target) => backup(db, target),
    integrityCheck: () => db.prepare("PRAGMA integrity_check").all().map((row) => String(Object.values(row)[0])),
    close: () => {
      if (db.isOpen) db.close();
    },
  };
}

const SqliteErrorSchema = z.object({ errcode: z.number() });
/** SQLITE_BUSY or SQLITE_LOCKED, with any extended code. */
const isLocked = (error: unknown) => {
  const parsed = SqliteErrorSchema.safeParse(error);
  return parsed.success && [5, 6].includes(parsed.data.errcode & 0xff);
};
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Opens the store, waiting for another server that's opening the same folder. Switching to WAL
 * answers "database is locked" at once while another connection opens the file, without the wait
 * every other statement gets, so servers started together would fail. The whole open is tried again
 * until the lock has been held for as long as a statement would wait.
 */
export function openStore(dataDir: string, options: { journal?: (line: LedgerLine) => void; modelDir?: string; managedModel?: boolean; projects?: Map<string, Classifier> } = {}): Store {
  const started = Date.now();
  for (;;) {
    let driver: SqlDriver | undefined;
    let semantic: SemanticIndex | undefined;
    try {
      driver = nodeDriver(dataDir);
      if (options.modelDir) semantic = SemanticIndex.fromDirectory(driver, options.modelDir);
      else if (options.managedModel) semantic = SemanticIndex.managed(driver);
      return makeStore(driver, { ...options, semantic });
    } catch (error) {
      semantic?.close();
      driver?.close();
      if (!isLocked(error)) throw error;
      if (Date.now() - started >= BUSY_MS) {
        throw new Error(`The database in ${dataDir} stayed locked for ${BUSY_MS / 1_000} seconds. Another server may be running on that folder, or another program has spaces.db open. Stop it, or set SECONDARY_SERVER_DATA to another folder.`);
      }
      pause(50);
    }
  }
}

/**
 * Tries again every `every` milliseconds to finish erasing that a busy file cut short, so it's done
 * even if nobody withdraws anything again. With nothing pending, a try reads one row of `erasing`.
 */
export function retryErasing(store: Pick<Store, "finishErasing">, every: number): () => void {
  const timer = setInterval(() => {
    try {
      store.finishErasing();
    } catch (error) {
      process.stderr.write(`Erasing isn't finished and will be tried again: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }, every);
  timer.unref();
  return () => clearInterval(timer);
}

/** Files of the server before `spaces.db`, which kept people and tokens in `access.json` and each space in `spaces/<name>.json`. */
export function olderFiles(dataDir: string): string[] {
  const access = join(dataDir, "access.json");
  const spaces = join(dataDir, "spaces");
  let spaceFiles = false;
  try {
    spaceFiles = readdirSync(spaces).some((name) => name.endsWith(".json"));
  } catch {
    spaceFiles = false;
  }
  return [...(existsSync(access) ? [access] : []), ...(spaceFiles ? [spaces] : [])];
}
