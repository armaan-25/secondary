import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImportScope, ChatOccurrence } from "./session";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodeProjectPath, parseHumanMessage, scanClaudeCode } from "./claude-code";
import { rehome } from "./claude-code";
import { memoryCursors } from "./cursors";

/** Invented sessions, words and links only. No real transcript is read. */
const CWD = "/work/meadow";
const human = (uuid: string, text: string, extra: object = {}, at = new Date().toISOString(), cwd = CWD, session = "s1") =>
  `${JSON.stringify({ type: "user", uuid, sessionId: session, timestamp: at, cwd, origin: { kind: "human" }, message: { role: "user", content: text }, ...extra })}\n`;

let root = "";
let folder = "";
let saved: { url: string; occurrence: ChatOccurrence }[] = [];
const scope = (): ImportScope => ({ id: "scope-1", connector: "claude-code", dir: CWD });
let cursors = memoryCursors();
const scan = () =>
  scanClaudeCode(scope(), {
    root,
    cursors,
    current: () => true,
    record: async (url, occurrence) => {
      saved.push({ url, occurrence });
    },
  });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "secondary-claude-"));
  folder = join(root, encodeProjectPath(CWD));
  mkdirSync(folder, { recursive: true });
  saved = [];
  cursors = memoryCursors();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("parseHumanMessage", () => {
  it("keeps only what you typed", () => {
    expect(parseHumanMessage(human("u1", "see https://example.com"))?.text).toBe("see https://example.com");
    expect(parseHumanMessage(human("u2", "x https://example.com", { origin: { kind: "task-notification" } }))).toBeNull();
    expect(parseHumanMessage(human("u3", "x https://example.com", { isMeta: true }))).toBeNull();
    expect(parseHumanMessage(human("u4", "x https://example.com", { isSidechain: true }))).toBeNull();
    expect(parseHumanMessage(human("u5", "x https://example.com", { isCompactSummary: true }))).toBeNull();
    const ide = JSON.stringify({
      type: "user", uuid: "u6", sessionId: "s1", timestamp: new Date().toISOString(), cwd: CWD, origin: { kind: "human" },
      message: { content: [{ type: "text", text: "<ide_opened_file>https://ide.example.com</ide_opened_file>" }, { type: "text", text: "typed https://example.com/typed" }] },
    });
    expect(parseHumanMessage(ide)?.text).toBe("typed https://example.com/typed");
  });
});

