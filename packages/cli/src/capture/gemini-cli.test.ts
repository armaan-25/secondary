import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImportScope, ChatOccurrence } from "./session";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryCursors } from "./cursors";
import { scanGeminiCli } from "./gemini-cli";

/**
 * Invented sessions, words and links only, in Gemini CLI's layouts: a project folder named by a
 * short name with .project_root (newer) or by a SHA-256 of its path (older), and a session as an
 * append log (.jsonl, newer) or one record (.json, older).
 */
let base = "";
let home = "";
let project = "";
let saved: { url: string; occurrence: ChatOccurrence }[] = [];
let cursors = memoryCursors();
let clock = 0;

const scope = (): ImportScope => ({ id: "scope-1", connector: "gemini-cli", dir: project });
const keep = async (url: string, occurrence: ChatOccurrence) => void saved.push({ url, occurrence });
const scan = (current = () => true) => scanGeminiCli(scope(), { root: home, cursors, current, record: keep });
const urls = () => saved.map((s) => s.url);

const stamp = () => new Date(++clock).toISOString();
const meta = (sessionId = "sess-1", extra: object = {}) => ({ sessionId, projectHash: "hash", startTime: stamp(), lastUpdated: stamp(), kind: "main", ...extra });
const user = (id: string, content: unknown, extra: object = {}) => ({ id, timestamp: stamp(), type: "user", content, ...extra });
const answer = (id: string, text: string) => ({ id, timestamp: stamp(), type: "gemini", content: text, toolCalls: [{ id: "t1", name: "web_fetch", args: { url: "https://example.com/tool-arg" }, result: [{ functionResponse: { response: { output: "https://example.com/tool-output" } } }], status: "success", timestamp: stamp() }] });
const log = (...records: object[]) => records.map((record) => `${JSON.stringify(record)}\n`).join("");

