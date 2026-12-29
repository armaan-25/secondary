import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import type { ImportScope, ChatOccurrence } from "./session";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scanCodex } from "./codex";
import { memoryCursors } from "./cursors";

/** Invented sessions only, in the two shapes seen on this Mac: with and without block labels. */
let root = "";
let project = "";
let day = "";
let saved: { url: string; occurrence: ChatOccurrence }[] = [];
let cursors = memoryCursors();
let ordinal = 0;
const now = () => new Date().toISOString();

const record = (type: string, payload: object, at = now()) => `${JSON.stringify({ ordinal: ++ordinal, timestamp: at, type, payload })}\n`;
const meta = (over: object = {}) => record("session_meta", { id: "sess-1", cwd: project, source: "vscode", ...over });
const labelled = (id: string, blocks: [kind: string, text: string][], at?: string) =>
  record(
    "response_item",
    {
      type: "message",
      role: "user",
      id,
      content: blocks.map(([, text]) => ({ type: "input_text", text })),
      internal_chat_message_metadata_passthrough: { content_item_kinds: blocks.map(([kind]) => kind) },
    },
    at,
  );
const unlabelled = (id: string, texts: string[]) =>
  record("response_item", { type: "message", role: "user", id, content: texts.map((text) => ({ type: "input_text", text })) });
const assistant = (text: string) => record("response_item", { type: "message", role: "assistant", id: "a", content: [{ type: "output_text", text }] });

const scope = (): ImportScope => ({ id: "scope-1", connector: "codex", dir: project });
const scan = () =>
  scanCodex(scope(), { root, cursors, current: () => true, record: async (url, occurrence) => void saved.push({ url, occurrence }) });
const file = (name = "rollout-2026-11-25T10-00-00-0001.jsonl") => join(day, name);

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "secondary-codex-")));
  project = join(root, "work", "meadow");
  mkdirSync(project, { recursive: true });
  day = join(root, "sessions", "2026", "11", "25");
  mkdirSync(day, { recursive: true });
  root = join(root, "sessions");
  saved = [];
  cursors = memoryCursors();
  ordinal = 0;
});
afterEach(() => rmSync(join(root, ".."), { recursive: true, force: true }));

