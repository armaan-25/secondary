import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImportScope, ChatOccurrence } from "./session";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryCursors } from "./cursors";
import { scanOpenCode } from "./opencode";

/**
 * Invented sessions, words and links only, in OpenCode's two SQLite layouts: 2.x (session_v2 and
 * session_message, as on this Mac) and the current 1.x release (session, message and part).
 */
const V2 = `
  CREATE TABLE session_v2 (id text PRIMARY KEY, project_id text NOT NULL, parent_id text, slug text NOT NULL, directory text NOT NULL, path text, title text, version text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL);
  CREATE TABLE session_message (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
  CREATE TABLE session_part (message_id text NOT NULL, session_id text NOT NULL, ordinal integer NOT NULL, type text NOT NULL, call_id text, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL, PRIMARY KEY (message_id, ordinal));`;
const V1 = `
  CREATE TABLE session (id text PRIMARY KEY, project_id text NOT NULL, parent_id text, slug text NOT NULL, directory text NOT NULL, title text NOT NULL, version text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL);
  CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
  CREATE TABLE part (id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);`;

let base = "";
let root = "";
let project = "";
let saved: { url: string; occurrence: ChatOccurrence }[] = [];
let cursors = memoryCursors();
let open: DatabaseSync[] = [];
let clock = 0;
let seq = 0;

const scope = (): ImportScope => ({ id: "scope-1", connector: "opencode", dir: project });
const keep = async (url: string, occurrence: ChatOccurrence) => void saved.push({ url, occurrence });
const scan = (current = () => true) => scanOpenCode(scope(), { root, cursors, current, record: keep });
const urls = () => saved.map((s) => s.url);

function database(schema: string, name = "opencode.db"): DatabaseSync {
  const db = new DatabaseSync(join(root, name));
  db.exec(schema);
  open.push(db);
  return db;
}

function sessionV2(db: DatabaseSync, id: string, directory = project, parent: string | null = null) {
  db.prepare("INSERT INTO session_v2 VALUES (?, 'prj', ?, 'slug', ?, '', 'title', '2.2.7', ?, ?)").run(id, parent, directory, clock, clock);
}
function turnV2(db: DatabaseSync, session: string, id: string, type: string, data: object, at = ++clock) {
  db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)").run(id, session, type, ++seq, at, at, JSON.stringify({ ...data, time: { created: at } }));
}
const typedV2 = (db: DatabaseSync, session: string, id: string, text: string, at?: number) => turnV2(db, session, id, "user", { text, metadata: {} }, at);

function sessionV1(db: DatabaseSync, id: string, directory = project, parent: string | null = null) {
  db.prepare("INSERT INTO session VALUES (?, 'prj', ?, 'slug', ?, 'title', '1.19.6', ?, ?)").run(id, parent, directory, clock, clock);
}
function messageV1(db: DatabaseSync, session: string, id: string, role: string, parts: object[], at = ++clock) {
  db.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run(id, session, at, at, JSON.stringify({ role, time: { created: at }, agent: "build" }));
  parts.forEach((part, i) => db.prepare("INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)").run(`prt_${id}_${i}`, id, session, at, at, JSON.stringify(part)));
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "secondary-opencode-")));
  root = join(base, "opencode");
  mkdirSync(root);
  project = join(base, "work", "meadow");
  saved = [];
  cursors = memoryCursors();
  open = [];
  clock = Date.parse("2026-11-20T10:00:00.000Z");
  seq = 0;
});
afterEach(() => {
  for (const db of open) if (db.isOpen) db.close();
  rmSync(base, { recursive: true, force: true });
});

