import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ImportScope, ChatOccurrence } from "./session";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryCursors } from "./cursors";
import { scanVscodeCopilot } from "./vscode-copilot";

/** Invented sessions only, in VS Code's two formats: one JSON file (before 1.109) and an append log (.jsonl). */
let base = "";
let root = "";
let project = "";
let saved: { url: string; occurrence: ChatOccurrence }[] = [];
let cursors = memoryCursors();
let clock = 0;

const scope = (): ImportScope => ({ id: "scope-1", connector: "vscode-copilot", dir: project });
const keep = async (url: string, occurrence: ChatOccurrence) => void saved.push({ url, occurrence });
const scan = (current = () => true) => scanVscodeCopilot(scope(), { root, cursors, current, record: keep });
const urls = () => saved.map((s) => s.url);

const request = (id: string, text: string, extra: object = {}) => ({
  requestId: id,
  message: { text, parts: [{ kind: "text", text, range: { start: 0, endExclusive: text.length } }] },
  variableData: { variables: [] },
  response: [{ value: "an answer with https://example.com/assistant" }],
  timestamp: ++clock,
  ...extra,
});
const session = (requests: object[]) => ({
  version: 3,
  requesterUsername: "me",
  responderUsername: "GitHub Copilot",
  initialLocation: "panel",
  sessionId: "chat-1",
  creationDate: clock,
  requests,
});
const log = (...entries: object[]) => entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");
const opened = (path: string) => ({ folder: pathToFileURL(path).href });

