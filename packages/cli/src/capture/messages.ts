// Shared routes are bound to one chat. Personal link capture can also select all incoming chats.
import { join } from "node:path";
import type { LocalEvent } from "@secondary/knowledge";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { extractLinks } from "./extract";
/** Seconds from 1970 to 2001, where Messages counts from. Newer databases count nanoseconds. */
const EPOCH_2001 = 978_307_200;

export function messageTime(date: number): string {
  const seconds = date > 1e12 ? date / 1e9 : date;
  return new Date((EPOCH_2001 + seconds) * 1000).toISOString();
}

/** The string inside an archived NSAttributedString: after "NSString", a `+`, then its length. */
export function attributedText(body: Buffer | null): string {
  if (!body) return "";
  const marker = body.indexOf("NSString");
  if (marker < 0) return "";
  const plus = body.indexOf(0x2b, marker + 8);
  if (plus < 0 || plus + 1 >= body.length) return "";
  let length = body[plus + 1] ?? 0;
  let start = plus + 2;
  if (length === 0x81) {
    length = body.readUInt16LE(plus + 2);
    start = plus + 4;
  } else if (length === 0x82) {
    length = body.readUInt32LE(plus + 2);
    start = plus + 6;
  }
  return body.subarray(start, Math.min(body.length, start + length)).toString("utf8");
}

/** Why a read gave nothing. `unreadable` is never reported as "no new messages". */
export type Unread = { ok: false; reason: "unreadable" | "no_chat" | "unrecognized" };

function open(root: string): DatabaseSync | null {
  try {
    return new DatabaseSync(join(root, "chat.db"), { readOnly: true });
  } catch {
    return null;
  }
}

const ChatRow = z.object({ id: z.number(), guid: z.string(), name: z.string().nullable(), account: z.string().nullable() });
const Handle = z.object({ handle: z.string() });

function chat(db: DatabaseSync, guid: string) {
  const row = ChatRow.safeParse(db.prepare("SELECT ROWID AS id, guid, display_name AS name, account_login AS account FROM chat WHERE guid = ?").get(guid));
  if (!row.success) return null;
  const handles = db
    .prepare("SELECT h.id AS handle FROM chat_handle_join j JOIN handle h ON h.ROWID = j.handle_id WHERE j.chat_id = ? ORDER BY h.id")
    .all(row.data.id)
    .map((r) => Handle.parse(r).handle);
  return { ...row.data, handles };
}

/** Runs `read` on chat.db, or says why it couldn't. A query that fails means a layout this code doesn't know. */
function withDb<T>(root: string, read: (db: DatabaseSync) => T | Unread): T | Unread {
  const db = open(root);
  if (!db) return { ok: false, reason: "unreadable" };
  try {
    db.exec("BEGIN");
    return read(db);
  } catch {
    return { ok: false, reason: "unrecognized" };
  } finally {
    db.close();
  }
}

export type ChatSummary = { guid: string; name: string | null; handles: string[]; lastAt: string | null };

/** The chats a route could cover, newest first, by their ids and participants only. No message text is read. */
export function listChats(root: string): { ok: true; chats: ChatSummary[] } | Unread {
  return withDb(root, (db) => {
    const rows = db.prepare("SELECT c.guid AS guid, CAST(max(m.date) AS REAL) AS last FROM chat c LEFT JOIN chat_message_join j ON j.chat_id = c.ROWID LEFT JOIN message m ON m.ROWID = j.message_id GROUP BY c.ROWID ORDER BY last DESC").all();
    const chats = rows.flatMap((raw) => {
      const row = z.object({ guid: z.string(), last: z.number().nullable() }).parse(raw);
      const found = chat(db, row.guid);
      return found ? [{ guid: found.guid, name: found.name, handles: found.handles, lastAt: row.last === null ? null : messageTime(row.last) }] : [];
    });
    return { ok: true as const, chats };
  });
}

export type ChatFacts = { ok: true; account: string; handles: string[]; cursor: number };

