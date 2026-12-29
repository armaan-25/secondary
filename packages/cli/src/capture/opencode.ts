// Reads OpenCode sessions for a directory you import. OpenCode keeps its history in SQLite in its
// data folder: opencode.db for a released client, opencode-<channel>.db for other builds. Release
// 1.x keeps a turn as a `message` row with role "user" and its words in `part` rows of type "text";
// 2.x keeps one `session_message` row of type "user" with the words in `text`. The 2.x migration
// keeps each 1.x message's id and time, so a turn read from either layout has the same occurrence
// id and the same cursor position.
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { ImportScope, ChatOccurrence } from "./session";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { isWithin, occurrenceId, rehome, type ScanDeps, type ScanResult } from "./claude-code";
import { extractLinks } from "./extract";


const DATABASE = /^opencode(-[A-Za-z0-9._-]+)?\.db$/;
/** 2.x writes this into the text for a 1.x attachment it couldn't carry over; the label can be a URL. */
const MIGRATION_NOTE = /\[Attachment unavailable after migration: [^\]\n]*\]/g;

const Session = z.object({ id: z.string(), directory: z.string(), parent_id: z.string().nullable() });
type Session = z.infer<typeof Session>;
const Row = z.object({ id: z.string(), time_created: z.number(), data: z.string() });
type Row = z.infer<typeof Row>;
/** The last turn read in a session, in the order both layouts index: time, then id. */
const Cursor = z.object({ created: z.number(), id: z.string() });
type Cursor = z.infer<typeof Cursor>;
const START: Cursor = { created: -1, id: "" };

const TurnV2 = z.object({ text: z.string() });
const MessageV1 = z.object({ role: z.string() });
const PartV1 = z.object({ type: z.string(), text: z.string().optional(), synthetic: z.boolean().optional(), ignored: z.boolean().optional() });

const AFTER = "session_id = ? AND (time_created > ? OR (time_created = ? AND id > ?))";

/** Where a session's turns live, and the words you typed in one. */
interface Layout {
  rows(session: string, after: Cursor): unknown[];
  typed(row: Row, result: ScanResult): string;
}

function json(raw: string, result: ScanResult): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    result.unrecognized += 1;
    return null;
  }
}

function layoutV2(db: DatabaseSync): Layout {
  const rows = db.prepare(`SELECT id, time_created, data FROM session_message WHERE type = 'user' AND ${AFTER} ORDER BY time_created, id`);
  return {
    rows: (session, after) => rows.all(session, after.created, after.created, after.id),
    typed: (row, result) => {
      const turn = TurnV2.safeParse(json(row.data, result));
      return turn.success ? turn.data.text.replace(MIGRATION_NOTE, "") : "";
    },
  };
}

/** The text parts you typed: not synthetic (OpenCode's own notes) and not ignored, as the 2.x migration reads them. */
function layoutV1(db: DatabaseSync): Layout {
  const rows = db.prepare(`SELECT id, time_created, data FROM message WHERE ${AFTER} ORDER BY time_created, id`);
  const parts = db.prepare("SELECT data FROM part WHERE message_id = ? ORDER BY id");
  return {
    rows: (session, after) => rows.all(session, after.created, after.created, after.id),
    typed: (row, result) => {
      const message = MessageV1.safeParse(json(row.data, result));
      if (!message.success || message.data.role !== "user") return "";
      const owned = parts.all(row.id).flatMap(({ data: raw }) => {
        const part = PartV1.safeParse(typeof raw === "string" ? json(raw, result) : null);
        return part.success ? [part.data] : [];
      });
      /** A compaction turn asks for a summary; OpenCode wrote it, not you. */
      if (owned.some((part) => part.type === "compaction")) return "";
      return owned
        .flatMap((part) => (part.type === "text" && part.text && !part.synthetic && !part.ignored ? [part.text] : []))
        .join("\n\n");
    },
  };
}

