// An invented Messages database for tests: the tables and columns the readers use, with the dates
// stored the way Messages stores them, in nanoseconds since 2001.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type FixtureChat = { guid: string; handles: string[]; name?: string; account?: string };
export type FixtureMessage = { rowid: number; guid: string; chat: string; from: "me" | string; text: string | null; at: string; body?: Buffer; thread?: string; reaction?: number };

const EPOCH_2001 = 978_307_200;
export const messagesDate = (iso: string) => (Date.parse(iso) / 1000 - EPOCH_2001) * 1e9;

export function writeChatDb(root: string, chats: FixtureChat[], messages: FixtureMessage[]): void {
  const db = new DatabaseSync(join(root, "chat.db"));
  db.exec(`
    CREATE TABLE IF NOT EXISTS handle (ROWID INTEGER PRIMARY KEY, id TEXT UNIQUE);
    CREATE TABLE IF NOT EXISTS chat (ROWID INTEGER PRIMARY KEY, guid TEXT UNIQUE, chat_identifier TEXT, display_name TEXT, account_login TEXT);
    CREATE TABLE IF NOT EXISTS chat_handle_join (chat_id INTEGER, handle_id INTEGER);
    CREATE TABLE IF NOT EXISTS message (ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, attributedBody BLOB, date INTEGER, is_from_me INTEGER, handle_id INTEGER,
      thread_originator_guid TEXT, associated_message_type INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS chat_message_join (chat_id INTEGER, message_id INTEGER);
  `);
  const handle = (id: string) => {
    db.prepare("INSERT OR IGNORE INTO handle (id) VALUES (?)").run(id);
    return (db.prepare("SELECT ROWID AS rowid FROM handle WHERE id = ?").get(id) as { rowid: number }).rowid;
  };
  for (const chat of chats) {
    db.prepare("INSERT OR IGNORE INTO chat (guid, chat_identifier, display_name, account_login) VALUES (?, ?, ?, ?)").run(chat.guid, chat.handles.join(","), chat.name ?? null, chat.account ?? "E:ana@example.com");
    const chatId = (db.prepare("SELECT ROWID AS rowid FROM chat WHERE guid = ?").get(chat.guid) as { rowid: number }).rowid;
    db.prepare("DELETE FROM chat_handle_join WHERE chat_id = ?").run(chatId);
    for (const id of chat.handles) db.prepare("INSERT INTO chat_handle_join VALUES (?, ?)").run(chatId, handle(id));
  }
  for (const m of messages) {
    const chatId = (db.prepare("SELECT ROWID AS rowid FROM chat WHERE guid = ?").get(m.chat) as { rowid: number }).rowid;
    const sender = m.from === "me" ? 0 : handle(m.from);
    db.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(m.rowid, m.guid, m.text, m.body ?? null, messagesDate(m.at), m.from === "me" ? 1 : 0, sender, m.thread ?? null, m.reaction ?? 0);
    db.prepare("INSERT INTO chat_message_join VALUES (?, ?)").run(chatId, m.rowid);
  }
  db.close();
}
