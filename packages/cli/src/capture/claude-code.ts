// Reads Claude Code's transcripts for a directory you import. Ported from the prototype's
// runtime/capture/claude-code.ts. The record format is undocumented; these checks match records
// inspected on this Mac.
import { createHash } from "node:crypto";
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ImportScope, ChatOccurrence } from "./session";
import { existsSync } from "node:fs";
import { z } from "zod";
import type { Cursors } from "./cursors";
import { extractLinks } from "./extract";

export interface HumanMessage {
  uuid: string;
  sessionId: string;
  timestamp: string;
  cwd: string;
  text: string;
}

export interface ScanDeps {
  root: string;
  cursors: Cursors;
  /** Turns false when the import is stopped or paused; the scan stops before its next write. */
  current: () => boolean;
  record: (url: string, occurrence: ChatOccurrence) => Promise<void>;
}

export interface ScanResult {
  captured: number;
  unreadable: number;
  /** Lines that weren't a record this reader understands, such as after a format change. */
  unrecognized: number;
}

const CHUNK = 1024 * 1024;
const MAX_LINE = 8 * 1024 * 1024;
const NEWLINE = 0x0a;
const INJECTED_BLOCK = /^\s*<(ide_[a-z_]+|browser_instruction|system-reminder|command-[a-z-]+|local-command-[a-z-]+)>/;


/** Claude Code names a project's folder after its path with every other character turned into "-". */
export function encodeProjectPath(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

export function occurrenceId(connector: string, session: string, message: string, url: string): string {
  return createHash("sha256").update([connector, session, message, url].join("|")).digest("hex");
}

/**
 * A folder under a home folder that no longer exists, as after moving to a new Mac with a different
 * user name, read as the same path under the current home. Anything else stays as it is.
 */
export function rehome(cwd: string, home = homedir(), exists: (path: string) => boolean = existsSync): string {
  const match = /^\/Users\/([^/]+)(\/.*)?$/.exec(cwd);
  if (!match || cwd === home || cwd.startsWith(`${home}/`)) return cwd;
  const [, user = "", rest = ""] = match;
  return exists(`/Users/${user}`) ? cwd : `${home}${rest}`;
}

export function isWithin(dir: string, cwd: string): boolean {
  return cwd === dir || cwd.startsWith(`${dir.replace(/\/+$/, "")}/`);
}

const Block = z.object({ type: z.string(), text: z.string().optional() });
const Record = z.object({
  type: z.literal("user"),
  uuid: z.string(),
  sessionId: z.string(),
  timestamp: z.string(),
  cwd: z.string().optional(),
  origin: z.object({ kind: z.literal("human") }),
  isMeta: z.boolean().optional(),
  isSidechain: z.boolean().optional(),
  isCompactSummary: z.boolean().optional(),
  message: z.object({ content: z.union([z.string(), z.array(Block)]) }),
});

/** Only messages you typed. Tool results, notices, meta records, summaries and subagent threads are skipped. */
export function parseHumanMessage(line: string): HumanMessage | null {
  if (!line.includes('"human"')) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof raw === "object" && raw !== null && "toolUseResult" in raw) return null;
  const parsed = Record.safeParse(raw);
  if (!parsed.success) return null;
  const r = parsed.data;
  if (r.isMeta || r.isSidechain || r.isCompactSummary) return null;
  const blocks =
    typeof r.message.content === "string"
      ? [r.message.content]
      : r.message.content.flatMap((b) => (b.type === "text" && b.text ? [b.text] : []));
  const text = blocks
    .filter((t) => !INJECTED_BLOCK.test(t))
    .map((t) => t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").replace(/<\/?pasted_content[^>]*>/g, ""))
    .join("\n\n")
    .trim();
  return text ? { uuid: r.uuid, sessionId: r.sessionId, timestamp: r.timestamp, cwd: rehome(r.cwd ?? ""), text } : null;
}

function occurrencesFrom(msg: HumanMessage, scope: ImportScope): { url: string; occurrence: ChatOccurrence }[] {
  if (!isWithin(scope.dir, msg.cwd)) return [];
  return extractLinks(msg.text).map((link) => ({
    url: link.url,
    occurrence: {
      id: occurrenceId("claude-code", msg.sessionId, msg.uuid, link.url),
      connector: "claude-code",
      scopeId: scope.id,
      sessionId: msg.sessionId,
      messageId: msg.uuid,
      at: msg.timestamp,
      cwd: msg.cwd,
      excerpt: link.excerpt,
      yourWords: link.yourWords,
      visibility: "private",
    },
  }));
}

/** A folder for the directory itself, and one per directory below it. The cwd check settles look-alikes. */
async function scopeFolders(root: string, dir: string): Promise<string[]> {
  const prefix = encodeProjectPath(dir);
  const names = await readdir(root).catch(() => []);
  return names.filter((n) => n === prefix || n.startsWith(`${prefix}-`)).sort().map((n) => join(root, n));
}

const Position = z.object({ ino: z.string(), offset: z.number().int().nonnegative() });

export async function scanClaudeCode(scope: ImportScope, deps: ScanDeps): Promise<ScanResult> {
  const result: ScanResult = { captured: 0, unreadable: 0, unrecognized: 0 };
  for (const folder of await scopeFolders(deps.root, scope.dir)) {
    const files = (await readdir(folder).catch(() => [])).filter((n) => n.endsWith(".jsonl")).sort();
    for (const name of files) {
      if (!deps.current()) return result;
      try {
        result.captured += await scanFile(scope, join(folder, name), deps, result);
      } catch {
        result.unreadable += 1;
      }
    }
  }
  return result;
}

function recognized(line: string): boolean {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";
  } catch {
    return false;
  }
}

