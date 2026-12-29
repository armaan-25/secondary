// Reads Cursor's editor chats (Chat, Composer and Agent) for a directory you import. Cursor is a VS
// Code fork. Each window keeps User/workspaceStorage/<id>, whose workspace.json names the folder it
// had open. Everything else is in SQLite databases (state.vscdb), opened read-only.
// A chat is tied to its folder in one of two ways:
//   - 2.6 and earlier: the window's composer.composerData lists its chats in allComposers.
//   - 3.0 on: a header in the global database names each chat's workspace. The header is in the
//     composer.composerHeaders item, or in rows of a composerHeaders table.
// A chat's messages ("bubbles") are in globalStorage/state.vscdb, in the cursorDiskKV table:
//   - composerData:<chat> holds the chat, with its bubble list in fullConversationHeadersOnly;
//   - bubbleId:<chat>:<bubble> holds each bubble; type 1 is what you typed, 2 is Cursor's.
// The oldest chats hold their bubbles inline, in `conversation`. Newer ones leave the bubble list
// empty, so their bubble rows are read directly.
// Cursor's format is unpublished, and Cursor isn't installed on this Mac. These checks follow
// public notes from tools that read the same databases, as of November 2026.
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { ImportScope, ChatOccurrence } from "./session";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { isWithin, occurrenceId, type ScanDeps, type ScanResult } from "./claude-code";
import { extractLinks } from "./extract";
import { folderOf } from "./vscode-copilot";

/** The folder that holds Cursor/User. No override Cursor honors is documented, so SECONDARY_CURSOR_APPDATA is Secondary's own, for tests and the smoke. */

const USER_BUBBLE = 1;

/** VS Code's serialized URI. Remote folders have another scheme and aren't on this Mac. */
const WorkspaceUri = z.object({ scheme: z.string().optional(), fsPath: z.string().optional(), path: z.string().optional() });
/** A window's id (its workspaceStorage folder) and its folder. A multi-root workspace has a configPath instead; a chat with no folder has only an id. */
const WorkspaceIdentifier = z.object({ id: z.string().optional(), uri: WorkspaceUri.optional() });
const Header = z.object({
  composerId: z.string(),
  workspaceIdentifier: WorkspaceIdentifier.nullable().optional(),
  isSubagent: z.unknown().optional(),
  createdAt: z.number().optional(),
  /** The oldest windows kept a chat's bubbles here. */
  conversation: z.array(z.unknown()).optional(),
});
type Header = z.infer<typeof Header>;
const HeaderList = z.object({ allComposers: z.array(z.unknown()) });
const HeaderRow = z.object({ composerId: z.string(), workspaceId: z.string().nullable().optional(), isSubagent: z.unknown().optional(), value: z.unknown().optional() });
const ComposerData = z.object({
  isSubagent: z.unknown().optional(),
  createdAt: z.number().optional(),
  conversation: z.array(z.unknown()).optional(),
  fullConversationHeadersOnly: z.array(z.unknown()).optional(),
});
const BubbleHeader = z.object({ bubbleId: z.string(), type: z.number().optional() });
const Bubble = z.object({
  type: z.number(),
  bubbleId: z.string().optional(),
  text: z.string().optional(),
  createdAt: z.union([z.string(), z.number()]).optional(),
  /** Set on Cursor's tool and thinking bubbles; a bubble of text has none. */
  capabilityType: z.number().nullable().optional(),
});
type Bubble = z.infer<typeof Bubble>;

/** The last bubble read, by its time and then its place in the chat, as the VS Code reader keeps it. */
const Cursor = z.object({ at: z.number(), index: z.number().int() });
type Cursor = z.infer<typeof Cursor>;
const START: Cursor = { at: -1, index: -1 };

/** What the sources say about one chat. Kept in a Map by id, so no id from a file lands on an object. */
interface Chat {
  cwd: string | null;
  subagent: boolean;
  createdAt: number | null;
  inline: unknown[] | null;
}

function textOf(value: unknown): string | null {
  if (typeof value === "string") return value;
  return value instanceof Uint8Array ? Buffer.from(value).toString("utf8") : null;
}

function json(value: unknown, result: ScanResult): unknown {
  const text = textOf(value);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    result.unrecognized += 1;
    return null;
  }
}

function tables(db: DatabaseSync): Set<unknown> {
  return new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name));
}

function item(db: DatabaseSync, key: string, result: ScanResult): unknown {
  if (!tables(db).has("ItemTable")) return null;
  return json(db.prepare("SELECT value FROM ItemTable WHERE key = ?").get(key)?.value, result);
}

/**
 * Opened read-only, so Cursor can keep writing and its history never changes. Like any reader of a
 * WAL database, SQLite creates empty -wal and -shm files beside it when they're missing.
 */
function openDatabase(file: string): DatabaseSync {
  return new DatabaseSync(file, { readOnly: true });
}