/** A window's storage folder, with its workspace.json, returning where its chat sessions go. */
function window(id: string, workspace: object, edition = "Code"): string {
  const dir = join(root, edition, "User", "workspaceStorage", id);
  mkdirSync(join(dir, "chatSessions"), { recursive: true });
  writeFileSync(join(dir, "workspace.json"), JSON.stringify(workspace));
  return join(dir, "chatSessions");
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "secondary-vscode-")));
  root = join(base, "Application Support");
  project = join(base, "work", "meadow");
  saved = [];
  cursors = memoryCursors();
  clock = Date.parse("2026-11-20T10:00:00.000Z");
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("scanVscodeCopilot", () => {
  it("records each link you typed, with your words, the session and the window's folder", async () => {
    const chats = window("w1", opened(project));
    writeFileSync(join(chats, "chat-1.json"), JSON.stringify(session([request("r1", "this layout is what I want https://example.com/layout thanks")])));
    await scan();
    expect(urls()).toEqual(["https://example.com/layout"]);
    expect(saved[0]?.occurrence).toMatchObject({
      connector: "vscode-copilot",
      sessionId: "chat-1",
      messageId: "r1",
      cwd: project,
      at: new Date(clock).toISOString(),
      yourWords: "this layout is what I want thanks",
      visibility: "private",
    });
  });

  it("replays the log: pushes, a push cut short by an undo, sets and deletes", async () => {
    const chats = window("w1", opened(project));
    const first = request("r1", "one https://example.com/1");
    const undone = request("r2", "undone https://example.com/undone");
    const after = request("r3", "three https://example.com/3");
    writeFileSync(
      join(chats, "chat-1.jsonl"),
      log(
        { kind: 0, v: session([first]) },
        { kind: 2, k: ["requests"], v: [undone] },
        { kind: 1, k: ["customTitle"], v: "Layout" },
        { kind: 2, k: ["requests"], i: 1, v: [after] },
        { kind: 3, k: ["customTitle"] },
      ),
    );
    await scan();
    expect(urls()).toEqual(["https://example.com/1", "https://example.com/3"]);
  });

  it("skips answers, attached context, and requests VS Code sent or hid on its own", async () => {
    const chats = window("w1", opened(project));
    const requests = [
      request("r1", "typed https://example.com/typed", { variableData: { variables: [{ id: "file", value: "https://example.com/attached" }] } }),
      request("r2", "auto https://example.com/system", { isSystemInitiated: true }),
      request("r3", "hidden https://example.com/hidden", { hiddenFromTranscript: true }),
      request("r4", "hidden https://example.com/request-hidden", { requestHiddenFromTranscript: true }),
      request("r5", "merge https://example.com/merge", { requestSource: "agentMerge" }),
    ];
    writeFileSync(join(chats, "chat-1.json"), JSON.stringify(session(requests)));
    await scan();
    expect(urls()).toEqual(["https://example.com/typed"]);
  });

  it("only reads windows opened on the directory or below it, in VS Code and VS Code Insiders", async () => {
    const write = (chats: string, url: string) => writeFileSync(join(chats, "chat-1.json"), JSON.stringify(session([request("r1", `see ${url}`)])));
    write(window("old", opened(`${project}-old`)), "https://example.com/old");
    write(window("app", opened(join(project, "app"))), "https://example.com/below");
    write(window("multi", { workspace: pathToFileURL(join(project, "meadow.code-workspace")).href }), "https://example.com/multi-root");
    write(window("remote", { folder: `vscode-remote://ssh-remote+box${project}` }), "https://example.com/remote");
    write(window("insiders", opened(project), "Code - Insiders"), "https://example.com/insiders");
    const empty = join(root, "Code", "User", "globalStorage", "emptyWindowChatSessions");
    mkdirSync(empty, { recursive: true });
    write(empty, "https://example.com/empty-window");
    await scan();
    expect(urls()).toEqual(["https://example.com/below", "https://example.com/insiders"]);
  });

  it("adds nothing on a rerun, reads a request added since, and waits for a line to finish", async () => {
    const chats = window("w1", opened(project));
    const file = join(chats, "chat-1.jsonl");
    writeFileSync(file, log({ kind: 0, v: session([request("r1", "one https://example.com/1")]) }));
    expect((await scan()).captured).toBe(1);
    expect((await scan()).captured).toBe(0);
    appendFileSync(file, log({ kind: 2, k: ["requests"], v: [request("r2", "two https://example.com/2")] }).slice(0, -1));
    expect((await scan()).captured).toBe(0);
    appendFileSync(file, "\n");
    expect((await scan()).captured).toBe(1);
    expect(urls()).toEqual(["https://example.com/1", "https://example.com/2"]);
  });

  it("picks up where a stopped scan left off, with nothing twice", async () => {
    const chats = window("w1", opened(project));
    const requests = [1, 2, 3].map((n) => request(`r${n}`, `request https://example.com/${n}`));
    writeFileSync(join(chats, "chat-1.json"), JSON.stringify(session(requests)));
    await scan(() => saved.length === 0);
    expect(urls()).toEqual(["https://example.com/1"]);
    await scan();
    expect(urls()).toEqual(["https://example.com/1", "https://example.com/2", "https://example.com/3"]);
  });

  it("reads a session saved in both formats once, from the log", async () => {
    const chats = window("w1", opened(project));
    writeFileSync(join(chats, "chat-1.json"), JSON.stringify(session([request("r1", "old copy https://example.com/1")])));
    writeFileSync(join(chats, "chat-1.jsonl"), log({ kind: 0, v: session([request("r1", "log copy https://example.com/1")]) }));
    await scan();
    expect(saved.map((s) => s.occurrence.yourWords)).toEqual(["log copy"]);
  });

  it("keeps no trace of windows outside the scope", async () => {
    const chats = window("far", opened("/elsewhere/private-project"));
    writeFileSync(join(chats, "chat-1.json"), JSON.stringify(session([request("r1", "far https://example.com/far")])));
    await scan();
    expect(cursors.dump()).toEqual({});
  });

  it("counts a session it can't read and a request it doesn't recognize, and keeps going", async () => {
    const chats = window("w1", opened(project));
    writeFileSync(join(chats, "broken.jsonl"), "{not json\n");
    writeFileSync(join(chats, "chat-1.json"), JSON.stringify(session([{ no: "request id" }, request("r1", "fine https://example.com/fine")])));
    const result = await scan();
    expect(result).toMatchObject({ unreadable: 1, unrecognized: 1 });
    expect(urls()).toEqual(["https://example.com/fine"]);
  });

  it("refuses a log that writes through an object's prototype, and the app's objects stay as they were", async () => {
    const chats = window("w1", opened(project));
    writeFileSync(join(chats, "chat-1.jsonl"), log({ kind: 0, v: session([]) }, { kind: 1, k: ["__proto__", "polluted"], v: true }));
    expect(await scan()).toMatchObject({ unreadable: 1 });
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });
});
