// Reads VS Code's chat sessions (GitHub Copilot Chat) for a directory you import. VS Code keeps a
// window's sessions in User/workspaceStorage/<id>/chatSessions, and that folder's workspace.json
// names the folder the window had open. Before 1.109 a session is one JSON file; since then it is
// an append log (.jsonl) of edits to the same object, which this replays the way VS Code does.
// Empty windows (globalStorage/emptyWindowChatSessions) and multi-root workspaces have no single
// folder, so they never match a directory.
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ImportScope, ChatOccurrence } from "./session";
import { z } from "zod";
import { isWithin, occurrenceId, type ScanDeps, type ScanResult } from "./claude-code";
import { extractLinks } from "./extract";

/** VS Code's own rule: VSCODE_APPDATA if set, else the Mac's Application Support. */

const EDITIONS = ["Code", "Code - Insiders"];

const WorkspaceFile = z.object({ folder: z.string().optional() });
const SessionData = z.object({ sessionId: z.string().optional(), creationDate: z.number().optional(), requests: z.array(z.unknown()) });
const Request = z.object({
  requestId: z.string(),
  /** A string in the oldest sessions; since then the parsed request, whose text is what you typed. */
  message: z.union([z.string(), z.object({ text: z.string() })]),
  timestamp: z.number().optional(),
  isSystemInitiated: z.boolean().optional(),
  hiddenFromTranscript: z.boolean().optional(),
  requestHiddenFromTranscript: z.boolean().optional(),
  requestSource: z.string().optional(),
});
type Request = z.infer<typeof Request>;

const Path = z.array(z.union([z.string(), z.number()]));
const Entry = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal(0), v: z.unknown() }),
  z.object({ kind: z.literal(1), k: Path, v: z.unknown() }),
  z.object({ kind: z.literal(2), k: Path, v: z.array(z.unknown()).optional(), i: z.number().int().optional() }),
  z.object({ kind: z.literal(3), k: Path }),
]);

/**
 * The last request read, ordered by its time and then its place in the list, so a request added
 * after you undo earlier ones still counts as new. Size and mtime are set once a file is fully read.
 */
const Cursor = z.object({ at: z.number(), index: z.number().int(), size: z.number().optional(), mtimeMs: z.number().optional() });
type Cursor = z.infer<typeof Cursor>;
const START: Cursor = { at: -1, index: -1 };

function isRecord(value: unknown): value is Record<string | number, unknown> {
  return typeof value === "object" && value !== null;
}

/** Replays an append log: an initial object, then sets, array pushes (cut at `i` first) and deletes. */
export function replayLog(text: string): unknown {
  let state: unknown;
  let started = false;
  /** A last line without a newline is still being written. */
  const lines = text.split("\n").slice(0, -1);
  for (const line of lines) {
    if (!line.trim()) continue;
    const entry = Entry.parse(JSON.parse(line));
    if (entry.kind === 0) {
      state = entry.v;
      started = true;
      continue;
    }
    if (!started) throw new Error("log has no initial entry");
    /** A path through an object's prototype would write onto every object in the app. */
    if (entry.k.some((step) => step === "__proto__" || step === "constructor" || step === "prototype")) throw new Error("log names a path that isn't data");
    const key = entry.k.at(-1);
    if (key === undefined) continue;
    let parent: unknown = state;
    for (const step of entry.k.slice(0, -1)) parent = isRecord(parent) ? parent[step] : undefined;
    if (!isRecord(parent)) throw new Error("log names a path that isn't there");
    if (entry.kind === 1) parent[key] = entry.v;
    else if (entry.kind === 3) parent[key] = undefined;
    else {
      const current: unknown = parent[key];
      const list: unknown[] = Array.isArray(current) ? current : [];
      if (entry.i !== undefined) list.length = entry.i;
      if (entry.v) list.push(...entry.v);
      parent[key] = list;
    }
  }
  if (!started) throw new Error("log has no initial entry");
  return state;
}

/** Requests VS Code or an extension sent on its own, or hid from the chat, aren't yours. */
function typedByYou(request: Request): boolean {
  return !request.isSystemInitiated && !request.hiddenFromTranscript && !request.requestHiddenFromTranscript && !request.requestSource;
}

