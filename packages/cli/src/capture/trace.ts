import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { decodeTrace } from "./trace-formats";
import { traceRecall } from "./trace-recall";

export const MAX_TRACE = 32 * 1024 * 1024;
export const providerName = z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/i);
export const projectName = z.string().max(160).regex(/^[^\x00-\x1f\x7f]*$/);
export const traceId = z.string().regex(/^tr_[a-f0-9]{64}$/);
export const TurnSchema = z.object({
  role: z.enum(["user", "assistant", "system", "tool"]),
  content: z.string(), at: z.string().optional(), model: z.string().optional(),
  callId: z.string().optional(), tool: z.string().optional(), args: z.string().optional(),
});
export type Turn = z.infer<typeof TurnSchema>;
export type TraceData = { provider: string; session: string; title: string; turns: Turn[] };
export type Snapshot = { provider: string; project: string; raw: Buffer };

export function readFinished(file: string) {
  if (!lstatSync(file).isFile()) throw new Error("Choose a finished session file, not a directory or symlink.");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size > MAX_TRACE) throw new Error("Choose a session file up to 32 MiB.");
    const raw = readFileSync(fd);
    const after = fstatSync(fd);
    if (before.mtimeMs !== after.mtimeMs || raw.length !== before.size) throw new Error("Session changed during import. Retry after it finishes.");
    return raw;
  } finally { closeSync(fd); }
}

export function archivePath(env: NodeJS.ProcessEnv = process.env) {
  const base = env.SECONDARY_CONFIG ? dirname(env.SECONDARY_CONFIG)
    : join(env.XDG_STATE_HOME || join(env.HOME || homedir(), ".local", "state"), "secondary");
  return join(base, "traces", "private.db");
}

export function snapshotId({ provider, project, raw }: Snapshot) {
  return "tr_" + createHash("sha256").update(JSON.stringify([provider, project])).update(raw).digest("hex");
}

const header = z.object({
  id: traceId, provider: providerName, session: z.string(), project: projectName, title: z.string(),
  imported: z.string(), turns: z.number(), bytes: z.number(),
});
const columns = "id,provider,session,project,title,imported,turns,bytes";