function folderNamed(identifier: Header["workspaceIdentifier"], folders: Map<string, string | null>): string | null {
  if (!identifier) return null;
  if (identifier.uri) return identifier.uri.scheme === "file" ? (identifier.uri.fsPath ?? identifier.uri.path ?? null) : null;
  return identifier.id ? (folders.get(identifier.id) ?? null) : null;
}

class Chats {
  readonly byId = new Map<string, Chat>();

  note(id: string, chat: Chat): void {
    const known = this.byId.get(id);
    this.byId.set(
      id,
      known
        ? { cwd: known.cwd ?? chat.cwd, subagent: known.subagent || chat.subagent, createdAt: known.createdAt ?? chat.createdAt, inline: known.inline ?? chat.inline }
        : chat,
    );
  }

  /** Header entries from a list: a window's allComposers, or the global composer.composerHeaders. */
  noteList(raw: unknown, cwdOf: (header: Header) => string | null, result: ScanResult): void {
    const list = HeaderList.safeParse(raw);
    if (!list.success) return;
    for (const entry of list.data.allComposers) {
      const header = Header.safeParse(entry);
      if (!header.success) {
        result.unrecognized += 1;
        continue;
      }
      const h = header.data;
      this.note(h.composerId, { cwd: cwdOf(h), subagent: Boolean(h.isSubagent), createdAt: h.createdAt ?? null, inline: h.conversation ?? null });
    }
  }

  /** Rows of a composerHeaders table; a row's value holds the same header as JSON. */
  noteRows(db: DatabaseSync, cwdOf: (row: z.infer<typeof HeaderRow>, header: Header | null) => string | null, result: ScanResult): void {
    if (!tables(db).has("composerHeaders")) return;
    for (const raw of db.prepare("SELECT * FROM composerHeaders").all()) {
      const row = HeaderRow.safeParse(raw);
      if (!row.success) {
        result.unrecognized += 1;
        continue;
      }
      const value = row.data.value === undefined ? null : Header.partial().safeParse(json(row.data.value, result));
      const header = value?.success ? { ...value.data, composerId: row.data.composerId } : null;
      this.note(row.data.composerId, {
        cwd: cwdOf(row.data, header),
        subagent: Boolean(row.data.isSubagent) || Boolean(header?.isSubagent),
        createdAt: header?.createdAt ?? null,
        inline: null,
      });
    }
  }
}

/** The global database, with the chat headers it holds noted; null, and counted, when it can't be read. */
function openGlobal(file: string, chats: Chats, folders: Map<string, string | null>, result: ScanResult): DatabaseSync | null {
  let db: DatabaseSync | null = null;
  try {
    db = openDatabase(file);
    chats.noteRows(db, (row, header) => folderNamed(header?.workspaceIdentifier, folders) ?? (row.workspaceId ? (folders.get(row.workspaceId) ?? null) : null), result);
    chats.noteList(item(db, "composer.composerHeaders", result), (header) => folderNamed(header.workspaceIdentifier, folders), result);
    return db;
  } catch {
    db?.close();
    result.unreadable += 1;
    return null;
  }
}

export async function scanCursor(scope: ImportScope, deps: ScanDeps): Promise<ScanResult> {
  const result: ScanResult = { captured: 0, unreadable: 0, unrecognized: 0 };
  const user = join(deps.root, "Cursor", "User");
  const storage = join(user, "workspaceStorage");
  const folders = new Map<string, string | null>();
  for (const id of (await readdir(storage).catch(() => [])).sort()) {
    try {
      folders.set(id, await folderOf(join(storage, id)));
    } catch {
      result.unreadable += 1;
    }
  }

  const chats = new Chats();
  const globalFile = join(user, "globalStorage", "state.vscdb");
  const global = (await stat(globalFile).catch(() => null)) ? openGlobal(globalFile, chats, folders, result) : null;
  try {
    /** Only windows opened on the directory or below it are opened. */
    for (const [id, folder] of folders) {
      if (!folder || !isWithin(scope.dir, folder)) continue;
      const file = join(storage, id, "state.vscdb");
      if (!(await stat(file).catch(() => null))) continue;
      try {
        const db = openDatabase(file);
        try {
          chats.noteList(item(db, "composer.composerData", result), () => folder, result);
          chats.noteRows(db, () => folder, result);
        } finally {
          db.close();
        }
      } catch {
        result.unreadable += 1;
      }
    }

    const fallback = global ? (await stat(globalFile)).mtimeMs : Date.now();
    const store = global && tables(global).has("cursorDiskKV") ? global : null;
    for (const [id, chat] of [...chats.byId].sort(([a], [b]) => a.localeCompare(b))) {
      if (chat.subagent || !chat.cwd || !isWithin(scope.dir, chat.cwd)) continue;
      if (!deps.current()) return result;
      try {
        result.captured += await scanChat(scope, `${globalFile}#${id}`, id, { ...chat, cwd: chat.cwd }, store, fallback, deps, result);
      } catch {
        result.unreadable += 1;
      }
    }
  } finally {
    global?.close();
  }
  return result;
}

