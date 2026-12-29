// Reads Gemini CLI sessions for a directory you import. Gemini CLI keeps its state in ~/.gemini
// (GEMINI_CLI_HOME stands in for the home folder), or ~/.cache/.gemini when it runs in macOS's
// sandbox. Each project has a folder in tmp/. Older releases name it with a SHA-256 of the project's
// path. Newer ones name it with a short name, write the path into its .project_root file, and map
// paths to names in projects.json. A session is chats/<name>.json, one record, in older releases,
// and chats/<name>.jsonl, an append log, in newer ones. Subagents' sessions sit in folders below
// chats/. logs.json lists what you typed, and covers sessions from before chats were recorded.
// The record format follows Gemini CLI's open source (packages/core: storage, projectRegistry,
// chatRecordingService and geminiChat), checked November 26, 2026. It isn't installed on this Mac.
import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { ImportScope, ChatOccurrence } from "./session";
import { z } from "zod";
import { isWithin, occurrenceId, type ScanDeps, type ScanResult } from "./claude-code";
import { extractLinks } from "./extract";
import { sessionFiles } from "./vscode-copilot";

/** Gemini CLI's own rule: GEMINI_CLI_HOME if set and not empty, else the home folder. */

/** Where Gemini CLI keeps its state, below its home: the usual folder, and the one it uses inside macOS's sandbox. */
const STATE = [".gemini", join(".cache", ".gemini")];
const HASHED = /^[0-9a-f]{64}$/;
/** Folders hashed while looking for older releases' project folders; a bound, not a guess. */
const MAX_FOLDERS = 20_000;

/** Gemini CLI appends the files you @-mention after this line; everything after it is theirs, not yours. */
const REFERENCED_FILES = "--- Content from referenced files ---";
/** Context Gemini CLI or a hook adds to your turn, inside a turn's text. */
const ADDED_BLOCK = /<(hook_context|system_note)>[\s\S]*?<\/\1>/g;
/** Turns Gemini CLI sends as you: the session's setup, the editor's state, directory lists and loop warnings. */
const INJECTED = /^\s*(<session_context>|This is the Gemini CLI\. We are setting up the context for our chat\.|Here is the user's editor context|Here is a summary of changes in the user's editor context|System: Potential loop detected|- \*\*Workspace Directories:\*\*)/;

const Message = z.object({
  id: z.string(),
  timestamp: z.string(),
  type: z.string(),
  content: z.unknown(),
  /** What you typed, before Gemini CLI expanded @-mentions and added context. Set only when it differs. */
  displayContent: z.unknown().optional(),
});
type Message = z.infer<typeof Message>;
const Meta = z.object({ sessionId: z.string().optional(), kind: z.string().optional() });
const Whole = z.object({ sessionId: z.string().optional(), kind: z.string().optional(), messages: z.array(z.unknown()) });
const Assign = z.object({ sessionId: z.string().optional(), kind: z.string().optional(), messages: z.array(z.unknown()).optional() });
const Update = z.object({ id: z.string(), content: z.unknown().optional() });
const Patch = z.object({
  id: z.string().optional(),
  content: z.unknown().optional(),
  updates: z.array(Update).optional(),
  removeIds: z.array(z.string()).optional(),
  orderIds: z.array(z.string()).optional(),
});
const Part = z.object({ text: z.string().optional(), functionResponse: z.unknown().optional() });
const LogEntry = z.object({ sessionId: z.string(), messageId: z.number(), timestamp: z.string(), type: z.string(), message: z.string() });

/**
 * The last turn read, by its time and then its place in the list, as the VS Code reader keeps it.
 * Size and mtime are set once a file is fully read. A session file also keeps its session's id, so
 * logs.json can skip that session without rereading the file.
 */
const Cursor = z.object({ at: z.number(), index: z.number().int(), size: z.number().optional(), mtimeMs: z.number().optional(), sessionId: z.string().optional() });
type Cursor = z.infer<typeof Cursor>;
const START: Cursor = { at: -1, index: -1 };

interface Session {
  sessionId?: string;
  kind?: string;
  messages: Message[];
}