export function openArchive(file = archivePath()) {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const parent = lstatSync(dir);
  if (!parent.isDirectory() || parent.mode & 0o077) throw new Error("The private trace directory requires permissions 0700.");
  const fd = openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  const stat = fstatSync(fd);
  closeSync(fd);
  if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o077) throw new Error("The trace database requires a private file with permissions 0600.");
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout=5000;
    PRAGMA foreign_keys=ON;
    PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS traces (
      id TEXT PRIMARY KEY, provider TEXT, session TEXT, project TEXT, title TEXT,
      imported TEXT, turns INTEGER, bytes INTEGER, raw BLOB NOT NULL
    );
    CREATE INDEX IF NOT EXISTS trace_recent ON traces(imported DESC);
    CREATE TABLE IF NOT EXISTS trace_cursors (scope TEXT PRIMARY KEY, seq INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS trace_files (stamp TEXT PRIMARY KEY, snapshot TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS trace_finished (
      folder TEXT, snapshot TEXT REFERENCES traces(id) ON DELETE CASCADE, PRIMARY KEY(folder,snapshot)
    );
    CREATE TABLE IF NOT EXISTS trace_outbox (
      scope TEXT, snapshot TEXT REFERENCES traces(id) ON DELETE CASCADE, sent INTEGER DEFAULT 0,
      PRIMARY KEY(scope,snapshot)
    );
    CREATE TABLE IF NOT EXISTS turns (
      rowid INTEGER PRIMARY KEY, trace TEXT REFERENCES traces(id) ON DELETE CASCADE,
      ordinal INTEGER, data TEXT, UNIQUE(trace,ordinal)
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS words USING fts5(content, tokenize='unicode61');`);

  function transaction<T>(work: () => T) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  const recall = traceRecall(db, transaction);
  function resolveId(prefix: string) {
    if (!/^tr_[a-f0-9]{8,64}$/.test(prefix)) throw new Error("Use a trace ID from secondary trace list.");
    const rows = db.prepare("SELECT id FROM traces WHERE id GLOB ? LIMIT 2").all(prefix + "*");
    if (rows.length !== 1) throw new Error(rows.length ? "Use a longer trace ID." : "No such trace in the local archive.");
    return String(rows[0]!.id);
  }
  function info(prefix: string) {
    return header.parse(db.prepare(`SELECT ${columns} FROM traces WHERE id=?`).get(resolveId(prefix)));
  }
  function put(raw: Buffer, source = "", project = "", expected?: string, hook?: { session: string; folder?: string }) {
    if (!raw.length || raw.length > MAX_TRACE) throw new Error("Choose a nonempty session up to 32 MiB.");
    const trace = decodeTrace(raw, source);
    if (hook && trace.session !== hook.session) throw new Error("The finished file belongs to another session.");
    const provider = providerName.parse(trace.provider);
    projectName.parse(project);
    const id = snapshotId({ provider, project, raw });
    if (expected && expected !== id) throw new Error("Snapshot content differs from its ID.");
    if (!trace.turns.length) throw new Error("No readable messages in that session.");
    return transaction(() => {
      const inserted = db.prepare(`INSERT OR IGNORE INTO traces(${columns},raw) VALUES(?,?,?,?,?,?,?,?,?)`)
        .run(id, provider, trace.session, project, trace.title, new Date().toISOString(), trace.turns.length, raw.length, raw);
      if (inserted.changes) {
        const turn = db.prepare("INSERT INTO turns(trace,ordinal,data) VALUES(?,?,?)");
        const index = db.prepare("INSERT INTO words(rowid,content) VALUES(?,?)");
        for (const [i, item] of trace.turns.entries()) {
          const data = TurnSchema.parse(item);
          const row = turn.run(id, i + 1, JSON.stringify(data));
          index.run(row.lastInsertRowid, [data.tool, data.args, data.content].filter(Boolean).join(" "));
        }
        recall.index(id, trace.turns);
      }
      if (hook?.folder) db.prepare("INSERT OR IGNORE INTO trace_finished VALUES (?,?)").run(hook.folder, id);
      return { ...info(id), unchanged: !inserted.changes };
    });
  }
  function get(prefix: string): Snapshot {
    const id = resolveId(prefix);
    const record = db.prepare("SELECT provider,project,raw FROM traces WHERE id=?").get(id)!;
    return { provider: String(record.provider), project: String(record.project), raw: Buffer.from(record.raw as Uint8Array) };
  }
  function turns(prefix: string, start = 1, count = -1) {
    return db.prepare("SELECT ordinal,data FROM turns WHERE trace=? AND ordinal>=? ORDER BY ordinal LIMIT ?")
      .all(resolveId(prefix), start, count).map(row => ({ ordinal: Number(row.ordinal), ...TurnSchema.parse(JSON.parse(String(row.data))) }));
  }
  function list(query = "", provider = "", project = "", limit = 30, offset = 0) {
    const terms = query.match(/[\p{L}\p{N}]+/gu)?.slice(0, 20) ?? [];
    if (query && !terms.length) throw new Error("Search for at least one word.");
    const filter = " WHERE (?='' OR provider=?) AND (?='' OR project=?)";
    const params = [provider, provider, project, project, limit, offset];
    if (!query) return db.prepare(`SELECT ${columns} FROM traces ${filter} ORDER BY imported DESC,id LIMIT ? OFFSET ?`)
      .all(...params).map(row => header.parse(row));
    return db.prepare(`SELECT ${columns},ordinal,snippet(words,0,'','','…',18) AS excerpt
      FROM words JOIN turns ON turns.rowid=words.rowid JOIN traces ON traces.id=turns.trace
      ${filter} AND words MATCH ? ORDER BY words.rowid DESC LIMIT ? OFFSET ?`)
      .all(...params.slice(0,4), terms.map(t => '"' + t + '"').join(" AND "), limit, offset)
      .map(row => ({ ...header.parse(row), ordinal: Number(row.ordinal), excerpt: String(row.excerpt) }));
  }
  function forget(prefix: string) {
    return transaction(() => {
      const id = resolveId(prefix);
      db.prepare("DELETE FROM words WHERE rowid IN (SELECT rowid FROM turns WHERE trace=?)").run(id);
      db.prepare("DELETE FROM traces WHERE id=?").run(id);
      return { removed: id };
    });
  }
  const has = (id: string) => Boolean(db.prepare("SELECT 1 FROM traces WHERE id=?").get(id));
  const checkpoint = (scope: string) => Number(db.prepare("SELECT seq FROM trace_cursors WHERE scope=?").get(scope)?.seq ?? 0);
  const advance = (scope: string, seq: number) => db.prepare(
    "INSERT INTO trace_cursors VALUES (?,?) ON CONFLICT(scope) DO UPDATE SET seq=max(seq,excluded.seq)").run(scope, seq);
  const reset = (scope: string) => db.prepare("DELETE FROM trace_cursors WHERE scope=?").run(scope);
  // Keep the fingerprint after forget so an unchanged file cannot silently come back on the next poll.
  const seenFile = (stamp: string) => db.prepare("SELECT snapshot FROM trace_files WHERE stamp=?").get(stamp)?.snapshot as string | undefined;
  function rememberFile(stamp: string, id: string, scope?: string) {
    transaction(() => {
      db.prepare("INSERT OR IGNORE INTO trace_files VALUES (?,?)").run(stamp, id);
      if (scope && has(id)) db.prepare("INSERT OR IGNORE INTO trace_outbox(scope,snapshot) VALUES (?,?)").run(scope, id);
    });
  }
  const queued = (scope: string) => db.prepare("SELECT snapshot FROM trace_outbox WHERE scope=? AND sent=0 ORDER BY rowid")
    .all(scope).map(row => String(row.snapshot));
  const sent = (scope: string, id: string) => db.prepare("UPDATE trace_outbox SET sent=1 WHERE scope=? AND snapshot=?").run(scope, id);
  const collectFinished = (folder: string, scope: string) => db.prepare(
    "INSERT OR IGNORE INTO trace_outbox(scope,snapshot) SELECT ?,snapshot FROM trace_finished WHERE folder=?").run(scope, folder);
  return { put, get, info, turns, list, forget, has, checkpoint, advance, reset, seenFile, rememberFile, queued, sent, collectFinished, recall, close: () => db.close() };
}
export type Archive = ReturnType<typeof openArchive>;