/** The folder a window had open, from its workspace.json. Cursor, a VS Code fork, writes the same file. */
export async function folderOf(workspace: string): Promise<string | null> {
  const raw = await readFile(join(workspace, "workspace.json"), "utf8").catch(() => null);
  if (raw === null) return null;
  const parsed = WorkspaceFile.safeParse(JSON.parse(raw));
  const folder = parsed.success ? parsed.data.folder : undefined;
  /** Remote folders (vscode-remote://) aren't on this Mac. */
  return folder?.startsWith("file://") ? fileURLToPath(folder) : null;
}

/** One file per session; VS Code reads the log when both exist, and so does Gemini CLI, which migrates a .json session to .jsonl. */
export async function sessionFiles(folder: string): Promise<Map<string, string>> {
  const names = (await readdir(folder).catch(() => [])).sort();
  const byStem = new Map<string, string>();
  for (const name of names) {
    const stem = name.endsWith(".jsonl") ? name.slice(0, -6) : name.endsWith(".json") ? name.slice(0, -5) : null;
    if (stem && (!byStem.has(stem) || name.endsWith(".jsonl"))) byStem.set(stem, join(folder, name));
  }
  return byStem;
}

export async function scanVscodeCopilot(scope: ImportScope, deps: ScanDeps): Promise<ScanResult> {
  const result: ScanResult = { captured: 0, unreadable: 0, unrecognized: 0 };
  for (const edition of EDITIONS) {
    const storage = join(deps.root, edition, "User", "workspaceStorage");
    for (const id of (await readdir(storage).catch(() => [])).sort()) {
      if (!deps.current()) return result;
      let cwd: string | null;
      try {
        cwd = await folderOf(join(storage, id));
      } catch {
        result.unreadable += 1;
        continue;
      }
      if (!cwd || !isWithin(scope.dir, cwd)) continue;
      const chats = join(storage, id, "chatSessions");
      for (const [stem, file] of await sessionFiles(chats)) {
        if (!deps.current()) return result;
        try {
          result.captured += await scanSession(scope, join(chats, stem), stem, file, cwd, deps, result);
        } catch {
          result.unreadable += 1;
        }
      }
    }
  }
  return result;
}

async function scanSession(scope: ImportScope, key: string, stem: string, file: string, cwd: string, deps: ScanDeps, result: ScanResult): Promise<number> {
  const info = await stat(file);
  const saved = Cursor.safeParse(JSON.parse(deps.cursors.get(scope.id, key) ?? "null"));
  let cursor: Cursor = saved.success ? saved.data : { ...START };
  if (cursor.size === info.size && cursor.mtimeMs === info.mtimeMs) return 0;
  const text = await readFile(file, "utf8");
  const session = SessionData.parse(file.endsWith(".jsonl") ? replayLog(text) : JSON.parse(text));
  const sessionId = session.sessionId ?? stem;
  let captured = 0;
  for (const [index, raw] of session.requests.entries()) {
    const parsed = Request.safeParse(raw);
    if (!parsed.success) {
      result.unrecognized += 1;
      continue;
    }
    const request = parsed.data;
    const at = request.timestamp ?? session.creationDate ?? info.mtimeMs;
    if (at < cursor.at || (at === cursor.at && index <= cursor.index)) continue;
    if (!deps.current()) return captured;
    const words = typeof request.message === "string" ? request.message : request.message.text;
    const found: { url: string; occurrence: ChatOccurrence }[] = (typedByYou(request) ? extractLinks(words) : []).map((link) => ({
      url: link.url,
      occurrence: {
        id: occurrenceId("vscode-copilot", sessionId, request.requestId, link.url),
        connector: "vscode-copilot",
        scopeId: scope.id,
        sessionId,
        messageId: request.requestId,
        at: new Date(at).toISOString(),
        cwd,
        excerpt: link.excerpt,
        yourWords: link.yourWords,
        visibility: "private",
      },
    }));
    for (const { url, occurrence } of found) await deps.record(url, occurrence);
    captured += found.length;
    cursor = { at, index };
    deps.cursors.set(scope.id, key, JSON.stringify(cursor));
  }
  deps.cursors.set(scope.id, key, JSON.stringify({ ...cursor, size: info.size, mtimeMs: info.mtimeMs }));
  return captured;
}