function isRecord(value: unknown): value is { [key: string]: unknown } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseMessages(raw: unknown[], result: Pick<ScanResult, "unrecognized">): Message[] {
  return raw.flatMap((item) => {
    const message = Message.safeParse(item);
    if (message.success) return [message.data];
    result.unrecognized += 1;
    return [];
  });
}

/**
 * Replays an append log the way Gemini CLI loads one: a metadata line, message lines (a repeated id
 * replaces the earlier message in place), `$set` metadata, `$rewindTo` (drops that message and
 * everything after it), and `$patch` (new content, removals, reordering). Messages are kept in a
 * Map by id and metadata is parsed into known fields, so no key from the file is written onto an
 * object. A last line without a newline is still being written.
 */
export function replaySession(text: string, result: ScanResult): Session {
  /** Counted only once the file turns out to be a log; a file that isn't one is counted as unreadable instead. */
  const skipped = { unrecognized: 0 };
  /** Only these known fields are written, whatever keys a line holds. */
  const meta: { found: boolean; sessionId?: string; kind?: string } = { found: false };
  const merge = (next: z.infer<typeof Meta>) => {
    meta.found = true;
    if (next.sessionId !== undefined) meta.sessionId = next.sessionId;
    if (next.kind !== undefined) meta.kind = next.kind;
  };
  const messages = new Map<string, Message>();
  const reset = (raw: unknown[]) => {
    messages.clear();
    for (const message of parseMessages(raw, skipped)) messages.set(message.id, message);
  };
  const replace = (id: string, content: unknown) => {
    const message = messages.get(id);
    if (message && content !== undefined) messages.set(id, { ...message, content });
  };
  for (const line of text.split("\n").slice(0, -1)) {
    if (!line.trim()) continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      skipped.unrecognized += 1;
      continue;
    }
    if (!isRecord(record)) {
      skipped.unrecognized += 1;
    } else if (typeof record.$rewindTo === "string") {
      const ids = [...messages.keys()];
      const from = ids.indexOf(record.$rewindTo);
      if (from < 0) messages.clear();
      else for (const id of ids.slice(from)) messages.delete(id);
    } else if ("$patch" in record) {
      const patch = Patch.safeParse(record.$patch);
      if (!patch.success) {
        skipped.unrecognized += 1;
        continue;
      }
      if (patch.data.id) replace(patch.data.id, patch.data.content);
      for (const update of patch.data.updates ?? []) replace(update.id, update.content);
      for (const id of patch.data.removeIds ?? []) messages.delete(id);
      for (const id of patch.data.orderIds ?? []) {
        const message = messages.get(id);
        if (!message) continue;
        messages.delete(id);
        messages.set(id, message);
      }
    } else if ("$set" in record) {
      const set = Assign.safeParse(record.$set);
      if (!set.success) {
        skipped.unrecognized += 1;
        continue;
      }
      merge(set.data);
      if (set.data.messages) reset(set.data.messages);
    } else if (typeof record.id === "string") {
      const message = Message.safeParse(record);
      if (message.success) messages.set(message.data.id, message.data);
      else skipped.unrecognized += 1;
    } else if (typeof record.sessionId === "string" && typeof record.projectHash === "string") {
      merge(Meta.parse(record));
    } else {
      skipped.unrecognized += 1;
    }
  }
  /** Gemini CLI reads a whole-file record in a .jsonl too, when it finds no metadata line. */
  if (!meta.found) return wholeRecord(text, result);
  result.unrecognized += skipped.unrecognized;
  return { sessionId: meta.sessionId, kind: meta.kind, messages: [...messages.values()] };
}

function wholeRecord(text: string, result: ScanResult): Session {
  const record = Whole.parse(JSON.parse(text));
  return { sessionId: record.sessionId, kind: record.kind, messages: parseMessages(record.messages, result) };
}

/** A message's parts: a string, one part, or a list of either. */
function partsOf(content: unknown): z.infer<typeof Part>[] {
  const list = Array.isArray(content) ? content : [content];
  return list.flatMap((item) => {
    if (typeof item === "string") return [{ text: item }];
    const part = Part.safeParse(item);
    return part.success ? [part.data] : [];
  });
}

