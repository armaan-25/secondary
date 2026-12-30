import { mkdtempSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createKey, readKey, syncTraces } from "./trace-sync";
import { decodeTrace, inspectCollection, selectSession } from "./trace-formats";
import { exportTrace } from "./trace-export";
import { openArchive, readFinished } from "./trace";
import { finishSession, watchFolder } from "./trace-watch";
import { traceProtocol } from "./trace-mcp";

const json = (record: unknown) => Buffer.from(JSON.stringify(record));
const jsonl = (...lines: unknown[]) => Buffer.from(lines.map(row => JSON.stringify(row)).join("\n") + "\n");
const example = jsonl({ type: "session", harness: "codex", id: "garden" },
  { type: "message", message: { role: "user", content: "Ana plants mint" } },
  { type: "message", message: { role: "assistant", content: "Garden", toolCalls: [{ id: "a", function: { name: "read", arguments: "{}" } }] } },
  { type: "message", message: { role: "tool", toolCallId: "a", content: "Soil" } });

describe("private session snapshots", () => {
  let dir: string, db: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sec-trace-"));
    db = join(dir, "traces", "private.db");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("checks the exact project directory, session identity and finished-event type", () => {
    const store = openArchive(db);
    const file = join(dir, "garden.jsonl");
    const event = { hook_event_name: "SessionEnd", session_id: "garden", transcript_path: file, cwd: dir };
    writeFileSync(file, example);
    try {
      expect(() => finishSession(store, { ...event, hook_event_name: "Stop" }, dir, dir, "garden")).toThrow();
      expect(() => finishSession(store, { ...event, session_id: "other" }, dir, dir, "garden")).toThrow(/session/);
      expect(() => finishSession(store, event, dir, join(dir, "traces"), "garden")).toThrow(/folder/);
      expect(finishSession(store, event, join(dir, "traces"), dir, "garden")).toEqual({ skipped: true });
      expect(store.list()).toHaveLength(0);
      expect(finishSession(store, event, dir, dir, "garden")).toMatchObject({ turns: 4 });
    } finally { store.close(); }
  });

  it("recalls only project dialogue, with decision review and a cited cross-provider handoff", () => {
    const store = openArchive(db);
    try {
      const { id } = store.put(json({ messages: [
        { role: "user", content: "We decided to keep the orchard private.", timestamp: "2026-12-22" },
        { role: "assistant", content: "We decided to share the orchard." },
        { role: "system", content: "privileged" },
        { role: "assistant", content: "", tool_calls: [{ id: "test", function: { name: "Edit", arguments: '{"file_path":"garden/beds.ts"}' } }] },
        { role: "tool", content: "failed privileged" },
        { role: "user", content: "Let's use a different tool?" },
        { role: "assistant", content: "Next, check the planting dates." },
      ] }), "claude-code", "garden");
      const other = store.put(example, "codex", "other");
      store.put(json({ messages: [{ role: "user", content: "Earlier task", timestamp: "2026-10-22" }] }), "codex", "garden");
      expect(store.recall.resume("garden")).toMatchObject({ id, accepted: [], attemptedEdits: ["beds.ts"], possibleFailureTurns: [5] });
      expect(store.recall.decisions("garden")).toMatchObject([{ id, ordinal: 1, status: "candidate" }]);
      expect(() => store.recall.review(id, 2, "accepted")).toThrow();
      store.recall.review(id, 1, "accepted");
      const dispatch = traceProtocol(store, "garden");
      const call = (name: string, args: object) => JSON.stringify(dispatch(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } })));
      expect(call("search_sessions", { query: "orchard" })).toContain("Initialize first");
      dispatch(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }));
      dispatch(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
      expect(call("resume_session", {})).toContain("planting dates");
      expect(call("resume_session", {})).not.toContain("privileged");
      expect(call("resume_session", { id: other.id })).toContain("isError");
      expect(call("search_sessions", { query: "mint", project: "other" })).toContain("Invalid tool");
      expect(store.recall.search("garden", "privileged")).toEqual([]);
      expect(store.recall.search("garden", "mint")).toEqual([]);
      expect(call("accepted_decisions", {})).toContain("keep the orchard private");
      store.recall.review(id, 1, "dismissed");
      expect(call("accepted_decisions", {})).not.toContain("orchard");
      store.forget(id);
      expect(store.recall.decisions("garden")).toEqual([]);
    } finally { store.close(); }
  });

  it("caches local dialogue vectors, excludes tool bodies and drops derived matches on forget", () => {
    const store = openArchive(db);
    const embed = vi.fn((text: string) => new Float32Array(/mint|herb/i.test(text) ? [0, 1] : [1, 0]));
    const model = { dim: 2, embed, tokenize: () => [] };
    try {
      const { id } = store.put(example, "", "garden");
      store.put(example, "", "other");
      expect(store.recall.search("garden", "herb", "", 4, model)).toMatchObject([{ id, ordinal: 1, match: "semantic" }]);
      expect(embed).toHaveBeenCalledTimes(3);
      expect(store.recall.search("garden", "mint", "", 4, model)).toMatchObject([{ id, match: "words" }]);
      expect(embed).toHaveBeenCalledTimes(4);
      store.forget(id);
      expect(store.recall.search("garden", "herb", "", 4, model)).toEqual([]);
    } finally { store.close(); }
  });

  it("watches only marked files and remembers forgotten imports across restarts", async () => {
    const watch = watchFolder(dir, "garden");
    writeFileSync(join(dir, "live.jsonl"), example);
    writeFileSync(join(dir, ".hidden.trace.jsonl"), example);
    symlinkSync(join(dir, "live.jsonl"), join(dir, "link.trace.jsonl"));
    const store = openArchive(db);
    try {
      expect(watch.preview().files).toBe(0);
      writeFileSync(join(dir, "ana.trace.jsonl"), example);
      writeFileSync(join(dir, "ben.trace.json"), "{");
      expect(await watch.tick(store)).toEqual({ imported: 1, skipped: ["ben.trace.json"] });
      store.forget(store.list()[0]!.id);
    } finally { store.close(); }
    const second = openArchive(db);
    try {
      expect((await watchFolder(dir, "garden").tick(second)).imported).toBe(0);
      expect(second.list()).toEqual([]);
    } finally { second.close(); }
  });

  it("retries an offline upload even after its source disappears and leaves other local data private", async () => {
    const store = openArchive(db);
    const file = join(dir, "ana.trace.jsonl");
    writeFileSync(file, example);
    const transfer = { key: Buffer.alloc(32), target: { url: new URL("https://example.com"), token: "invented" } };
    const watch = watchFolder(dir, "garden", "", transfer);
    const sent: string[] = [];
    let offline = true;
    vi.stubGlobal("fetch", async (url: URL, options: RequestInit) => {
      if (offline) throw new Error("offline");
      if (url.pathname === "/v1/me") return Response.json({ kind: "person", person: "ana" });
      if (options.method === "POST") {
        sent.push(url.pathname.split("/").at(-1)!);
        return Response.json({ present: 1 });
      }
      return Response.json({ person: "ana", changes: [] });
    });
    try {
      store.put(example, "claude", "garden");
      await expect(watch.tick(store)).rejects.toThrow(/reach/);
      unlinkSync(file);
      offline = false;
      expect(await watchFolder(dir, "garden", "", transfer).tick(store)).toMatchObject({ uploaded: 1 });
      expect(await watch.tick(store)).toMatchObject({ uploaded: 0 });
      expect(sent).toEqual([store.list("", "codex")[0]!.id]);
    } finally { vi.unstubAllGlobals(); store.close(); }
  });

  it("retries an interrupted transfer and advances only after authenticating the entire snapshot", async () => {
    const file = join(dir, "device.key");
    createKey(file);
    expect(() => createKey(file)).toThrow();
    const key = readKey(file);
    const sender = openArchive(db);
    const receiver = openArchive(join(dir, "other", "private.db"));
    const target = { url: new URL("https://example.com/"), token: "invented" };
    const parts: string[] = [];
    const raw = json({ messages: [{ role: "user", content: "orchard".repeat(30000) }] });
    const { id } = sender.put(raw, "claude", "garden");
    let damaged = true, interrupted = true;
    const seen: number[] = [];
    vi.stubGlobal("fetch", async (url: URL, options: RequestInit) => {
      if (url.pathname === "/v1/me") return Response.json({ kind: "person", person: "ana" });
      if (options.method === "POST") {
        const { part, data } = JSON.parse(String(options.body));
        if (part === 1 && interrupted) {
          interrupted = false;
          throw new Error("interrupted");
        }
        parts[part] ??= data;
        return Response.json({ present: parts.length });
      }
      if (url.searchParams.has("since")) {
        const since = Number(url.searchParams.get("since"));
        seen.push(since);
        return Response.json({ person: "ana", changes: since ? [] : [{ seq: 5, id, total: 2, removed: 0 }] });
      }
      const i = Number(url.pathname.split("/").at(-1));
      return Response.json({ data: parts[damaged ? 0 : i] });
    });
    try {
      const push = { apply: true, push: id };
      await expect(syncTraces(sender, target, key, push)).rejects.toThrow(/interrupted/);
      expect(parts).toHaveLength(1);
      await syncTraces(sender, target, key, push);
      expect(parts).toHaveLength(2);
      await expect(syncTraces(receiver, target, key, { apply: true })).rejects.toThrow(/authentication/);
      expect(receiver.list()).toEqual([]);
      damaged = false;
      expect(await syncTraces(receiver, target, key, { apply: true })).toMatchObject({ imported: 1 });
      expect(receiver.get(id).raw.equals(raw)).toBe(true);
      await syncTraces(receiver, target, key, { apply: true });
      receiver.forget(id);
      await syncTraces(receiver, target, key, { apply: true });
      expect(receiver.has(id)).toBe(false);
      await syncTraces(receiver, target, key, { rescan: true });
      expect(receiver.has(id)).toBe(false);
      await syncTraces(receiver, target, key, { apply: true, rescan: true });
      expect(receiver.has(id)).toBe(true);
      expect(seen).toEqual([0, 0, 5, 5, 0]);
    } finally { vi.unstubAllGlobals(); sender.close(); receiver.close(); }
  });

  it("recovers original bytes after deletion, deduplicates imports, scopes search and forgets the index", () => {
    const input = join(dir, "garden.jsonl");
    writeFileSync(input, example);
    const local = openArchive(db);
    const record = local.put(readFinished(input), "", "garden");
    expect(record).toMatchObject({ provider: "codex", turns: 4, unchanged: false });
    expect(local.put(example, "codex", "garden").unchanged).toBe(true);
    local.close();
    unlinkSync(input);
    expect(statSync(db).mode & 0o777).toBe(0o600);
    const archive = openArchive(db);
    try {
      expect(archive.get(record.id.slice(0, 12)).raw).toEqual(example);
      expect(archive.list("mint", "", "garden")).toMatchObject([{ id: record.id, ordinal: 1 }]);
      expect(archive.list("mint", "claude")).toHaveLength(0);
      expect(archive.list("soil")).toMatchObject([{ ordinal: 4 }]);
      expect(archive.turns(record.id, 3, 1)).toMatchObject([{ tool: "read", callId: "a" }]);
      archive.forget(record.id);
      expect(archive.list()).toEqual([]);
      expect(archive.list("soil")).toEqual([]);
      expect(() => archive.get(record.id)).toThrow();
    } finally { archive.close(); }
  });

  it("refuses malformed, mixed, unexpected or symlinked files without leaving partial rows", () => {
    const store = openArchive(db);
    try {
      expect(() => store.put(Buffer.from("not json"))).toThrow(/JSON/);
      expect(() => store.put(json([{ messages: [] }, { messages: [] }]), "claude")).toThrow(/collection/);
      expect(() => store.put(example, "", "", "tr_wrong")).toThrow(/differs/);
      expect(store.list()).toEqual([]);
      symlinkSync(db, join(dir, "copy"));
      expect(() => readFinished(join(dir, "copy"))).toThrow(/symlink/);
    } finally { store.close(); }
  });

  it("keeps only the chosen conversation, even in the raw archive", () => {
    const file = json([{ name: "Ana", chat_messages: [{ sender: "human", text: "orchard" }] },
      { name: "Ben", chat_messages: [{ sender: "human", text: "soil" }] }]);
    expect(inspectCollection(file)).toEqual([{ number: 1, title: "Ana" }, { number: 2, title: "Ben" }]);
    expect(() => selectSession(file, 3)).toThrow(/number/);
    expect(() => decodeTrace(Buffer.concat([example, example]))).toThrow(/one session/);
    const store = openArchive(db);
    try {
      expect(() => store.put(file)).toThrow(/collection/);
      const snapshot = store.put(selectSession(file, 2));
      expect(store.list("orchard")).toEqual([]);
      expect(store.list("soil")).toHaveLength(1);
      expect(store.get(snapshot.id).raw.toString()).not.toMatch(/Ana|orchard/);
    } finally { store.close(); }
  });

  it("pages search matches in reverse import and turn order, including scoped queries", () => {
    const store = openArchive(db);
    try {
      const raw = json({ messages: [{ role: "user", content: "soil" }, { role: "assistant", content: "soil" }] });
      const one = store.put(raw, "claude", "garden");
      const two = store.put(raw, "codex", "orchard");
      expect(store.list("soil", "", "", 2, 1)).toMatchObject([{ id: two.id, ordinal: 1 }, { id: one.id, ordinal: 2 }]);
      expect(store.list("soil", "claude", "garden", 1)).toMatchObject([{ id: one.id, ordinal: 2 }]);
    } finally { store.close(); }
  });

  it("walks the active ChatGPT branch and excludes abandoned drafts from search", () => {
    const node = (parent: string | null, text: string) => ({ parent, message: { author: { role: "user" }, content: { parts: [text] } } });
    const raw = json({ current_node: "b", mapping: { a: node(null, "mint"), b: node("a", "soil"), c: node("a", "pine") } });
    expect(decodeTrace(raw).turns.map(t => t.content)).toEqual(["mint", "soil"]);
  });

  it.each(["sts", "atif", "usf"] as const)("exports and reads %s with paired tools", format => {
    const store = openArchive(db);
    try {
      const snapshot = store.put(example);
      const data = exportTrace(store, snapshot.id, format);
      const decoded = decodeTrace(data);
      expect(decoded.provider).toBe("codex");
      expect(decoded.turns).toMatchObject([{ role: "user", content: "Ana plants mint" },
        { role: "assistant", content: "Garden" }, { role: "assistant", tool: "read", callId: "a" },
        { role: "tool", content: "Soil", callId: "a" }]);
      expect(exportTrace(store, snapshot.id, "original")).toEqual(example);
      expect(() => exportTrace(store, snapshot.id, "original", 2)).toThrow(/entire/);
      expect(exportTrace(store, snapshot.id, "markdown", 1, 1).toString()).not.toContain("Soil");
    } finally { store.close(); }
  });

  it("keeps assistant tool requests searchable but omits them and hidden text from the HTML dialogue", () => {
    const store = openArchive(db);
    try {
      const raw = json({ current_node: "c", mapping: {
        a: { parent: null, message: { author: { role: "user" }, content: { parts: ["orchard"] } } },
        b: { parent: "a", message: { author: { role: "assistant" }, recipient: "read", content: { parts: ["privatefile"] } } },
        c: { parent: "b", message: { author: { role: "assistant" }, metadata: { is_visually_hidden_from_conversation: true }, content: { parts: ["hidden"] } } },
      } });
      const snapshot = store.put(raw);
      expect(store.list("privatefile")).toHaveLength(1);
      const page = exportTrace(store, snapshot.id, "html").toString();
      expect(page).toContain("orchard");
      expect(page).not.toMatch(/privatefile|hidden/);
      expect(store.get(snapshot.id).raw.equals(raw)).toBe(true);
    } finally { store.close(); }
  });

  it("renders offline HTML without active markup, system instructions, tool data, or recognizable credentials", () => {
    const store = openArchive(db);
    try {
      const file = store.put(json({ messages: [
        { role: "user", content: "Ana <script>alert(1)</script> https://example.com/hidden" },
        { role: "assistant", content: "token: invented-value" },
        { role: "tool", content: "tool-output" }, { role: "system", content: "hidden prompt" },
      ] }), "garden");
      const data = exportTrace(store, file.id, "html").toString();
      expect(data).toContain("default-src 'none'");
      expect(data).toContain("&lt;script&gt;");
      expect(data).not.toMatch(/<script|invented-value|example\.com|tool-output|hidden prompt/);
      const interactive = exportTrace(store, file.id, "viewer").toString();
      expect(interactive.match(/<script>/g)).toHaveLength(1);
      expect(interactive).toContain("script-src 'sha256-");
      expect(interactive).toContain("&lt;script&gt;");
      expect(interactive).not.toMatch(/invented-value|example\.com|tool-output|hidden prompt/);
    } finally { store.close(); }
  });

  it("indexes GitHub Copilot event data and pairs tool results without indexing hidden instructions", () => {
    const raw = jsonl({ type: "session.start", data: { sessionId: "garden" } },
      { type: "user.message", data: { content: "mint", transformedContent: "hidden" } },
      { type: "assistant.message", data: { content: "", toolRequests: [{ toolCallId: "a", name: "read", arguments: {} }] } },
      { type: "tool.execution_complete", data: { toolCallId: "a", result: { content: "soil" } } });
    expect(decodeTrace(raw)).toMatchObject({ provider: "github-copilot", session: "garden", turns: [
      { role: "user", content: "mint" }, { role: "assistant", tool: "read", callId: "a" }, { role: "tool", content: "soil", callId: "a" },
    ] });
  });

  it.each([
    ["pi", jsonl({ type: "session", version: 3, id: "garden", cwd: "garden" }, { type: "message", message: { role: "user", content: "mint" } })],
    ["claude", json({ chat_messages: [{ sender: "human", text: "mint" }] })],
    ["grok", json({ conversation: { id: "garden" }, responses: [{ response: { sender: "human", message: "mint" } }] })],
    ["gemini", json({ contents: [{ role: "user", parts: [{ text: "mint" }] }] })],
    ["gemini", json({ title: "Prompted mint", time: "2026-12-28", header: "Gemini Apps" })],
    ["gemini-cli", json({ sessionId: "garden", messages: [{ type: "user", content: "mint" }] })],
    ["kiro", jsonl({ payload: { type: "session_start" } }, { payload: { type: "user", content: "mint" } })],
    ["minimax", jsonl({ message_id: "a", message: { role: "user", created_at_ms: 1798704000000, content: [{ type: "text", text: "mint" }] } })],
    ["kimi", jsonl({ type: "context.append_message", message: { role: "user", content: "unused" } },
      { type: "context.undo", count: 1 }, { type: "context.append_message", message: { role: "user", content: "mint" } })],
    ["antigravity", jsonl({ type: "USER_INPUT", content: "metadata <USER_REQUEST>mint</USER_REQUEST>" })],
    ["codexhost-antigravity", json({ nativeSessionId: "a", turns: [{ input: [{ type: "text", text: "mint" }], items: [] }] })],
    ["deepseek", jsonl({ type: "user/message", data: { content: [{ type: "text", text: "mint" }] } })],
    ["cursor", json({ conversation: [{ type: 1, text: "mint" }] })],
    ["opencode", json({ info: { directory: "garden" }, messages: [{ info: { role: "user" }, parts: [{ type: "text", text: "mint" }] }] })],
    ["vscode-copilot", json({ requests: [{ message: { text: "mint" } }] })],
    ["claude-code", jsonl({ sessionId: "garden", type: "user", message: { role: "user", content: "mint" } })],
    ["codex", jsonl({ type: "session_meta", payload: { id: "garden" } }, { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "mint" }] } })],
  ] as const)("recognizes a selected %s conversation", (provider, raw) => {
    expect(decodeTrace(raw)).toMatchObject({ provider, turns: [{ role: "user", content: "mint" }] });
  });
});
