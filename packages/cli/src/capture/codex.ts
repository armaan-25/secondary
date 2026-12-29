// Reads Codex sessions for a directory you import. Codex writes one JSONL file per session
// under sessions/YYYY/MM/DD and compresses older ones to .jsonl.zst, so a session is tracked by
// its name and by each record's ordinal, never by file identity.
import { createReadStream } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createZstdDecompress } from "node:zlib";
import type { ImportScope, ChatOccurrence } from "./session";
import { z } from "zod";
import { isWithin, occurrenceId, rehome, type ScanDeps, type ScanResult } from "./claude-code";
import { extractLinks } from "./extract";

const CHUNK = 1024 * 1024;
const MAX_LINE = 16 * 1024 * 1024;
/** Older sessions have no block labels; their injected blocks start with a tag or the AGENTS.md heading. */
const INJECTED_BLOCK = /^\s*(<[A-Za-z_][\w-]*>|# AGENTS\.md)/;

const Cursor = z.object({
  ordinal: z.number().int(),
  sessionId: z.string().nullable(),
  cwd: z.string().nullable(),
  skip: z.boolean(),
  ino: z.string().optional(),
  offset: z.number().int().optional(),
  size: z.number().int().optional(),
  mtimeMs: z.number().optional(),
});
type Cursor = z.infer<typeof Cursor>;
const START: Cursor = { ordinal: -1, sessionId: null, cwd: null, skip: false };


const Line = z.object({ ordinal: z.number().int(), timestamp: z.string(), type: z.string(), payload: z.unknown() });
const Meta = z.object({
  id: z.string().optional(),
  session_id: z.string().optional(),
  cwd: z.string(),
  parent_thread_id: z.string().nullable().optional(),
  source: z.unknown().optional(),
});
const UserMessage = z.object({
  type: z.literal("message"),
  role: z.literal("user"),
  id: z.string().optional(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  internal_chat_message_metadata_passthrough: z.object({ content_item_kinds: z.array(z.unknown()) }).optional(),
});

function isSubagent(meta: z.infer<typeof Meta>): boolean {
  const source = meta.source;
  return Boolean(meta.parent_thread_id) || (typeof source === "object" && source !== null && "subagent" in source);
}

/** Text you typed: blocks labelled user.text, or in older sessions, blocks that aren't injected. */
function typedText(message: z.infer<typeof UserMessage>): string {
  const kinds = message.internal_chat_message_metadata_passthrough?.content_item_kinds;
  return message.content
    .flatMap((block, i) => {
      if (block.type !== "input_text" || !block.text) return [];
      if (kinds) return kinds[i] === "user.text" ? [block.text] : [];
      return INJECTED_BLOCK.test(block.text) ? [] : [block.text];
    })
    .join("\n\n")
    .trim();
}

interface Found {
  url: string;
  occurrence: ChatOccurrence;
}

/** Applies one record to the cursor and returns any links it holds. */
function step(raw: string, cursor: Cursor, scope: ImportScope, result: ScanResult): Found[] {
  if (cursor.skip || !raw.trim()) return [];
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    result.unrecognized += 1;
    return [];
  }
  const line = Line.safeParse(json);
  if (!line.success) {
    result.unrecognized += 1;
    return [];
  }
  if (line.data.ordinal <= cursor.ordinal) return [];
  cursor.ordinal = line.data.ordinal;
  if (line.data.type === "session_meta") {
    /** Resumed and forked sessions repeat other sessions' records; the file's own comes first. */
    if (cursor.sessionId !== null) return [];
    const meta = Meta.safeParse(line.data.payload);
    if (!meta.success) return [];
    cursor.cwd = rehome(meta.data.cwd);
    cursor.sessionId = meta.data.id ?? meta.data.session_id ?? null;
    cursor.skip = isSubagent(meta.data) || !isWithin(scope.dir, rehome(meta.data.cwd));
    /** For a skipped session, remember only that it was skipped. */
    if (cursor.skip) {
      cursor.cwd = null;
      cursor.sessionId = null;
    }
    return [];
  }
  if (cursor.skip || !cursor.cwd || !cursor.sessionId || line.data.type !== "response_item") return [];
  const message = UserMessage.safeParse(line.data.payload);
  if (!message.success) return [];
  const at = line.data.timestamp;
  const text = typedText(message.data);
  const sessionId = cursor.sessionId;
  const cwd = cursor.cwd;
  /** Older sessions have no message id; a record's ordinal is just as stable, even after compression. */
  const messageId = message.data.id ?? `ordinal-${line.data.ordinal}`;
  return extractLinks(text).map((link) => ({
    url: link.url,
    occurrence: {
      id: occurrenceId("codex", sessionId, messageId, link.url),
      connector: "codex",
      scopeId: scope.id,
      sessionId,
      messageId,
      at,
      cwd,
      excerpt: link.excerpt,
      yourWords: link.yourWords,
      visibility: "private",
    },
  }));
}

/** One session per name; while Codex is compressing one, the plain file is the complete copy. */
async function sessions(root: string): Promise<Map<string, string>> {
  const names = await readdir(root, { recursive: true }).catch(() => []);
  const byKey = new Map<string, string>();
  for (const name of names.map(String).sort()) {
    const key = name.endsWith(".jsonl.zst") ? name.slice(0, -4) : name.endsWith(".jsonl") ? name : null;
    if (!key) continue;
    if (!byKey.has(key) || name.endsWith(".jsonl")) byKey.set(key, join(root, name));
  }
  return byKey;
}

export async function scanCodex(scope: ImportScope, deps: ScanDeps): Promise<ScanResult> {
  const result: ScanResult = { captured: 0, unreadable: 0, unrecognized: 0 };
  for (const [key, file] of await sessions(deps.root)) {
    if (!deps.current()) return result;
    const saved = Cursor.safeParse(JSON.parse(deps.cursors.get(scope.id, key) ?? "null"));
    const cursor: Cursor = saved.success ? saved.data : { ...START };
    if (cursor.skip) continue;
    try {
      result.captured += file.endsWith(".zst")
        ? await readCompressed(scope, key, file, cursor, deps, result)
        : await readPlain(scope, key, file, cursor, deps, result);
    } catch {
      result.unreadable += 1;
    }
  }
  return result;
}

async function commit(found: Found[], scope: ImportScope, key: string, cursor: Cursor, deps: ScanDeps): Promise<number> {
  for (const { url, occurrence } of found) await deps.record(url, occurrence);
  const kept: Cursor = cursor.skip ? { ordinal: cursor.ordinal, skip: true, sessionId: null, cwd: null } : cursor;
  deps.cursors.set(scope.id, key, JSON.stringify(kept));
  return found.length;
}

/** Reads only bytes after the saved offset; a last line without a newline waits for the next scan. */
async function readPlain(scope: ImportScope, key: string, file: string, cursor: Cursor, deps: ScanDeps, result: ScanResult): Promise<number> {
  const info = await stat(file, { bigint: true });
  const ino = String(info.ino);
  const size = Number(info.size);
  let position = cursor.ino === ino && (cursor.offset ?? 0) <= size ? (cursor.offset ?? 0) : 0;
  if (position === size && cursor.ino === ino) return 0;
  const handle = await open(file, "r");
  let captured = 0;
  let carry = Buffer.alloc(0);
  try {
    while (position < size) {
      /** Until the session's folder is known, read small pieces so an out-of-scope session costs little. */
      const piece = cursor.sessionId === null ? 64 * 1024 : CHUNK;
      const buffer = Buffer.allocUnsafe(Math.min(piece, size - position));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (!bytesRead) break;
      position += bytesRead;
      const data = carry.length ? Buffer.concat([carry, buffer.subarray(0, bytesRead)]) : buffer.subarray(0, bytesRead);
      const last = data.lastIndexOf(0x0a);
      if (last < 0) {
        carry = Buffer.from(data);
        if (carry.length > MAX_LINE) throw new Error("line too long");
        continue;
      }
      carry = Buffer.from(data.subarray(last + 1));
      if (!deps.current()) break;
      const found = data.subarray(0, last).toString("utf8").split("\n").flatMap((line) => step(line, cursor, scope, result));
      cursor.ino = ino;
      cursor.offset = position - carry.length;
      captured += await commit(found, scope, key, cursor, deps);
      if (cursor.skip) break;
    }
  } finally {
    await handle.close();
  }
  return captured;
}

/** Compressed sessions are finished, so each is read once, from the first unseen ordinal. */
async function readCompressed(scope: ImportScope, key: string, file: string, cursor: Cursor, deps: ScanDeps, result: ScanResult): Promise<number> {
  const info = await stat(file);
  if (cursor.size === info.size && cursor.mtimeMs === info.mtimeMs) return 0;
  const input = createReadStream(file);
  const decompress = createZstdDecompress();
  const lines = createInterface({ input: decompress, crlfDelay: Number.POSITIVE_INFINITY });
  let failure: unknown = null;
  const fail = (error: unknown) => {
    failure = error;
    lines.close();
  };
  input.on("error", fail);
  decompress.on("error", fail);
  input.pipe(decompress);
  const found: Found[] = [];
  try {
    for await (const line of lines) {
      found.push(...step(line, cursor, scope, result));
      if (cursor.skip || !deps.current()) break;
    }
  } finally {
    lines.close();
    input.destroy();
    decompress.destroy();
  }
  if (failure) throw failure;
  if (!deps.current()) return 0;
  cursor.size = info.size;
  cursor.mtimeMs = info.mtimeMs;
  delete cursor.ino;
  delete cursor.offset;
  return commit(found, scope, key, cursor, deps);
}