/** What you typed in a turn: its text, without the files you referenced or the context added to it. */
export function typedText(message: Message): string {
  if (message.type !== "user") return "";
  const parts = partsOf(message.displayContent ?? message.content);
  /** Gemini CLI records a tool's result as a user turn; it's the tool's, not yours. */
  if (parts.some((part) => part.functionResponse !== undefined)) return "";
  const texts: string[] = [];
  for (const part of parts) {
    if (part.text === undefined) continue;
    const cut = part.text.indexOf(REFERENCED_FILES);
    const text = (cut < 0 ? part.text : part.text.slice(0, cut)).replace(ADDED_BLOCK, "");
    if (!INJECTED.test(text)) texts.push(text);
    if (cut >= 0) break;
  }
  return texts.join("\n\n").trim();
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Older releases name a project's folder with the SHA-256 of its path, which can't be reversed, so
 * this hashes the directory and the folders below it until every such folder is found. Hidden
 * folders, node_modules and links aren't followed.
 */
async function hashedFolders(dir: string, wanted: ReadonlySet<string>): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const queue = [dir];
  for (let i = 0; i < queue.length && found.size < wanted.size; i++) {
    const folder = queue[i];
    if (folder === undefined) break;
    const hash = sha256(folder);
    if (wanted.has(hash)) found.set(hash, folder);
    for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
      if (queue.length >= MAX_FOLDERS) break;
      if (entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules") queue.push(join(folder, entry.name));
    }
  }
  return found;
}

/** Paths to short names from projects.json, read into a Map so no key from the file lands on an object. */
async function registry(state: string): Promise<Map<string, string>> {
  const raw = await readFile(join(state, "projects.json"), "utf8").catch(() => null);
  const byName = new Map<string, string>();
  if (raw === null) return byName;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return byName;
  }
  const projects = isRecord(parsed) ? parsed.projects : null;
  if (!isRecord(projects)) return byName;
  for (const [path, name] of Object.entries(projects)) if (typeof name === "string" && !byName.has(name)) byName.set(name, path);
  return byName;
}

/** Each project folder's path: its .project_root file, else projects.json, else a matching hash. */
async function projectPaths(state: string, names: string[], dir: string): Promise<Map<string, string>> {
  const paths = new Map<string, string>();
  for (const name of names) {
    /** A file written by hand or another tool may end in a newline, which is never part of the path. */
    const marker = (await readFile(join(state, "tmp", name, ".project_root"), "utf8").catch(() => null))?.trim();
    if (marker) paths.set(name, marker);
  }
  for (const [name, path] of await registry(state)) if (!paths.has(name) && names.includes(name)) paths.set(name, path);
  const hashed = new Set(names.filter((name) => HASHED.test(name) && !paths.has(name)));
  if (hashed.size) for (const [name, path] of await hashedFolders(dir, hashed)) paths.set(name, path);
  return paths;
}

export async function scanGeminiCli(scope: ImportScope, deps: ScanDeps): Promise<ScanResult> {
  const result: ScanResult = { captured: 0, unreadable: 0, unrecognized: 0 };
  for (const state of STATE.map((folder) => join(deps.root, folder))) {
    const names = (await readdir(join(state, "tmp")).catch(() => [])).sort();
    if (!names.length) continue;
    const paths = await projectPaths(state, names, scope.dir);
    for (const name of names) {
      const cwd = paths.get(name);
      if (!cwd || !isWithin(scope.dir, cwd)) continue;
      if (!deps.current()) return result;
      const project = join(state, "tmp", name);
      const chats = join(project, "chats");
      /** Sessions whose chat file this read, so logs.json doesn't add their turns a second time. */
      const recorded = new Set<string>();
      for (const [stem, file] of await sessionFiles(chats)) {
        if (!deps.current()) return result;
        try {
          result.captured += await scanSession(scope, join(chats, stem), stem, file, cwd, recorded, deps, result);
        } catch {
          result.unreadable += 1;
        }
      }
      if (!deps.current()) return result;
      try {
        result.captured += await scanLog(scope, join(project, "logs.json"), cwd, recorded, deps, result);
      } catch {
        result.unreadable += 1;
      }
    }
  }
  return result;
}