/** What a new route starts from: the chat's account and participants, and its newest message, so nothing before it is read. */
export function chatFacts(root: string, guid: string): ChatFacts | Unread {
  return withDb(root, (db) => {
    const found = chat(db, guid);
    if (!found) return { ok: false, reason: "no_chat" };
    if (!found.account?.trim()) return { ok: false, reason: "unrecognized" };
    const last = z.object({ last: z.number().nullable() }).parse(db.prepare("SELECT max(m.ROWID) AS last FROM message m JOIN chat_message_join j ON j.message_id = m.ROWID WHERE j.chat_id = ?").get(found.id)).last;
    return { ok: true, account: found.account, handles: found.handles, cursor: last ?? 0 };
  });
}

const MessageRow = z.object({
  rowid: z.number(),
  guid: z.string(),
  text: z.string().nullable(),
  body: z.instanceof(Uint8Array).transform((bytes) => Buffer.from(bytes)).nullable(),
  date: z.number(),
  mine: z.number(),
  handle: z.string().nullable(),
  thread: z.string().nullable(),
  reaction: z.number().nullable(),
});

export type ChatRead = { ok: true; events: LocalEvent[]; cursor: number };

const LinkRow = MessageRow.pick({ rowid: true, guid: true, text: true, body: true });
export function privateMessageLinks(root: string, guid: string | undefined, after: number) {
  return withDb(root, db => {
    const selected = guid ? chat(db, guid) : null;
    if (guid && !selected) return { ok: false, reason: "no_chat" } as const;
    const rows = db.prepare(`SELECT m.ROWID AS rowid, m.guid, m.text, m.attributedBody AS body
      FROM message m WHERE m.ROWID > ? AND m.is_from_me = 0 AND coalesce(m.associated_message_type, 0) = 0
      ${selected ? "AND EXISTS (SELECT 1 FROM chat_message_join j WHERE j.chat_id = ? AND j.message_id = m.ROWID)" : ""}
      ORDER BY m.ROWID LIMIT 200`).all(after, ...(selected ? [selected.id] : []));
    const items = rows.map(raw => {
      const row = LinkRow.parse(raw);
      const text = (row.text ?? attributedText(row.body)).replaceAll("\uFFFC", "");
      return { id: row.guid, row: row.rowid, links: extractLinks(text).map(link => link.url) };
    });
    return { ok: true as const, items };
  });
}

/**
 * The chat's messages after `cursor`, oldest first. Reactions (a tapback is its own row) are left
 * out, so they neither share nor break an explanation. An attachment's placeholder character is
 * dropped from the text.
 */
export function readChat(root: string, guid: string, cursor: number, account: string, participants: string[] | null): ChatRead | Unread | { ok: false; reason: "participants_changed" } {
  return withDb(root, (db) => {
    const found = chat(db, guid);
    if (!found) return { ok: false, reason: "no_chat" };
    if (!found.account || found.account !== account || !participants || JSON.stringify(found.handles) !== JSON.stringify(participants)) {
      return { ok: false, reason: "participants_changed" } as const;
    }
    const rows = db
      .prepare(
        `SELECT m.ROWID AS rowid, m.guid, m.text, m.attributedBody AS body, CAST(m.date AS REAL) AS date, m.is_from_me AS mine, h.id AS handle,
                m.thread_originator_guid AS thread, m.associated_message_type AS reaction
         FROM message m JOIN chat_message_join j ON j.message_id = m.ROWID LEFT JOIN handle h ON h.ROWID = m.handle_id
         WHERE j.chat_id = ? AND m.ROWID > ? ORDER BY m.ROWID`,
      )
      .all(found.id, cursor);
    let last = cursor;
    const events: LocalEvent[] = [];
    for (const raw of rows) {
      const row = MessageRow.parse(raw);
      last = row.rowid;
      if (row.reaction) continue;
      const text = (row.text ?? attributedText(row.body)).replaceAll("\uFFFC", "").trim();
      events.push({
        v: 1,
        channel: "messages",
        account: found.account,
        conversation: found.guid,
        id: row.guid,
        sender: row.mine ? { self: true } : { handle: row.handle ?? "unknown" },
        at: messageTime(row.date),
        text,
        links: extractLinks(text).map((link) => link.url),
        ...(row.thread ? { replyTo: row.thread } : {}),
        revision: 0,
      });
    }
    return { ok: true, events, cursor: last };
  });
}