/** A project's folder in tmp/, named and marked the way newer releases do; returns its chats folder. */
function folder(name: string, path: string | null = project, state = ".gemini"): string {
  const dir = join(home, state, "tmp", name);
  mkdirSync(join(dir, "chats"), { recursive: true });
  if (path !== null) writeFileSync(join(dir, ".project_root"), path);
  return join(dir, "chats");
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "secondary-gemini-")));
  home = join(base, "home");
  project = join(base, "work", "meadow");
  mkdirSync(project, { recursive: true });
  saved = [];
  cursors = memoryCursors();
  clock = Date.parse("2026-11-20T10:00:00.000Z");
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("scanGeminiCli", () => {
  it("records each link you typed, with your words, the session and the project's folder", async () => {
    const chats = folder("meadow");
    writeFileSync(join(chats, "session-2026-11-20T10-00-abc.jsonl"), log(meta(), user("u1", [{ text: "this layout is what I want https://example.com/layout thanks" }])));
    await scan();
    expect(urls()).toEqual(["https://example.com/layout"]);
    expect(saved[0]?.occurrence).toMatchObject({
      connector: "gemini-cli",
      sessionId: "sess-1",
      messageId: "u1",
      cwd: project,
      at: new Date(clock).toISOString(),
      yourWords: "this layout is what I want thanks",
      visibility: "private",
    });
  });

  it("reads a project marker that ends in a newline", async () => {
    const chats = folder("meadow", `${project}\n`);
    writeFileSync(join(chats, "session-2026-11-20T10-00-abc.jsonl"), log(meta(), user("u1", [{ text: "marked https://example.com/marked" }])));
    await scan();
    expect(saved.map((s) => [s.url, s.occurrence.cwd])).toEqual([["https://example.com/marked", project]]);
  });

  it("skips answers, tool results, files you referenced and the context Gemini CLI adds", async () => {
    const chats = folder("meadow");
    writeFileSync(
      join(chats, "session-1.jsonl"),
      log(
        meta(),
        user("u1", [{ text: "typed https://example.com/typed" }, { text: "\n--- Content from referenced files ---" }, { text: "\nContent from @notes.md:\n" }, { text: "https://example.com/referenced" }]),
        answer("g1", "try https://example.com/assistant"),
        user("u2", [{ functionResponse: { name: "web_fetch", response: { output: "https://example.com/function-response" } } }]),
        user("u3", [{ text: "<session_context>\nThis is the Gemini CLI. We are setting up the context for our chat. https://example.com/setup\n</session_context>" }]),
        user("u4", [{ text: "Here is the user's editor context as a JSON object. https://example.com/editor" }]),
        user("u5", [{ text: "System: Potential loop detected. https://example.com/loop" }]),
        user("u6", [{ text: "mine https://example.com/mine <hook_context>https://example.com/hook</hook_context>" }, { text: "<system_note>https://example.com/note</system_note>" }]),
        user("u7", "old style https://example.com/old-style\n--- Content from referenced files ---\nhttps://example.com/old-referenced"),
        user("u8", [{ text: "expanded https://example.com/expanded" }], { displayContent: [{ text: "as typed https://example.com/as-typed" }] }),
        { id: "i1", timestamp: stamp(), type: "info", content: "https://example.com/info" },
      ),
    );
    await scan();
    expect(urls()).toEqual(["https://example.com/typed", "https://example.com/mine", "https://example.com/old-style", "https://example.com/as-typed"]);
  });

  it("skips subagent sessions, whether marked or kept below chats/", async () => {
    const chats = folder("meadow");
    writeFileSync(join(chats, "session-1.jsonl"), log(meta("sess-sub", { kind: "subagent" }), user("u1", "dispatched https://example.com/marked")));
    mkdirSync(join(chats, "sess-parent"));
    writeFileSync(join(chats, "sess-parent", "sub-1.jsonl"), log(meta("sub-1"), user("u2", "dispatched https://example.com/nested")));
    await scan();
    expect(urls()).toEqual([]);
  });

  it("replays the log: a rewind, a patch, a removal and a metadata change", async () => {
    const chats = folder("meadow");
    writeFileSync(
      join(chats, "session-1.jsonl"),
      log(
        meta(),
        user("u1", "one https://example.com/1"),
        user("u2", "rewound https://example.com/rewound"),
        { $rewindTo: "u2" },
        user("u3", "before patch https://example.com/unpatched"),
        { $patch: { id: "u3", content: "patched https://example.com/patched" } },
        user("u4", "removed https://example.com/removed"),
        { $patch: { removeIds: ["u4"] } },
        { $set: { sessionId: "sess-renamed", lastUpdated: stamp() } },
      ),
    );
    await scan();
    expect(saved.map((s) => [s.url, s.occurrence.sessionId])).toEqual([
      ["https://example.com/1", "sess-renamed"],
      ["https://example.com/patched", "sess-renamed"],
    ]);
  });

  it("reads an older release's session: one record, in a folder named by its path's hash", async () => {
    const hash = createHash("sha256").update(project).digest("hex");
    const chats = folder(hash, null);
    writeFileSync(join(chats, "session-1.json"), JSON.stringify({ ...meta("sess-old"), messages: [user("u1", "older https://example.com/older")] }));
    const below = join(project, "app");
    mkdirSync(below);
    writeFileSync(join(folder(createHash("sha256").update(below).digest("hex"), null), "session-2.json"), JSON.stringify({ ...meta("sess-below"), messages: [user("u2", "below https://example.com/below")] }));
    await scan();
    expect(urls().sort()).toEqual(["https://example.com/below", "https://example.com/older"]);
  });

  it("only reads projects in the directory or below it, found by marker, projects.json or hash", async () => {
    writeFileSync(join(folder("meadow-old", `${project}-old`), "session-1.jsonl"), log(meta("a"), user("u1", "elsewhere https://example.com/old")));
    writeFileSync(join(folder("far", "/elsewhere/private"), "session-1.jsonl"), log(meta("b"), user("u2", "far https://example.com/far")));
    writeFileSync(join(folder(createHash("sha256").update("/elsewhere/hashed").digest("hex"), null), "session-1.json"), JSON.stringify({ ...meta("c"), messages: [user("u3", "hashed https://example.com/hashed-far")] }));
    writeFileSync(join(folder("app", null), "session-1.jsonl"), log(meta("d"), user("u4", "registered https://example.com/registered")));
    writeFileSync(join(home, ".gemini", "projects.json"), JSON.stringify({ projects: { [join(project, "app")]: "app" } }));
    writeFileSync(join(folder("sandboxed", join(project, "box"), join(".cache", ".gemini")), "session-1.jsonl"), log(meta("e"), user("u5", "sandboxed https://example.com/sandboxed")));
    await scan();
    expect(urls()).toEqual(["https://example.com/registered", "https://example.com/sandboxed"]);
  });

  it("reads logs.json for sessions with no chat file, and not twice for ones with one", async () => {
    const chats = folder("meadow");
    writeFileSync(join(chats, "session-1.jsonl"), log(meta("sess-1"), user("u1", "recorded https://example.com/recorded")));
    const entry = (sessionId: string, messageId: number, message: string) => ({ sessionId, messageId, timestamp: stamp(), type: "user", message });
    writeFileSync(join(chats, "..", "logs.json"), JSON.stringify([entry("sess-1", 0, "recorded https://example.com/recorded"), entry("sess-early", 0, "early https://example.com/early")]));
    await scan();
    expect(saved.map((s) => [s.url, s.occurrence.sessionId, s.occurrence.messageId])).toEqual([
      ["https://example.com/recorded", "sess-1", "u1"],
      ["https://example.com/early", "sess-early", "log-0"],
    ]);
    expect((await scan()).captured).toBe(0);
  });

  it("adds nothing on a rerun, reads a turn added since, and waits for a line to finish", async () => {
    const file = join(folder("meadow"), "session-1.jsonl");
    writeFileSync(file, log(meta(), user("u1", "one https://example.com/1")));
    expect((await scan()).captured).toBe(1);
    expect((await scan()).captured).toBe(0);
    appendFileSync(file, log(user("u2", "two https://example.com/2")).slice(0, -1));
    expect((await scan()).captured).toBe(0);
    appendFileSync(file, "\n");
    expect((await scan()).captured).toBe(1);
    expect(urls()).toEqual(["https://example.com/1", "https://example.com/2"]);
  });

  it("picks up where a stopped scan left off, with nothing twice", async () => {
    writeFileSync(join(folder("meadow"), "session-1.jsonl"), log(meta(), ...[1, 2, 3].map((n) => user(`u${n}`, `turn https://example.com/${n}`))));
    await scan(() => saved.length === 0);
    expect(urls()).toEqual(["https://example.com/1"]);
    await scan();
    expect(urls()).toEqual(["https://example.com/1", "https://example.com/2", "https://example.com/3"]);
  });

  it("reads a session saved in both formats once, from the log", async () => {
    const chats = folder("meadow");
    writeFileSync(join(chats, "session-1.json"), JSON.stringify({ ...meta(), messages: [user("u1", "old copy https://example.com/1")] }));
    writeFileSync(join(chats, "session-1.jsonl"), log(meta(), user("u1", "log copy https://example.com/1")));
    await scan();
    expect(saved.map((s) => s.occurrence.yourWords)).toEqual(["log copy"]);
  });

  it("keeps no trace of projects outside the scope", async () => {
    writeFileSync(join(folder("far", "/elsewhere/private-project"), "session-1.jsonl"), log(meta(), user("u1", "far https://example.com/far")));
    await scan();
    expect(cursors.dump()).toEqual({});
  });

  it("counts a session it can't read and a turn it doesn't recognize, and keeps going", async () => {
    const chats = folder("meadow");
    writeFileSync(join(chats, "broken.jsonl"), "{not json\n");
    writeFileSync(join(chats, "session-1.jsonl"), log(meta(), { id: "u0", type: "user" }, user("u1", "fine https://example.com/fine")));
    const result = await scan();
    expect(result).toMatchObject({ unreadable: 1, unrecognized: 1 });
    expect(urls()).toEqual(["https://example.com/fine"]);
  });

  it("writes no key from a file onto an object, and the app's objects stay as they were", async () => {
    const chats = folder("meadow");
    writeFileSync(
      join(chats, "session-1.jsonl"),
      `${JSON.stringify(meta())}\n{"$set":{"__proto__":{"polluted":true},"sessionId":"sess-1"}}\n{"id":"__proto__","timestamp":"${stamp()}","type":"user","content":"proto https://example.com/proto"}\n`,
    );
    writeFileSync(join(home, ".gemini", "projects.json"), '{"projects":{"__proto__":"polluted"}}');
    await scan();
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
    expect(urls()).toEqual(["https://example.com/proto"]);
  });
});