/**
 * Reads only bytes after the saved position, in bounded chunks. A last line without a newline is
 * still being written, so the position stops before it. A replaced or shorter file is reread.
 */
async function scanFile(scope: ImportScope, file: string, deps: ScanDeps, result: ScanResult): Promise<number> {
  const info = await stat(file, { bigint: true });
  const ino = String(info.ino);
  const size = Number(info.size);
  const saved = Position.safeParse(JSON.parse(deps.cursors.get(scope.id, file) ?? "null"));
  let position = saved.success && saved.data.ino === ino && saved.data.offset <= size ? saved.data.offset : 0;
  if (position === size) return 0;
  const handle = await open(file, "r");
  let captured = 0;
  let carry = Buffer.alloc(0);
  let skipping = false;
  try {
    while (position < size) {
      const buffer = Buffer.allocUnsafe(Math.min(CHUNK, size - position));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (!bytesRead) break;
      position += bytesRead;
      let data = carry.length ? Buffer.concat([carry, buffer.subarray(0, bytesRead)]) : buffer.subarray(0, bytesRead);
      if (skipping) {
        const end = data.indexOf(NEWLINE);
        if (end < 0) {
          carry = Buffer.alloc(0);
          continue;
        }
        data = data.subarray(end + 1);
        skipping = false;
      }
      const last = data.lastIndexOf(NEWLINE);
      if (last < 0) {
        carry = Buffer.from(data);
        if (carry.length > MAX_LINE) {
          carry = Buffer.alloc(0);
          skipping = true;
        }
        continue;
      }
      carry = Buffer.from(data.subarray(last + 1));
      if (!deps.current()) break;
      const found = data
        .subarray(0, last)
        .toString("utf8")
        .split("\n")
        .flatMap((line) => {
          if (!line.trim()) return [];
          if (!recognized(line)) {
            result.unrecognized += 1;
            return [];
          }
          const msg = parseHumanMessage(line);
          return msg ? occurrencesFrom(msg, scope) : [];
        });
      for (const { url, occurrence } of found) await deps.record(url, occurrence);
      captured += found.length;
      deps.cursors.set(scope.id, file, JSON.stringify({ ino, offset: position - carry.length }));
      await new Promise((resolve) => setImmediate(resolve));
    }
  } finally {
    await handle.close();
  }
  return captured;
}