describe("scanClaudeCode", () => {
  it("records each link you typed, with your words, once", async () => {
    writeFileSync(join(folder, "a.jsonl"), human("m1", "this spacing is what I want https://example.com/spacing. thanks"));
    await scan();
    await scan();
    expect(saved).toHaveLength(1);
    expect(saved[0]?.url).toBe("https://example.com/spacing");
    expect(saved[0]?.occurrence).toMatchObject({ connector: "claude-code", sessionId: "s1", messageId: "m1", cwd: CWD, visibility: "private" });
    expect(saved[0]?.occurrence.yourWords).toBe("this spacing is what I want thanks");
  });

  it("skips tool output, injected notices and private addresses", async () => {
    writeFileSync(
      join(folder, "a.jsonl"),
      JSON.stringify({ type: "user", uuid: "t1", sessionId: "s1", timestamp: new Date().toISOString(), toolUseResult: {}, message: { content: [{ type: "tool_result", content: "https://example.com/tool" }] } }) +
        "\n" +
        human("n1", "notice https://example.com/injected", { origin: { kind: "task-notification" } }) +
        human("m1", "local http://localhost:3000/x and http://10.0.0.5/y"),
    );
    await scan();
    expect(saved).toEqual([]);
  });

  it("reads only new lines, and waits for a line to finish", async () => {
    const file = join(folder, "a.jsonl");
    writeFileSync(file, human("m1", "first https://example.com/1"));
    await scan();
    appendFileSync(file, human("m2", "second https://example.com/2").slice(0, -1));
    await scan();
    expect(saved.map((s) => s.url)).toEqual(["https://example.com/1"]);
    appendFileSync(file, "\n");
    await scan();
    expect(saved.map((s) => s.url)).toEqual(["https://example.com/1", "https://example.com/2"]);
  });

  it("rereads a replaced file, giving a repeated message the same occurrence id so saving it is a no-op", async () => {
    const file = join(folder, "a.jsonl");
    writeFileSync(file, human("m1", "first https://example.com/1"));
    await scan();
    writeFileSync(`${file}.new`, human("m1", "first https://example.com/1") + human("m2", "second https://example.com/2"));
    renameSync(`${file}.new`, file);
    await scan();
    const ids = saved.map((s) => s.occurrence.id);
    expect(ids).toHaveLength(3);
    expect(ids[1]).toBe(ids[0]);
    expect(new Set(ids).size).toBe(2);
  });

  it("ignores sessions in other directories, even ones whose folder name looks the same", async () => {
    const lookalike = join(root, encodeProjectPath("/work/meadow-old"));
    mkdirSync(lookalike);
    writeFileSync(join(lookalike, "b.jsonl"), human("m1", "elsewhere https://example.com/other", {}, undefined, "/work/meadow-old"));
    const below = join(root, encodeProjectPath("/work/meadow/app"));
    mkdirSync(below);
    writeFileSync(join(below, "c.jsonl"), human("m2", "below https://example.com/below", {}, undefined, "/work/meadow/app"));
    await scan();
    expect(saved.map((s) => s.url)).toEqual(["https://example.com/below"]);
  });

  it("removes credentials before anything is recorded", async () => {
    writeFileSync(join(folder, "a.jsonl"), human("m1", "key sk-abcdefghijklmnop1234 at https://example.com/a?token=s3cret&page=2"));
    await scan();
    expect(saved[0]?.url).toBe("https://example.com/a?page=2&token=%5BREDACTED%5D");
    expect(JSON.stringify(saved[0]?.occurrence)).not.toMatch(/s3cret|sk-abcdefghijklmnop1234/);
  });

  it("removes credentials that sit outside the words kept around a link", async () => {
    const filler = "x ".repeat(112);
    const key = "-----BEGIN RSA PRIVATE KEY-----\n" + "A".repeat(64) + "\n" + "B".repeat(64) + "\n-----END RSA PRIVATE KEY-----";
    writeFileSync(
      join(folder, "a.jsonl"),
      human("m1", `password: hunter22 ${filler}https://example.com/after-password`) +
        human("m2", `${key} https://example.com/after-key`) +
        human("m3", "https://bob:s3cretpw@example.com/x and https://example.com/c"),
    );
    await scan();
    const stored = JSON.stringify(saved);
    expect(stored).not.toMatch(/hunter22|AAAAAAAA|BBBBBBBB|s3cretpw/);
    expect(saved.map((s) => s.url)).toContain("https://example.com/c");
  });

  it("counts records it doesn't recognize instead of dropping them silently", async () => {
    writeFileSync(join(folder, "a.jsonl"), "{not json\n" + JSON.stringify({ no: "type" }) + "\n" + human("m1", "fine https://example.com/1"));
    const result = await scan();
    expect(result.unrecognized).toBe(2);
    expect(saved).toHaveLength(1);
  });

  it("keeps no trace of sessions outside the scope", async () => {
    const lookalike = join(root, encodeProjectPath("/work/meadow-old"));
    mkdirSync(lookalike);
    writeFileSync(join(lookalike, "b.jsonl"), human("m1", "elsewhere https://example.com/other", {}, undefined, "/work/meadow-old"));
    await scan();
    expect(JSON.stringify(cursors.dump())).not.toMatch(/meadow-old|work/);
  });

  it("stops when the scope stops being current", async () => {
    writeFileSync(join(folder, "a.jsonl"), human("m1", "one https://example.com/1"));
    await scanClaudeCode(scope(), { root, cursors, current: () => false, record: async (url, occurrence) => void saved.push({ url, occurrence }) });
    expect(saved).toEqual([]);
  });
});

describe("rehome", () => {
  it("reads a folder under a home that's gone as the same path under this home", () => {
    const exists = (path: string) => path === "/Users/now" || path === "/Users/Shared";
    expect(rehome("/Users/old/Downloads/Projects/meadow", "/Users/now", exists)).toBe("/Users/now/Downloads/Projects/meadow");
    expect(rehome("/Users/old", "/Users/now", exists)).toBe("/Users/now");
    expect(rehome("/Users/now/work", "/Users/now", exists)).toBe("/Users/now/work");
    expect(rehome("/Users/Shared/x", "/Users/now", exists)).toBe("/Users/Shared/x");
    expect(rehome("/Volumes/disk/x", "/Users/now", exists)).toBe("/Volumes/disk/x");
    expect(rehome("", "/Users/now", exists)).toBe("");
  });
});