export async function scanOpenCode(scope: ImportScope, deps: ScanDeps): Promise<ScanResult> {
  const result: ScanResult = { captured: 0, unreadable: 0, unrecognized: 0 };
  const names = (await readdir(deps.root).catch(() => [])).filter((name) => DATABASE.test(name)).sort();
  for (const name of names) {
    if (!deps.current()) return result;
    try {
      result.captured += await scanDatabase(scope, join(deps.root, name), deps, result);
    } catch {
      result.unreadable += 1;
    }
  }
  return result;
}

/**
 * Opened read-only, so OpenCode can keep writing and its history never changes. Like any reader of
 * a WAL database, SQLite creates empty -wal and -shm files beside it when they're missing.
 */
async function scanDatabase(scope: ImportScope, file: string, deps: ScanDeps, result: ScanResult): Promise<number> {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name));
    const v2 = tables.has("session_message") ? layoutV2(db) : null;
    const v1 = tables.has("message") && tables.has("part") ? layoutV1(db) : null;
    const hasV2Turns = tables.has("session_message") ? db.prepare("SELECT 1 FROM session_message WHERE session_id = ? AND type = 'user' LIMIT 1") : null;
    let captured = 0;
    for (const session of sessions(db, tables, result)) {
      /** A session with a parent is a subagent's; its prompts come from another agent. */
      if (session.parent_id || !isWithin(scope.dir, rehome(session.directory))) continue;
      if (!deps.current()) break;
      const layout = v2 && hasV2Turns?.get(session.id) !== undefined ? v2 : v1;
      if (!layout) continue;
      try {
        captured += await scanSession(scope, `${file}#${session.id}`, session, layout, deps, result);
      } catch {
        result.unreadable += 1;
      }
    }
    return captured;
  } finally {
    db.close();
  }
}

/** 2.x names its table session_v2 and 1.x names it session; a database mid-migration can hold both. */
function sessions(db: DatabaseSync, tables: Set<unknown>, result: ScanResult): Session[] {
  const byId = new Map<string, Session>();
  for (const table of ["session_v2", "session"]) {
    if (!tables.has(table)) continue;
    for (const raw of db.prepare(`SELECT id, directory, parent_id FROM ${table} ORDER BY id`).all()) {
      const session = Session.safeParse(raw);
      if (!session.success) {
        result.unrecognized += 1;
        continue;
      }
      if (!byId.has(session.data.id)) byId.set(session.data.id, session.data);
    }
  }
  return [...byId.values()];
}

/** Reads turns after the saved one, saving the position after each turn's links are recorded. */
async function scanSession(scope: ImportScope, key: string, session: Session, layout: Layout, deps: ScanDeps, result: ScanResult): Promise<number> {
  const saved = Cursor.safeParse(JSON.parse(deps.cursors.get(scope.id, key) ?? "null"));
  let captured = 0;
  for (const raw of layout.rows(session.id, saved.success ? saved.data : START)) {
    if (!deps.current()) break;
    const row = Row.safeParse(raw);
    if (!row.success) {
      result.unrecognized += 1;
      continue;
    }
    const turn = row.data;
    const found: { url: string; occurrence: ChatOccurrence }[] = extractLinks(layout.typed(turn, result)).map((link) => ({
      url: link.url,
      occurrence: {
        id: occurrenceId("opencode", session.id, turn.id, link.url),
        connector: "opencode",
        scopeId: scope.id,
        sessionId: session.id,
        messageId: turn.id,
        at: new Date(turn.time_created).toISOString(),
        cwd: rehome(session.directory),
        excerpt: link.excerpt,
        yourWords: link.yourWords,
        visibility: "private",
      },
    }));
    for (const { url, occurrence } of found) await deps.record(url, occurrence);
    captured += found.length;
    deps.cursors.set(scope.id, key, JSON.stringify({ created: turn.time_created, id: turn.id } satisfies Cursor));
  }
  return captured;
}
