import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ImportScope, ChatOccurrence } from "./session";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scanCursor } from "./cursor";
import { memoryCursors } from "./cursors";

/**
 * Invented chats, words and links only, in Cursor's layouts: a window's allComposers list (2.6 and
 * earlier), and a global header naming each chat's workspace, as an item or as table rows (3.0 on).
 * Bubbles are rows listed by fullConversationHeadersOnly, rows with no list, or inline.
 */
const TABLE = "(key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)";

let base = "";
let root = "";
let user = "";
let project = "";
let saved: { url: string; occurrence: ChatOccurrence }[] = [];
let cursors = memoryCursors();
let open: DatabaseSync[] = [];
let clock = 0;

const scope = (): ImportScope => ({ id: "scope-1", connector: "cursor", dir: project });
const keep = async (url: string, occurrence: ChatOccurrence) => void saved.push({ url, occurrence });
const scan = (current = () => true) => scanCursor(scope(), { root, cursors, current, record: keep });
const urls = () => saved.map((s) => s.url);

function database(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE ItemTable ${TABLE}; CREATE TABLE cursorDiskKV ${TABLE};`);
  open.push(db);
  return db;
}
const put = (db: DatabaseSync, table: string, key: string, value: object) => db.prepare(`INSERT INTO ${table} VALUES (?, ?)`).run(key, JSON.stringify(value));

/** A window opened on a folder, with the chats its allComposers lists. */
function window(id: string, workspace: object, composers: object[] | null = null): DatabaseSync {
  const dir = join(user, "workspaceStorage", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "workspace.json"), JSON.stringify(workspace));
  const db = database(join(dir, "state.vscdb"));
  if (composers) put(db, "ItemTable", "composer.composerData", { allComposers: composers, selectedComposerIds: [] });
  return db;
}
const opened = (path: string) => ({ folder: pathToFileURL(path).href });
const fileUri = (path: string) => ({ $mid: 1, fsPath: path, external: pathToFileURL(path).href, path, scheme: "file" });

const bubble = (id: string, type: number, text: string, extra: object = {}) => ({ _v: 3, type, bubbleId: id, text, richText: "{}", createdAt: new Date(++clock).toISOString(), ...extra });
/** A chat in the global database, its bubbles as rows listed in order. */
function chat(global: DatabaseSync, id: string, bubbles: ReturnType<typeof bubble>[], extra: object = {}) {
  put(global, "cursorDiskKV", `composerData:${id}`, { _v: 10, composerId: id, createdAt: clock, fullConversationHeadersOnly: bubbles.map((b) => ({ bubbleId: b.bubbleId, type: b.type })), conversationMap: {}, ...extra });
  for (const b of bubbles) put(global, "cursorDiskKV", `bubbleId:${id}:${b.bubbleId}`, b);
}

let global: DatabaseSync;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "secondary-cursor-")));
  root = join(base, "Application Support");
  user = join(root, "Cursor", "User");
  mkdirSync(join(user, "globalStorage"), { recursive: true });
  project = join(base, "work", "meadow");
  saved = [];
  cursors = memoryCursors();
  open = [];
  clock = Date.parse("2026-11-20T10:00:00.000Z");
  global = database(join(user, "globalStorage", "state.vscdb"));
});
afterEach(() => {
  for (const db of open) if (db.isOpen) db.close();
  rmSync(base, { recursive: true, force: true });
});

describe("scanCursor", () => {
  it("records each link you typed, with your words, the chat and the window's folder", async () => {
    window("w1", opened(project), [{ composerId: "c1", name: "Layout" }]);
    chat(global, "c1", [bubble("b1", 1, "this layout is what I want https://example.com/layout thanks")]);
    await scan();
    expect(urls()).toEqual(["https://example.com/layout"]);
    expect(saved[0]?.occurrence).toMatchObject({
      connector: "cursor",
      sessionId: "c1",
      messageId: "b1",
      cwd: project,
      at: new Date(clock).toISOString(),
      yourWords: "this layout is what I want thanks",
      visibility: "private",
    });
  });

  it("skips Cursor's answers, tool and thinking bubbles, and subagent chats", async () => {
    window("w1", opened(project), [{ composerId: "c1" }, { composerId: "c-sub", isSubagent: true }, { composerId: "c-sub2" }]);
    chat(global, "c1", [
      bubble("b1", 1, "typed https://example.com/typed", { context: { selectedDocs: [{ url: "https://example.com/attached" }] } }),
      bubble("b2", 2, "try https://example.com/assistant"),
      bubble("b3", 2, "", { capabilityType: 15, toolFormerData: { result: "https://example.com/tool" } }),
      bubble("b4", 1, "thinking https://example.com/thinking", { capabilityType: 30 }),
    ]);
    chat(global, "c-sub", [bubble("s1", 1, "dispatched https://example.com/subagent")]);
    chat(global, "c-sub2", [bubble("s2", 1, "dispatched https://example.com/subagent-data")], { isSubagent: true });
    await scan();
    expect(urls()).toEqual(["https://example.com/typed"]);
  });

  it("finds a chat's folder from the global headers Cursor 3 keeps, as an item or as table rows", async () => {
    window("w-rows", opened(join(project, "rows")));
    put(global, "ItemTable", "composer.composerHeaders", {
      allComposers: [
        { composerId: "c-item", workspaceIdentifier: { id: "w-item", uri: fileUri(join(project, "app")) } },
        { composerId: "c-ephemeral", workspaceIdentifier: { id: "1775744516184" } },
        { composerId: "c-remote", workspaceIdentifier: { id: "w-remote", uri: { scheme: "vscode-remote", path: project } } },
      ],
    });
    global.exec("CREATE TABLE composerHeaders (composerId TEXT PRIMARY KEY, workspaceId TEXT, createdAt INTEGER, lastUpdatedAt INTEGER, isArchived INTEGER, isSubagent INTEGER, value TEXT)");
    const row = global.prepare("INSERT INTO composerHeaders VALUES (?, ?, 0, 0, 0, ?, ?)");
    row.run("c-row", "w-rows", 0, JSON.stringify({ name: "by id" }));
    row.run("c-row-sub", "w-rows", 1, JSON.stringify({ name: "subagent" }));
    for (const id of ["c-item", "c-ephemeral", "c-remote", "c-row", "c-row-sub"]) chat(global, id, [bubble(`${id}-b`, 1, `see https://example.com/${id}`)]);
    await scan();
    expect(saved.map((s) => [s.url, s.occurrence.cwd])).toEqual([
      ["https://example.com/c-item", join(project, "app")],
      ["https://example.com/c-row", join(project, "rows")],
    ]);
  });

  it("reads newer chats with no bubble list in time order, and the oldest chats' inline bubbles", async () => {
    window("w1", opened(project), [{ composerId: "c-old", conversation: [{ type: 1, bubbleId: "o1", text: "oldest https://example.com/oldest" }] }, { composerId: "c-new" }, { composerId: "c-v2" }]);
    put(global, "cursorDiskKV", "composerData:c-new", { _v: 18, composerId: "c-new", fullConversationHeadersOnly: [], headerLog: [] });
    const second = bubble("z-first-by-key", 1, "second https://example.com/second");
    const first = { ...bubble("a-later-by-key", 1, "first https://example.com/first"), createdAt: new Date(clock - 10).toISOString() };
    for (const b of [second, first]) put(global, "cursorDiskKV", `bubbleId:c-new:${b.bubbleId}`, b);
    put(global, "cursorDiskKV", "composerData:c-v2", { _v: 2, composerId: "c-v2", conversation: [bubble("v1", 1, "inline https://example.com/inline"), bubble("v2", 2, "https://example.com/inline-answer")] });
    await scan();
    expect(urls()).toEqual(["https://example.com/first", "https://example.com/second", "https://example.com/oldest", "https://example.com/inline"]);
  });

  it("only reads chats in windows opened on the directory or below it", async () => {
    const write = (id: string, workspace: object, url: string) => {
      window(`w-${id}`, workspace, [{ composerId: id }]);
      chat(global, id, [bubble(`${id}-b`, 1, `see ${url}`)]);
    };
    write("c-old", opened(`${project}-old`), "https://example.com/old");
    write("c-below", opened(join(project, "app")), "https://example.com/below");
    write("c-multi", { workspace: pathToFileURL(join(project, "meadow.code-workspace")).href }, "https://example.com/multi-root");
    write("c-remote", { folder: `vscode-remote://ssh-remote+box${project}` }, "https://example.com/remote");
    write("c-far", opened("/elsewhere/private"), "https://example.com/far");
    await scan();
    expect(urls()).toEqual(["https://example.com/below"]);
  });

  it("adds nothing on a rerun, and reads a bubble added since", async () => {
    window("w1", opened(project), [{ composerId: "c1" }]);
    const one = bubble("b1", 1, "one https://example.com/1");
    chat(global, "c1", [one]);
    expect((await scan()).captured).toBe(1);
    expect((await scan()).captured).toBe(0);
    chat(global, "c1", [one, bubble("b2", 2, "answer https://example.com/answer"), bubble("b3", 1, "two https://example.com/2")]);
    expect((await scan()).captured).toBe(1);
    expect(urls()).toEqual(["https://example.com/1", "https://example.com/2"]);
  });

  it("picks up where a stopped scan left off, with nothing twice", async () => {
    window("w1", opened(project), [{ composerId: "c1" }]);
    chat(global, "c1", [1, 2, 3].map((n) => bubble(`b${n}`, 1, `bubble https://example.com/${n}`)));
    await scan(() => saved.length === 0);
    expect(urls()).toEqual(["https://example.com/1"]);
    await scan();
    expect(urls()).toEqual(["https://example.com/1", "https://example.com/2", "https://example.com/3"]);
  });

  it("keeps no trace of chats outside the scope", async () => {
    window("w1", opened("/elsewhere/private-project"), [{ composerId: "c1" }]);
    chat(global, "c1", [bubble("b1", 1, "far https://example.com/far")]);
    await scan();
    expect(cursors.dump()).toEqual({});
  });

  it("counts a window it can't read and a bubble it doesn't recognize, and keeps going", async () => {
    const broken = join(user, "workspaceStorage", "w-broken");
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, "workspace.json"), JSON.stringify(opened(project)));
    writeFileSync(join(broken, "state.vscdb"), "not a database");
    window("w1", opened(project), [{ composerId: "c1" }]);
    chat(global, "c1", [bubble("b1", 1, "fine https://example.com/fine")]);
    put(global, "cursorDiskKV", "composerData:c1", { composerId: "c1", fullConversationHeadersOnly: [{ bubbleId: "b0", type: 1 }, { bubbleId: "b1", type: 1 }] });
    global.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)").run("bubbleId:c1:b0", "{not json");
    const result = await scan();
    expect(result).toMatchObject({ unreadable: 1, unrecognized: 1 });
    expect(urls()).toEqual(["https://example.com/fine"]);
  });

  it("counts a global database it can't read, and still reads the chats a window holds inline", async () => {
    global.close();
    writeFileSync(join(user, "globalStorage", "state.vscdb"), "not a database");
    window("w1", opened(project), [{ composerId: "c1", conversation: [{ type: 1, bubbleId: "o1", text: "inline https://example.com/inline" }] }]);
    expect(await scan()).toMatchObject({ unreadable: 1, captured: 1 });
    expect(urls()).toEqual(["https://example.com/inline"]);
  });

  it("writes no key from a file onto an object, and the app's objects stay as they were", async () => {
    window("w1", opened(project));
    global.prepare("INSERT INTO ItemTable VALUES (?, ?)").run(
      "composer.composerHeaders",
      `{"allComposers":[{"composerId":"__proto__","__proto__":{"polluted":true},"workspaceIdentifier":{"id":"w1","uri":${JSON.stringify(fileUri(project))}}}]}`,
    );
    chat(global, "__proto__", [bubble("b1", 1, "proto https://example.com/proto")]);
    await scan();
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
    expect(urls()).toEqual(["https://example.com/proto"]);
  });

  it("reads the stored value whether Cursor wrote it as text or as bytes", async () => {
    window("w1", opened(project), [{ composerId: "c1" }]);
    put(global, "cursorDiskKV", "composerData:c1", { composerId: "c1", fullConversationHeadersOnly: [{ bubbleId: "b1", type: 1 }] });
    global.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)").run("bubbleId:c1:b1", Buffer.from(JSON.stringify(bubble("b1", 1, "bytes https://example.com/bytes"))));
    await scan();
    expect(urls()).toEqual(["https://example.com/bytes"]);
  });
});