describe("scanOpenCode", () => {
  it("records each link you typed, with your words, the session and its folder", async () => {
    const db = database(V2);
    sessionV2(db, "ses_1");
    typedV2(db, "ses_1", "msg_1", "this layout is what I want https://example.com/layout thanks");
    await scan();
    expect(urls()).toEqual(["https://example.com/layout"]);
    expect(saved[0]?.occurrence).toMatchObject({
      connector: "opencode",
      sessionId: "ses_1",
      messageId: "msg_1",
      cwd: project,
      at: new Date(clock).toISOString(),
      yourWords: "this layout is what I want thanks",
      visibility: "private",
    });
  });

  it("skips answers, tool output, OpenCode's own notes and subagent sessions", async () => {
    const db = database(V2);
    sessionV2(db, "ses_1");
    typedV2(db, "ses_1", "msg_1", "typed https://example.com/typed [Attachment unavailable after migration: https://example.com/attached (text/html)]");
    turnV2(db, "ses_1", "msg_2", "assistant", { agent: "build", content: [{ type: "text", text: "try https://example.com/assistant" }] });
    db.prepare("INSERT INTO session_part VALUES ('msg_2', 'ses_1', 0, 'tool', 'c1', 0, 0, ?)").run(JSON.stringify({ output: "https://example.com/tool" }));
    turnV2(db, "ses_1", "msg_3", "synthetic", { text: "read https://example.com/synthetic" });
    turnV2(db, "ses_1", "msg_4", "system", { text: "https://example.com/system" });
    sessionV2(db, "ses_child", project, "ses_1");
    typedV2(db, "ses_child", "msg_5", "dispatched https://example.com/subagent");
    await scan();
    expect(urls()).toEqual(["https://example.com/typed"]);
  });

  it("reads the current release's messages and parts, skipping synthetic, ignored and compaction text", async () => {
    const db = database(V1);
    sessionV1(db, "ses_1");
    messageV1(db, "ses_1", "msg_1", "user", [
      { type: "text", text: "typed https://example.com/typed" },
      { type: "text", text: "note https://example.com/synthetic", synthetic: true },
      { type: "text", text: "hidden https://example.com/ignored", ignored: true },
      { type: "file", url: "https://example.com/file", mime: "text/html" },
    ]);
    messageV1(db, "ses_1", "msg_2", "assistant", [{ type: "text", text: "https://example.com/assistant" }, { type: "tool", state: { output: "https://example.com/tool" } }]);
    messageV1(db, "ses_1", "msg_3", "user", [{ type: "compaction", auto: true }, { type: "text", text: "summarize https://example.com/compaction" }]);
    sessionV1(db, "ses_child", project, "ses_1");
    messageV1(db, "ses_child", "msg_4", "user", [{ type: "text", text: "task https://example.com/subagent" }]);
    await scan();
    expect(saved.map((s) => [s.url, s.occurrence.messageId])).toEqual([["https://example.com/typed", "msg_1"]]);
  });

  it("only reads sessions started in the directory or below it", async () => {
    const db = database(V2);
    sessionV2(db, "ses_old", `${project}-old`);
    typedV2(db, "ses_old", "msg_1", "elsewhere https://example.com/old");
    sessionV2(db, "ses_app", join(project, "app"));
    typedV2(db, "ses_app", "msg_2", "below https://example.com/below");
    sessionV2(db, "ses_far", "/elsewhere/private");
    typedV2(db, "ses_far", "msg_3", "far https://example.com/far");
    await scan();
    expect(urls()).toEqual(["https://example.com/below"]);
  });

  it("adds nothing on a rerun, and reads a turn added since", async () => {
    const db = database(V2);
    sessionV2(db, "ses_1");
    typedV2(db, "ses_1", "msg_1", "one https://example.com/1");
    expect((await scan()).captured).toBe(1);
    expect((await scan()).captured).toBe(0);
    typedV2(db, "ses_1", "msg_2", "two https://example.com/2");
    expect((await scan()).captured).toBe(1);
    expect(urls()).toEqual(["https://example.com/1", "https://example.com/2"]);
  });

  it("picks up where a stopped scan left off, with nothing twice", async () => {
    const db = database(V2);
    sessionV2(db, "ses_1");
    for (const n of [1, 2, 3]) typedV2(db, "ses_1", `msg_${n}`, `turn https://example.com/${n}`);
    await scan(() => saved.length === 0);
    expect(urls()).toEqual(["https://example.com/1"]);
    await scan();
    expect(urls()).toEqual(["https://example.com/1", "https://example.com/2", "https://example.com/3"]);
  });

  it("adds nothing once OpenCode 2 has migrated a session it already read", async () => {
    const at = Date.parse("2026-11-01T09:00:00.000Z");
    const before = database(V1);
    sessionV1(before, "ses_1");
    messageV1(before, "ses_1", "msg_1", "user", [{ type: "text", text: "one https://example.com/1" }], at);
    await scan();
    before.close();
    rmSync(join(root, "opencode.db"));
    /** The migration keeps each message's id and time. */
    const after = database(V2);
    sessionV2(after, "ses_1");
    typedV2(after, "ses_1", "msg_1", "one https://example.com/1", at);
    expect((await scan()).captured).toBe(0);
    expect(saved).toHaveLength(1);
  });

  it("reads every channel's database and reports one it can't open", async () => {
    const released = database(V2);
    sessionV2(released, "ses_1");
    typedV2(released, "ses_1", "msg_1", "released https://example.com/released");
    const local = database(V2, "opencode-local.db");
    sessionV2(local, "ses_2");
    typedV2(local, "ses_2", "msg_2", "source build https://example.com/local");
    writeFileSync(join(root, "opencode-broken.db"), "not a database");
    writeFileSync(join(root, "opencode.db-wal"), "");
    const result = await scan();
    expect(result.unreadable).toBe(1);
    expect(urls().sort()).toEqual(["https://example.com/local", "https://example.com/released"]);
  });

  it("keeps no trace of sessions outside the scope", async () => {
    const db = database(V2);
    sessionV2(db, "ses_far", "/elsewhere/private-project");
    typedV2(db, "ses_far", "msg_1", "far https://example.com/far");
    await scan();
    expect(cursors.dump()).toEqual({});
  });

  it("counts a turn it can't parse and keeps going", async () => {
    const db = database(V2);
    sessionV2(db, "ses_1");
    db.prepare("INSERT INTO session_message VALUES ('msg_0', 'ses_1', 'user', 0, 1, 1, '{broken')").run();
    typedV2(db, "ses_1", "msg_1", "fine https://example.com/fine");
    const result = await scan();
    expect(result.unrecognized).toBe(1);
    expect(urls()).toEqual(["https://example.com/fine"]);
  });
});