/** A chat's bubbles in order, with their place in the chat. */
function bubblesOf(id: string, chat: Chat, kv: DatabaseSync | null, result: ScanResult): { data: z.infer<typeof ComposerData> | null; bubbles: { index: number; bubble: Bubble }[] } {
  const parse = (raw: unknown): Bubble | null => {
    const bubble = Bubble.safeParse(raw);
    if (bubble.success) return bubble.data;
    if (raw !== null) result.unrecognized += 1;
    return null;
  };
  const row = kv?.prepare("SELECT value FROM cursorDiskKV WHERE key = ?");
  const parsed = row ? ComposerData.safeParse(json(row.get(`composerData:${id}`)?.value, result)) : null;
  const data = parsed?.success ? parsed.data : null;
  const inline = data?.conversation?.length ? data.conversation : chat.inline;
  if (inline?.length) {
    return {
      data,
      bubbles: inline.flatMap((raw, index) => {
        const bubble = parse(raw);
        return bubble ? [{ index, bubble }] : [];
      }),
    };
  }
  if (!kv || !row) return { data, bubbles: [] };
  const headers = (data?.fullConversationHeadersOnly ?? []).flatMap((raw) => {
    const header = BubbleHeader.safeParse(raw);
    return header.success ? [header.data] : [];
  });
  if (headers.length) {
    return {
      data,
      bubbles: headers.flatMap((header, index) => {
        if (header.type !== undefined && header.type !== USER_BUBBLE) return [];
        const bubble = parse(json(row.get(`bubbleId:${id}:${header.bubbleId}`)?.value, result));
        return bubble ? [{ index, bubble: { ...bubble, bubbleId: bubble.bubbleId ?? header.bubbleId } }] : [];
      }),
    };
  }
  /** Newer chats keep no list here, so their rows are read by key and put in time order. */
  const prefix = `bubbleId:${id}:`;
  const rows = z.array(z.object({ key: z.string(), value: z.unknown() })).parse(kv.prepare("SELECT key, value FROM cursorDiskKV WHERE key >= ? AND key < ? ORDER BY key").all(prefix, `bubbleId:${id};`));
  const found = rows.flatMap((r) => {
    const bubble = parse(json(r.value, result));
    return bubble ? [{ ...bubble, bubbleId: bubble.bubbleId ?? r.key.slice(prefix.length) }] : [];
  });
  found.sort((a, b) => timeOf(a.createdAt, -1) - timeOf(b.createdAt, -1));
  return { data, bubbles: found.map((bubble, index) => ({ index, bubble })) };
}

function timeOf(value: string | number | undefined, fallback: number): number {
  const at = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isNaN(at) ? fallback : at;
}

/** Your bubbles: type 1, with text, and not a tool's or a thought. */
function typedByYou(bubble: Bubble): string {
  return bubble.type === USER_BUBBLE && typeof bubble.capabilityType !== "number" ? (bubble.text ?? "") : "";
}

/** Reads bubbles after the saved one, saving the position after each bubble's links are recorded. */
async function scanChat(scope: ImportScope, key: string, id: string, chat: Chat & { cwd: string }, kv: DatabaseSync | null, fallback: number, deps: ScanDeps, result: ScanResult): Promise<number> {
  const { data, bubbles } = bubblesOf(id, chat, kv, result);
  if (data?.isSubagent) return 0;
  const saved = Cursor.safeParse(JSON.parse(deps.cursors.get(scope.id, key) ?? "null"));
  const cursor: Cursor = saved.success ? saved.data : { ...START };
  let captured = 0;
  for (const { index, bubble } of bubbles) {
    const at = timeOf(bubble.createdAt, data?.createdAt ?? chat.createdAt ?? fallback);
    if (at < cursor.at || (at === cursor.at && index <= cursor.index)) continue;
    if (!deps.current()) break;
    const messageId = bubble.bubbleId ?? String(index);
    const found: { url: string; occurrence: ChatOccurrence }[] = extractLinks(typedByYou(bubble)).map((link) => ({
      url: link.url,
      occurrence: {
        id: occurrenceId("cursor", id, messageId, link.url),
        connector: "cursor",
        scopeId: scope.id,
        sessionId: id,
        messageId,
        at: new Date(at).toISOString(),
        cwd: chat.cwd,
        excerpt: link.excerpt,
        yourWords: link.yourWords,
        visibility: "private",
      },
    }));
    for (const { url, occurrence } of found) await deps.record(url, occurrence);
    captured += found.length;
    deps.cursors.set(scope.id, key, JSON.stringify({ at, index } satisfies Cursor));
  }
  return captured;
}