interface Turn {
  id: string;
  sessionId: string;
  at: number;
  words: string;
}

/** Records one turn's links and returns how many. */
async function record(scope: ImportScope, turn: Turn, cwd: string, deps: ScanDeps): Promise<number> {
  const found: { url: string; occurrence: ChatOccurrence }[] = extractLinks(turn.words).map((link) => ({
    url: link.url,
    occurrence: {
      id: occurrenceId("gemini-cli", turn.sessionId, turn.id, link.url),
      connector: "gemini-cli",
      scopeId: scope.id,
      sessionId: turn.sessionId,
      messageId: turn.id,
      at: new Date(turn.at).toISOString(),
      cwd,
      excerpt: link.excerpt,
      yourWords: link.yourWords,
      visibility: "private",
    },
  }));
  for (const { url, occurrence } of found) await deps.record(url, occurrence);
  return found.length;
}

function savedCursor(scope: ImportScope, key: string, deps: ScanDeps): Cursor {
  const saved = Cursor.safeParse(JSON.parse(deps.cursors.get(scope.id, key) ?? "null"));
  return saved.success ? saved.data : { ...START };
}

async function scanSession(scope: ImportScope, key: string, stem: string, file: string, cwd: string, recorded: Set<string>, deps: ScanDeps, result: ScanResult): Promise<number> {
  const info = await stat(file);
  let cursor = savedCursor(scope, key, deps);
  if (cursor.size === info.size && cursor.mtimeMs === info.mtimeMs) {
    if (cursor.sessionId) recorded.add(cursor.sessionId);
    return 0;
  }
  const text = await readFile(file, "utf8");
  const session = file.endsWith(".jsonl") ? replaySession(text, result) : wholeRecord(text, result);
  const sessionId = session.sessionId ?? stem;
  recorded.add(sessionId);
  let captured = 0;
  /** A subagent's prompts come from the agent that started it. */
  const messages = session.kind === "subagent" ? [] : session.messages;
  for (const [index, message] of messages.entries()) {
    const parsed = Date.parse(message.timestamp);
    const at = Number.isNaN(parsed) ? info.mtimeMs : parsed;
    if (at < cursor.at || (at === cursor.at && index <= cursor.index)) continue;
    if (!deps.current()) return captured;
    captured += await record(scope, { id: message.id, sessionId, at, words: typedText(message) }, cwd, deps);
    cursor = { at, index, sessionId };
    deps.cursors.set(scope.id, key, JSON.stringify(cursor));
  }
  deps.cursors.set(scope.id, key, JSON.stringify({ ...cursor, size: info.size, mtimeMs: info.mtimeMs, sessionId }));
  return captured;
}

/** logs.json is the prompt history: what you typed, as you typed it, in every session in the folder. */
async function scanLog(scope: ImportScope, file: string, cwd: string, recorded: Set<string>, deps: ScanDeps, result: ScanResult): Promise<number> {
  const info = await stat(file).catch(() => null);
  if (!info) return 0;
  let cursor = savedCursor(scope, file, deps);
  if (cursor.size === info.size && cursor.mtimeMs === info.mtimeMs) return 0;
  const entries = z.array(z.unknown()).parse(JSON.parse(await readFile(file, "utf8")));
  let captured = 0;
  for (const [index, raw] of entries.entries()) {
    const parsed = LogEntry.safeParse(raw);
    if (!parsed.success) {
      result.unrecognized += 1;
      continue;
    }
    const entry = parsed.data;
    const time = Date.parse(entry.timestamp);
    const at = Number.isNaN(time) ? info.mtimeMs : time;
    if (at < cursor.at || (at === cursor.at && index <= cursor.index)) continue;
    if (!deps.current()) return captured;
    const words = entry.type === "user" && !recorded.has(entry.sessionId) ? entry.message : "";
    captured += await record(scope, { id: `log-${entry.messageId}`, sessionId: entry.sessionId, at, words }, cwd, deps);
    cursor = { at, index };
    deps.cursors.set(scope.id, file, JSON.stringify(cursor));
  }
  deps.cursors.set(scope.id, file, JSON.stringify({ ...cursor, size: info.size, mtimeMs: info.mtimeMs }));
  return captured;
}