describe("scanCodex", () => {
  it("records links from typed blocks and skips injected ones", async () => {
    writeFileSync(
      file(),
      meta() +
        labelled("m1", [
          ["agents_md.instructions", "# AGENTS.md see https://example.com/agents"],
          ["environments.environment_context", "<environment_context>https://example.com/env</environment_context>"],
          ["user.text", "this layout is what I want https://example.com/layout"],
        ]) +
        assistant("try https://example.com/assistant"),
    );
    await scan();
    expect(saved.map((s) => s.url)).toEqual(["https://example.com/layout"]);
    expect(saved[0]?.occurrence).toMatchObject({ connector: "codex", sessionId: "sess-1", messageId: "m1", cwd: project, yourWords: "this layout is what I want" });
  });

  it("reads older sessions that have no labels", async () => {
    writeFileSync(file(), meta() + unlabelled("m1", ["<environment_context>https://example.com/env</environment_context>", "# AGENTS.md https://example.com/agents", "old style https://example.com/old-style"]));
    await scan();
    expect(saved.map((s) => s.url)).toEqual(["https://example.com/old-style"]);
  });

  it("skips subagent and review sessions", async () => {
    writeFileSync(file("rollout-a.jsonl"), meta({ parent_thread_id: "p", source: { subagent: { other: "guardian" } } }) + labelled("m1", [["user.text", "x https://example.com/sub"]]));
    writeFileSync(file("rollout-b.jsonl"), meta({ source: { subagent: "subagent" } }) + labelled("m2", [["user.text", "x https://example.com/sub2"]]));
    await scan();
    expect(saved).toEqual([]);
  });

  it("only reads sessions started in the directory or below it", async () => {
    writeFileSync(file("rollout-a.jsonl"), meta({ cwd: `${project}-old` }) + labelled("m1", [["user.text", "x https://example.com/elsewhere"]]));
    writeFileSync(file("rollout-b.jsonl"), meta({ cwd: join(project, "app") }) + labelled("m2", [["user.text", "x https://example.com/below"]]));
    await scan();
    expect(saved.map((s) => s.url)).toEqual(["https://example.com/below"]);
  });

  it("reads new lines only, and waits for a line to finish", async () => {
    writeFileSync(file(), meta() + labelled("m1", [["user.text", "one https://example.com/1"]]));
    await scan();
    appendFileSync(file(), labelled("m2", [["user.text", "two https://example.com/2"]]).slice(0, -1));
    await scan();
    expect(saved.map((s) => s.url)).toEqual(["https://example.com/1"]);
    appendFileSync(file(), "\n");
    await scan();
    expect(saved.map((s) => s.url)).toEqual(["https://example.com/1", "https://example.com/2"]);
  });

  it("records nothing twice when a session is compressed between scans", async () => {
    const body = meta() + labelled("m1", [["user.text", "one https://example.com/1"]]);
    writeFileSync(file(), body);
    await scan();
    const later = body + labelled("m2", [["user.text", "two https://example.com/2"]]);
    writeFileSync(`${file()}.zst`, zstdCompressSync(Buffer.from(later)));
    unlinkSync(file());
    await scan();
    await scan();
    expect(saved.map((s) => s.url)).toEqual(["https://example.com/1", "https://example.com/2"]);
  });

  it("reports a compressed file it can't decode and keeps going", async () => {
    writeFileSync(file("rollout-a.jsonl.zst"), Buffer.from("not zstd"));
    writeFileSync(file("rollout-b.jsonl"), meta() + labelled("m1", [["user.text", "fine https://example.com/fine"]]));
    const result = await scan();
    expect(result.unreadable).toBe(1);
    expect(saved.map((s) => s.url)).toEqual(["https://example.com/fine"]);
  });

  it("keeps the session its first record names, even when a later record names another", async () => {
    writeFileSync(
      file(),
      meta() +
        labelled("m1", [["user.text", "one https://example.com/1"]]) +
        record("session_meta", { id: "other", cwd: "/elsewhere", parent_thread_id: "p", source: { subagent: "subagent" } }) +
        labelled("m2", [["user.text", "two https://example.com/2"]]),
    );
    await scan();
    expect(saved.map((s) => [s.url, s.occurrence.sessionId, s.occurrence.cwd])).toEqual([
      ["https://example.com/1", "sess-1", project],
      ["https://example.com/2", "sess-1", project],
    ]);
  });

  it("reads messages that carry no id, as older sessions do", async () => {
    writeFileSync(file(), meta() + record("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "no id https://example.com/no-id" }] }));
    await scan();
    await scan();
    expect(saved.map((s) => [s.url, s.occurrence.messageId])).toEqual([["https://example.com/no-id", "ordinal-2"]]);
  });

  it("counts records it doesn't recognize", async () => {
    writeFileSync(file(), meta() + "{broken\n" + JSON.stringify({ type: "response_item" }) + "\n" + labelled("m1", [["user.text", "ok https://example.com/ok"]]));
    const result = await scan();
    expect(result.unrecognized).toBe(2);
    expect(saved).toHaveLength(1);
  });

  it("remembers only that an out-of-scope session was skipped", async () => {
    writeFileSync(file(), meta({ cwd: "/elsewhere/private-project" }) + labelled("m1", [["user.text", "x https://example.com/x"]]));
    await scan();
    expect(JSON.stringify(cursors.dump())).not.toMatch(/elsewhere|private-project|sess-1|rollout/);
  });

  it("removes credentials before recording", async () => {
    writeFileSync(file(), meta() + labelled("m1", [["user.text", "key sk-abcdefghijklmnop1234 https://example.com/a?api_key=s3cret"]]));
    await scan();
    expect(JSON.stringify(saved)).not.toMatch(/s3cret|sk-abcdefghijklmnop1234/);
  });
});
