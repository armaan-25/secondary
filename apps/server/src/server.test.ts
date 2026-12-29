import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { EntryView, ReviewItem } from "@secondary/knowledge";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hashToken } from "./access";
import { createApp } from "./api";
import { projects } from "./projects";
import { openStore } from "./sqlite-node";

const ADMIN = "admin-secret-for-tests-only-0123456789";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function server(dataDir = mkdtempSync(join(tmpdir(), "spaces-")), labels = "{}") {
  dirs.push(dataDir);
  const store = await openStore(dataDir, { projects: projects(labels) });
  const app = createApp(store, { adminHash: hashToken(ADMIN), version: "test" });
  const call = async (method: string, path: string, token: string, body?: unknown) => {
    const response = await app.request(path, { method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  return { app, dataDir, call };
}

/** Ana and Ben share "garden". Ana alone has "ana-notes". Ben's agent can use "garden". */
async function seeded(labels?: string) {
  const s = await server(undefined, labels);
  for (const name of ["garden", "ana-notes"]) await s.call("POST", "/admin/spaces", ADMIN, { name });
  for (const [id, name] of [["ana", "Ana"], ["ben", "Ben"]]) await s.call("POST", "/admin/people", ADMIN, { id, name });
  const issue = async (input: object) => (await s.call("POST", "/admin/tokens", ADMIN, input)).body as { id: string; token: string };
  const ana = await issue({ person: "ana", spaces: ["garden", "ana-notes"] });
  const ben = await issue({ person: "ben", spaces: ["garden"] });
  const agent = await issue({ person: "ben", agent: "ben-claude", spaces: ["garden"] });
  const add = async (token: string, url: string, note?: string) => ((await s.call("POST", "/v1/spaces/garden/sources", token, { url, ...(note ? { note } : {}) })).body.source as { id: string }).id;
  return { ...s, ana: ana.token, ben: ben.token, agent: agent.token, agentId: agent.id, add };
}

describe("collaboration", () => {
  it("uses separate local notes and cursors, promotes just one and exports a selected project through the built CLI", async () => {
    const s = await seeded('{"garden":{"Research":["loam"],"Tools":["rake"]}}');
    const server = serve({ fetch: s.app.fetch, port: 0, hostname: "127.0.0.1" });
    await new Promise(resolve => server.once("listening", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const cli = fileURLToPath(new URL("../../../packages/cli/dist/index.js", import.meta.url));
    const run = async (token: string, ...args: string[]) => {
      const env = { HOME: s.dataDir, SECONDARY_SPACE_URL: url, SECONDARY_SPACE_TOKEN: token };
      const result = await promisify(execFile)(process.execPath, [cli, "--json", "space", ...args], { env, cwd: s.dataDir });
      return JSON.parse(result.stdout).data;
    };
    try {
      const source = await s.add(s.ben, "https://example.com/loam", "loam study");
      await s.add(s.ana, "https://example.com/rake", "rake maintenance");
      const first = await run(s.ana, "catchup", "garden", "--limit", "1");
      expect(first).toMatchObject({ more: true, rows: [{ ref: source }] });
      expect((await run(s.ana, "catchup", "garden")).rows).toHaveLength(1);
      expect((await run(s.ana, "catchup", "garden")).rows).toEqual([]);
      expect((await run(s.ben, "catchup", "garden", "--peek")).rows).toHaveLength(2);
      const note = await run(s.ana, "note", "garden", source, "Try coarse sand", "--private");
      const kept = await run(s.ana, "note", "garden", source, "Personal draft", "--private");
      expect(statSync(join(s.dataDir, ".config", "secondary", "personal.db")).mode & 0o777).toBe(0o600);
      expect((await run(s.ben, "private", "garden", source)).rows).toEqual([]);
      await expect(run(s.agent, "private", "garden", source)).rejects.toThrow();
      await expect(run(s.ben, "promote", "garden", source, note.id)).rejects.toThrow();
      expect(JSON.stringify((await s.call("GET", "/v1/spaces/garden/all", s.ben)).body)).not.toContain("coarse sand");
      await run(s.ana, "promote", "garden", source, note.id);
      await run(s.ben, "note", "garden", source, "Use a sieve");
      const q = await run(s.ana, "ask", "garden", "How to sift loam?");
      expect(JSON.stringify(await run(s.ben, "questions", "garden"))).toContain(source);
      await run(s.ben, "answer", "garden", q.id, source);
      expect((await run(s.ana, "questions", "garden")).rows).toEqual([]);
      await run(s.agent, "handoff", "garden", "Next step in loam analysis");
      expect(JSON.stringify(await run(s.ana, "handoffs", "garden"))).toContain("ben-claude for ben");
      const next = (await s.call("POST", "/admin/tokens", ADMIN, { person: "ana", agent: "ana-agent", spaces: ["garden"] })).body;
      const task = { task: "loam analysis", budget: 2000 };
      const runTask = () => s.call("POST", "/v1/spaces/garden/context", String(next.token), task);
      const received = JSON.stringify((await runTask()).body.included);
      expect(received).toContain("Next step in loam analysis");
      expect(received).toContain("added by agent ben-claude for ben");
      expect(received).not.toContain("Personal draft");
      await s.call("DELETE", "/admin/tokens/" + next.id, ADMIN);
      expect((await runTask()).status).toBe(403);
      const path = join(s.dataDir, "context.md");
      await run(s.ana, "export", "garden", "--directory", "Research", "--out", path);
      const md = readFileSync(path, "utf8");
      expect(md).toContain("Try coarse sand");
      expect(md).toContain("Use a sieve");
      expect(md).toContain("Next step in loam analysis");
      expect(md).toContain("How to sift loam?");
      expect(md).toContain(source);
      expect(md).not.toMatch(/Personal draft|rake/);
      await expect(run(s.ana, "export", "garden", "--out", path)).rejects.toThrow();
      await s.call("DELETE", "/v1/spaces/garden/sources/" + source, s.ben);
      await expect(run(s.ana, "private", "garden", source)).rejects.toThrow();
      await expect(run(s.ana, "promote", "garden", source, kept.id)).rejects.toThrow();
      expect(await run(s.ana, "discard", "garden", source, kept.id)).toMatchObject({ status: "discarded" });
      expect(await run(s.ana, "export", "garden")).not.toContain("Try coarse sand");
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  }, 45_000);

  it("reviews a paper by age, resets its review date on verification and records an explicit problem", async () => {
    const s = await seeded();
    const base = "/v1/spaces/garden/";
    const source = await s.add(s.ben, "https://example.com/clay", "clay trials");
    await s.call("POST", base + "sources/" + source + "/tags", s.ana, { add: ["paper"] });
    const check = async () => (await s.call("POST", base + "insights", s.agent, { type: "freshness", days: 7 })).body;
    expect(await check()).toMatchObject({ rows: [] });
    const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 8 * 86_400_000);
    try {
      expect(await check()).toMatchObject({ rows: [{ ref: source, label: "paper due for review" }] });
    } finally { later.mockRestore(); }
    const mark = (status: string) => s.call("POST", base + "contributions", s.ana, { type: "flag", status, source });
    await mark("outdated");
    expect(await check()).toMatchObject({ rows: [{ ref: source, label: "reported outdated" }] });
    await mark("verified");
    expect(await check()).toMatchObject({ rows: [] });
  });

  it("matches later evidence, preserves attribution and reopens withdrawn or corrected answers", async () => {
    const s = await seeded();
    const base = "/v1/spaces/garden/";
    const save = async (input: object, token = s.ana) => (await s.call("POST", base + "contributions", token, input)).body;
    const see = async (type: string, extra = {}) => (await s.call("POST", base + "insights", s.ben, { type, ...extra })).body;
    const ask = { type: "question", text: "Which loam improves drainage?" };
    const q = (await save(ask)).id;
    expect(await save(ask)).toMatchObject({ status: "unchanged", id: q });
    const soil = await s.add(s.ben, "https://example.com/loam", "loam improves drainage");
    expect(await see("questions")).toMatchObject({ rows: [{ ref: q }, { ref: soil }] });
    const suggestion = await see("questions", { offset: 1, limit: 1 });
    expect(suggestion).toMatchObject({ rows: [{ ref: soil, question: q, prompt: ask.text }] });
    const note = { type: "note", source: soil, text: "Measure drainage twice" };
    expect(await save(note)).toMatchObject({ status: "noted" });
    expect(await save(note)).toMatchObject({ status: "unchanged" });
    expect(await save({ ...note, by: "cy" })).toMatchObject({ code: "invalid" });
    expect(await see("people", { query: "drainage" })).toMatchObject({ rows: expect.arrayContaining([
      expect.objectContaining({ by: "ben", ref: soil }), expect.objectContaining({ by: "ana", ref: soil }),
    ]) });
    const answer = { type: "answer", source: q, ref: soil };
    expect(await save(answer, s.agent)).toMatchObject({ code: "people_only" });
    expect(await save(answer, s.ben)).toMatchObject({ status: "noted" });
    expect(await see("questions")).toMatchObject({ rows: [] });
    const decision = (await s.call("POST", base + "writes", s.ana, { type: "record", kind: "decision", text: "Measure after watering", cites: [{ source: soil }] })).body.entryId;
    expect(JSON.stringify(await see("related", { source: soil }))).toContain(decision);
    const context = async () => (await s.call("POST", base + "context", s.agent, { task: "watering", budget: 1400 })).body;
    expect(JSON.stringify((await context()).included)).toContain("Measure drainage twice");
    const flag = { type: "flag", source: soil, status: "broken" };
    expect(await save(flag, s.agent)).toMatchObject({ code: "people_only" });
    await save(flag);
    expect(JSON.stringify((await context()).included)).toContain("reported broken");
    expect(JSON.stringify((await context()).included)).not.toContain("Measure drainage twice");
    expect(JSON.stringify(await see("freshness"))).toContain("review conclusion");
    expect(JSON.stringify(await see("questions"))).toContain("answer reported broken");
    await save({ ...flag, status: "verified" });
    expect(await see("questions")).toMatchObject({ rows: [] });
    await save({ type: "reopen", source: q });
    expect(await save({ ...answer, ref: decision + "@1" })).toMatchObject({ status: "noted" });
    await save(flag);
    expect(JSON.stringify(await see("questions"))).toContain("evidence reported broken");
    expect(await save({ ...answer, ref: decision + "@1" })).toMatchObject({ code: "stale_reference" });
    await save({ ...flag, status: "verified" });
    expect(await see("questions")).toMatchObject({ rows: [] });
    const dependent = await s.call("POST", base + "writes", s.ana, { type: "record", kind: "constraint", text: "Watering depends on " + decision + "@1", cites: [{ source: soil }] });
    expect(dependent.body.entryId).toBeTruthy();
    await s.call("POST", base + "writes", s.ben, { type: "correct", entryId: decision, base: 1, text: "Measure before watering", cites: [{ source: soil }] });
    expect(JSON.stringify(await see("questions"))).toContain("superseded");
    expect(JSON.stringify(await see("freshness"))).toContain(decision + "@1 now v2");
    expect(JSON.stringify((await context()).included)).toContain(decision + "@1 now v2");
    expect(await save({ ...answer, ref: decision + "@1" })).toMatchObject({ code: "stale_reference" });
    await save(answer);
    const page = await see("catchup", { limit: 1 });
    expect(page.more).toBe(true);
    expect(JSON.stringify(await see("catchup", { since: page.through }))).toContain("correct decision v2");
    await s.call("DELETE", base + "sources/" + soil, s.ben);
    expect(JSON.stringify(await see("questions"))).toContain("answer withdrawn");
    for (const type of ["catchup", "freshness", "questions", "recall", "people"]) {
      expect(JSON.stringify(await see(type, { query: "drainage" }))).not.toMatch(/Measure drainage twice|example.com\/loam/);
    }
    expect((await s.call("POST", "/v1/spaces/ana-notes/insights", s.ben, { type: "questions" })).status).toBe(403);
  });
});

describe("joint writes", () => {
  it("lets both people write, refuses a correction from an old version, and keeps who wrote each", async () => {
    const s = await seeded();
    const paper = await s.add(s.ana, "https://example.com/paper", "the clearest summary");
    await s.add(s.ben, "https://example.com/talk");
    const decided = await s.call("POST", "/v1/spaces/garden/writes", s.ana, { type: "record", kind: "decision", text: "Read the paper before the talk", cites: [{ source: paper }] });
    expect(decided.body).toMatchObject({ ok: true, status: "recorded", version: 1 });
    const id = String(decided.body.entryId);

    const benFix = await s.call("POST", "/v1/spaces/garden/writes", s.ben, { type: "correct", entryId: id, base: 1, text: "Watch the talk before the paper", cites: [{ source: paper }] });
    expect(benFix.body).toMatchObject({ status: "corrected", version: 2 });
    const anaLate = await s.call("POST", "/v1/spaces/garden/writes", s.ana, { type: "correct", entryId: id, base: 1, text: "Skip the talk", cites: [] });
    expect(anaLate).toMatchObject({ status: 409, body: { code: "stale_base", detail: { base: 1, current: 2 } } });

    const entry = (await s.call("GET", `/v1/spaces/garden/entries/${id}`, s.ana)).body.entry as EntryView;
    expect(entry.history.map((v) => v.adoptedBy)).toEqual([{ kind: "person", id: "ana" }, { kind: "person", id: "ben" }]);
  });

  it("credits independent saves without creating notes, duplicating retries or inventing sends", async () => {
    const s = await seeded();
    const path = "/v1/spaces/garden";
    const url = "https://example.com/terrarium";
    const id = await s.add(s.ana, url);
    const pin = (await s.call("GET", path + "/log", s.ana)).body.last;
    const again = () => s.call("POST", path + "/sources", s.ben, { url: url + "#section", saves: [{ by: { kind: "person", id: "cy" } }] });
    const credits = [{ by: { id: "ana" } }, { by: { id: "ben" } }];
    expect((await again()).body).toMatchObject({ status: "noted", source: { id, addedBy: { id: "ana" }, saves: credits, notes: [] } });
    expect((await again()).body.status).toBe("unchanged");
    expect((await s.call("GET", path + "/log", s.ana)).body.last).toBe(Number(pin) + 1);
    expect((await s.call("GET", path + "/sources/" + id + "?at=" + pin, s.agent)).body).toMatchObject({ source: { saves: [credits[0]] } });
    expect((await s.call("GET", path + "/search?q=terrarium", s.agent)).body).toMatchObject({ sources: [{ id, saves: credits }] });
    expect((await s.call("GET", path + "/search?q=from:ben", s.agent)).body.sources).toEqual([]);
    expect((await s.call("GET", path + "/search?q=saved:ben&at=" + pin, s.agent)).body.sources).toEqual([]);
    expect((await s.call("GET", path + "/search?q=saved:ben%20terrarium", s.agent)).body.sources).toMatchObject([{ id }]);
    const context = await s.call("POST", path + "/context", s.agent, { task: "What did Ben save?", budget: 1000 });
    expect(JSON.stringify(context.body)).toContain("saved by ben");
    expect((await s.call("DELETE", path + "/sources/" + id, s.ben)).status).toBe(403);
    expect(await s.add(s.agent, url)).toBe(id);
    expect((await s.call("GET", path + "/sources", s.ana)).body).toMatchObject({ sources: [{ saves: [...credits, { by: { kind: "agent", name: "ben-claude", for: "ben" } }] }] });
    expect((await s.call("DELETE", path + "/sources/" + id, s.ana)).status).toBe(200);
    expect((await again()).status).toBe(409);
    expect((await s.call("GET", path + "/search?q=saved:ben", s.agent)).body.sources).toEqual([]);
  });

  it("pins a bookmark to its editor, destination and readers, including on replay", async () => {
    const s = await seeded();
    const url = "https://example.com/terrarium";
    const options = (await s.call("GET", "/v1/bookmarks", s.ana)).body.destinations as { space: string; scope: string; readers: string[] }[];
    const garden = options.find(d => d.space === "garden")!;
    expect(garden.readers).toEqual(["ana", "ben"]);
    expect((await s.call("GET", "/v1/bookmarks", s.agent)).status).toBe(403);
    const post = (token: string, space = "garden") => s.call("POST", "/v1/spaces/" + space + "/bookmarks", token,
      { scope: garden.scope, via: "browser", items: [{ url, title: "Moss", tags: ["soil"] }] });
    expect((await post(s.agent)).status).toBe(403);
    expect((await post(s.ben)).status).toBe(409);
    expect((await post(s.ana, "ana-notes")).status).toBe(409);
    expect((await post(s.ana)).body).toMatchObject({ results: [{ status: "added" }] });
    expect((await post(s.ana)).body).toMatchObject({ results: [{ status: "unchanged" }] });
    await s.call("POST", "/admin/people", ADMIN, { id: "cy", name: "Cy" });
    await s.call("POST", "/admin/tokens", ADMIN, { person: "cy", spaces: ["garden"] });
    expect(await post(s.ana)).toMatchObject({ status: 409, body: { code: "audience_changed" } });
    expect((await s.call("GET", "/v1/spaces/garden/search?q=saved:ana", s.agent)).body).toMatchObject({
      sources: [{ title: "Moss", tags: ["soil"], saves: [{ via: "browser", by: { id: "ana" } }] }],
    });
  });

  it("treats the same link as one source and keeps each person's note", async () => {
    const s = await seeded();
    const first = await s.add(s.ana, "https://example.com/paper#intro", "from Ana");
    const second = await s.add(s.ben, "https://example.com/paper", "from Ben");
    expect(second).toBe(first);
    const source = (await s.call("GET", `/v1/spaces/garden/sources/${first}`, s.ben)).body.source as { notes: { text: string }[] };
    expect(source.notes.map((n) => n.text)).toEqual(["from Ana", "from Ben"]);
  });

  it.each([
    ["an empty query", "https://example.com/paper?"],
    ["an escaped letter", "https://example.com/p%61per"],
    ["a trailing slash", "https://example.com/paper/"],
    ["a dot after the host", "https://example.com./paper"],
    ["http", "http://example.com/paper"],
  ])("treats a link spelled with %s as the same link", async (_name, url) => {
    const s = await seeded();
    expect(await s.add(s.ben, url)).toBe(await s.add(s.ana, "https://example.com/paper"));
  });

  it("keeps two links apart when they differ only in a value it blanks out", async () => {
    const s = await seeded();
    const first = await s.add(s.ana, "https://example.com/issue?key=GARDEN-12");
    const second = await s.add(s.ben, "https://example.com/issue?key=GARDEN-13");
    expect(second).not.toBe(first);
    await s.call("DELETE", `/v1/spaces/garden/sources/${first}`, s.ana);
    expect(await s.call("POST", "/v1/spaces/garden/sources", s.ben, { url: "https://example.com/issue?key=GARDEN-14" })).toMatchObject({ status: 200, body: { status: "added" } });
  });

  it("refuses a citation of a source that isn't in the space", async () => {
    const s = await seeded();
    const result = await s.call("POST", "/v1/spaces/garden/writes", s.ana, { type: "record", kind: "decision", text: "Cite nothing real", cites: [{ source: "s-000000000000" }] });
    expect(result).toMatchObject({ status: 400, body: { code: "unknown_source" } });
  });
});

describe("agents propose, people decide", () => {
  it("limits a member and all their agents to reading one space until its owner restores editing", async () => {
    const s = await seeded();
    const issue = async (input: object) => String((await s.call("POST", "/admin/tokens", ADMIN, input)).body.token);
    const owner = await issue({ person: "ana", owner: true, spaces: ["garden"] });
    const path = "/v1/spaces/garden";
    const role = (token: string, id: string, role: string) => s.call("POST", path + "/members/" + id, token, { role });
    for (const token of [s.ana, s.ben, s.agent]) expect((await role(token, "ben", "viewer")).status).toBe(403);
    expect((await role(owner, "ana", "viewer")).status).toBe(403);
    expect((await role(owner, "cy", "viewer")).status).toBe(404);
    expect((await role(owner, "ben", "viewer")).status).toBe(200);
    const agent = await issue({ person: "ben", agent: "codex", spaces: ["garden", "ana-notes"] });
    const next = await server(s.dataDir);
    const link = { url: "https://example.com/access" };
    expect((await next.call("GET", path + "/all?browse=1", s.ben)).body.browse).toMatchObject({ owners: ["ana"], viewers: ["ben"] });
    for (const token of [s.ben, s.agent, agent]) {
      expect((await next.call("GET", path + "/sources", token)).status).toBe(200);
      expect(await next.call("POST", path + "/sources", token, link)).toMatchObject({ status: 403, body: { code: "viewer" } });
      expect((await next.call("POST", path + "/context", token, { task: "access", budget: 1200 })).status).toBe(200);
    }
    expect((await next.call("POST", "/v1/spaces/ana-notes/sources", agent, link)).status).toBe(200);
    const call = async () => next.app.request("/mcp", { method: "POST", headers: {
      authorization: "Bearer " + agent, accept: "application/json, text/event-stream", "content-type": "application/json",
    }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "add_source", arguments: { space: "garden", ...link } } }) });
    expect(await (await call()).text()).toContain("viewer");
    expect((await next.call("POST", path + "/members/ben", owner, { role: "editor" })).status).toBe(200);
    expect(await (await call()).text()).toContain(link.url);
  });

  it("indexes sourced inferences as optional context, leaves authority with people and honors dismissal and withdrawal", async () => {
    const s = await seeded();
    const owner = String((await s.call("POST", "/admin/tokens", ADMIN, { person: "ana", owner: true, spaces: ["garden"] })).body.token);
    const source = await s.add(s.ana, "https://example.com/growth");
    const path = "/v1/spaces/garden";
    const set = (memory: string, token = owner) => s.call("POST", path + "/memory", token, { memory });
    const propose = async (kind: string, text: string, cites: object[] = [{ source }]) => {
      const result = await s.call("POST", path + "/writes", s.agent, { type: "propose", kind, text, cites });
      expect(result.body.status).toBe("proposed");
      return result.body as { entryId: string; proposalId: string };
    };
    const search = async (query: string) => (await s.call("GET", path + "/search?q=" + query, s.agent)).body.entries;
    const context = async (task: string) => (await s.call("POST", path + "/context", s.agent, { task, budget: 1000 })).body;
    expect((await s.call("GET", path + "/memory", s.ben)).body.memory).toBe("balanced");
    expect((await set("automatic", s.agent)).status).toBe(403);
    expect((await set("automatic", s.ben)).status).toBe(403);
    expect((await set("anything")).status).toBe(400);
    await propose("decision", "Plant amaranth");
    expect(await search("amaranth")).toEqual([]);
    const lesson = await propose("lesson", "Sow kale in spring");
    expect(await search("kale")).toMatchObject([{ state: "proposed", version: 0, inference: { name: "ben-claude", for: "ben" }, cites: [source] }]);
    expect((await context("kale")).included).toMatchObject([{ required: false, text: expect.stringContaining("unconfirmed inference by ben-claude for ben") }]);
    expect((await set("manual")).status).toBe(200);
    await propose("lesson", "Water clover after sunrise");
    expect(await search("clover")).toEqual([]);
    expect(await search("kale")).toHaveLength(1);
    expect((await set("automatic")).status).toBe(200);
    const decision = await propose("decision", "Move peppers indoors");
    expect((await context("peppers")).included).toMatchObject([{ required: false }]);
    expect((await context("unrelated")).included).toEqual([]);
    expect((await context("unrelated")).omittedCount).toMatchObject({ no_match: 3 });
    const reopened = await server(s.dataDir);
    expect((await reopened.call("GET", path + "/memory", s.ana)).body.memory).toBe("automatic");
    const act = (type: string, p: typeof lesson) => s.call("POST", path + "/writes", s.ana, {
      type, entryId: p.entryId, proposalId: p.proposalId, ...(type === "reject" ? { reason: "Different climate" } : {}),
    });
    expect((await act("reject", lesson)).status).toBe(200);
    expect(await search("kale")).toEqual([]);
    expect((await act("accept", decision)).status).toBe(200);
    expect((await context("unrelated")).included).toMatchObject([{ required: true, text: expect.stringContaining("peppers") }]);
    const derived = await propose("preference", "Prefer radishes");
    expect(await search("radishes")).toHaveLength(1);
    expect((await s.call("DELETE", path + "/sources/" + source, s.ana)).status).toBe(200);
    expect(await search("radishes")).toEqual([]);
    expect((await s.call("GET", path + "/entries/" + derived.entryId, s.agent)).status).toBe(404);
    expect((await context("unrelated")).included).toMatchObject([{ required: true, text: expect.stringContaining("peppers") }]);
  });

  it("lets an agent propose and a person accept, and refuses anything else from the agent", async () => {
    const s = await seeded();
    const proposed = await s.call("POST", "/v1/spaces/garden/writes", s.agent, { type: "propose", kind: "lesson", text: "Short sessions work better", cites: [] });
    const { entryId, proposalId } = proposed.body as { entryId: string; proposalId: string };
    expect(proposed.body).toMatchObject({ ok: true, status: "proposed" });
    const recorded = await s.call("POST", "/v1/spaces/garden/writes", s.agent, { type: "record", kind: "decision", text: "Agents decide now", cites: [] });
    expect(recorded).toMatchObject({ status: 403, body: { code: "agents_propose" } });

    const inbox = (await s.call("GET", "/v1/spaces/garden/review", s.ana)).body.items as ReviewItem[];
    expect(inbox).toEqual([expect.objectContaining({ type: "proposal", entryId })]);
    const accepted = await s.call("POST", "/v1/spaces/garden/writes", s.ana, { type: "accept", entryId, proposalId });
    expect(accepted.body).toMatchObject({ status: "accepted", version: 1 });
    const entry = (await s.call("GET", `/v1/spaces/garden/entries/${entryId}`, s.ben)).body.entry as EntryView;
    expect(entry.current).toMatchObject({ author: { kind: "agent", name: "ben-claude", for: "ben" }, adoptedBy: { kind: "person", id: "ana" } });
  });

  it("refuses a proposal a person already rejected", async () => {
    const s = await seeded();
    const first = (await s.call("POST", "/v1/spaces/garden/writes", s.agent, { type: "propose", kind: "preference", text: "Meet every day", cites: [] })).body as { entryId: string; proposalId: string };
    await s.call("POST", "/v1/spaces/garden/writes", s.ana, { type: "reject", entryId: first.entryId, proposalId: first.proposalId, reason: "Too often" });
    const again = await s.call("POST", "/v1/spaces/garden/writes", s.agent, { type: "propose", kind: "preference", text: "meet every day.", cites: [] });
    expect(again).toMatchObject({ status: 409, body: { code: "already_rejected", detail: { reason: "Too often" } } });
  });
});

describe("searching history", () => {
  it("finds replaced, retired and rejected text, labeled with what each entry is now, and keeps it out of current entries", async () => {
    const s = await seeded();
    const write = async (token: string, body: object) => (await s.call("POST", "/v1/spaces/garden/writes", token, body)).body as { entryId: string; proposalId: string };
    const water = await write(s.ana, { type: "record", kind: "decision", text: "Water the beds every morning", cites: [] });
    await write(s.ben, { type: "correct", entryId: water.entryId, base: 1, text: "Water the beds every evening", cites: [] });
    const mulch = await write(s.ana, { type: "record", kind: "constraint", text: "Mulch the beds before frost", cites: [] });
    await write(s.ben, { type: "retire", entryId: mulch.entryId, base: 1, reason: "No frost this year" });
    const proposed = await write(s.agent, { type: "propose", kind: "preference", text: "Water the beds at noon", cites: [] });
    await write(s.ana, { type: "reject", entryId: proposed.entryId, proposalId: proposed.proposalId, reason: "Too hot then" });

    const found = (await s.call("GET", "/v1/spaces/garden/search?q=beds", s.agent)).body as { entries: { id: string; text: string }[]; history: object[] };
    expect(found.entries).toEqual([expect.objectContaining({ id: water.entryId, text: "Water the beds every evening" })]);
    expect(found.history).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ entryId: water.entryId, past: "replaced", version: 1, text: "Water the beds every morning", by: { kind: "person", id: "ana" }, now: { state: "active", version: 2 } }),
        expect.objectContaining({ entryId: mulch.entryId, past: "retired", version: 1, text: "Mulch the beds before frost", now: { state: "retired", version: 1 } }),
        expect.objectContaining({ entryId: proposed.entryId, past: "rejected", proposalId: proposed.proposalId, text: "Water the beds at noon", reason: "Too hot then" }),
      ]),
    );
    expect(found.history).toHaveLength(3);
    expect(found.history).not.toContainEqual(expect.objectContaining({ text: "Water the beds every evening" }));
  });
});

describe("withdrawing a source", () => {
  it("erases it everywhere, flags what cited it, and says who withdrew it when it's asked for or added again", async () => {
    const s = await seeded();
    const leaked = await s.add(s.ana, "https://example.com/budget-draft", "the numbers we shouldn't share");
    const other = await s.add(s.ben, "https://example.com/price-list");
    const both = (await s.call("POST", "/v1/spaces/garden/writes", s.ben, { type: "record", kind: "decision", text: "Buy seed in bulk", cites: [{ source: leaked, quote: "bulk saves a third" }, { source: other }] })).body as { entryId: string };

    expect(await s.call("DELETE", `/v1/spaces/garden/sources/${leaked}`, s.ben)).toMatchObject({ status: 403, body: { code: "not_yours" } });
    expect((await s.call("DELETE", `/v1/spaces/garden/sources/${leaked}`, s.ana)).body).toEqual({ ok: true, status: "withdrawn", id: leaked, citedBy: [both.entryId], messages: 0 });
    expect((await s.call("DELETE", `/v1/spaces/garden/sources/${leaked}`, s.ana)).body).toMatchObject({ status: "unchanged" });

    expect(JSON.stringify((await s.call("GET", "/v1/spaces/garden/all", s.ben)).body)).not.toMatch(/budget-draft|numbers we|bulk saves/);
    expect((await s.call("GET", "/v1/spaces/garden/review", s.ben)).body.items).toEqual([expect.objectContaining({ type: "stale_evidence", entryId: both.entryId, evidence: [{ saveId: leaked, status: "removed" }] })]);
    expect(JSON.stringify((await s.call("POST", "/v1/spaces/garden/context", s.agent, { task: "buy seed", budget: 500 })).body)).toContain("some of its evidence was withdrawn");
    expect(await s.call("GET", `/v1/spaces/garden/sources/${leaked}`, s.agent)).toMatchObject({ status: 404, body: { code: "withdrawn", message: expect.stringMatching(/withdrawn by ana/) } });
    expect(await s.call("POST", "/v1/spaces/garden/sources", s.agent, { url: "https://example.com/budget-draft" })).toMatchObject({ status: 409, body: { code: "withdrawn" } });

    await s.call("POST", "/v1/spaces/garden/writes", s.ben, { type: "correct", entryId: both.entryId, base: 1, text: "Buy seed in bulk", cites: [{ source: other }] });
    expect((await s.call("GET", "/v1/spaces/garden/review", s.ben)).body.items).toEqual([]);
  });

  it("lets a person withdraw what their own agent added", async () => {
    const s = await seeded();
    const added = await s.add(s.agent, "https://example.com/from-the-agent");
    expect((await s.call("DELETE", `/v1/spaces/garden/sources/${added}`, s.ben)).body).toMatchObject({ status: "withdrawn" });
  });
});

describe("credentials in what people add", () => {
  it("are removed from the link, the title and the note before anything is stored", async () => {
    const s = await seeded();
    await s.call("POST", "/v1/spaces/garden/sources", s.ana, { url: "https://ana:hunter22@example.com/report?token=hunter22&page=2", title: "Report api_key=hunter22", note: "password: hunter22" });
    const stored = JSON.stringify((await s.call("GET", "/v1/spaces/garden/sources", s.ana)).body);
    expect(stored).not.toContain("hunter22");
    expect(stored).toContain("page=2");
  });
});

describe("access", () => {
  it("keeps a space the token doesn't list out of reach, including its search", async () => {
    const s = await seeded();
    await s.call("POST", "/v1/spaces/ana-notes/sources", s.ana, { url: "https://example.com/private-plan", note: "only mine" });
    expect(await s.call("GET", "/v1/spaces/ana-notes/sources", s.ben)).toMatchObject({ status: 403, body: { code: "not_granted" } });
    expect(await s.call("GET", "/v1/spaces/ana-notes/search?q=plan", s.agent)).toMatchObject({ status: 403 });
    expect((await s.call("GET", "/v1/spaces/garden/search?q=private%20plan", s.ben)).body).toEqual({ sources: [], entries: [], history: [] });
    expect((await s.call("GET", "/v1/me", s.ben)).body.spaces).toEqual(["garden"]);
  });

  it("refuses the admin token outside /admin and a person's token at /mcp", async () => {
    const s = await seeded();
    expect(await s.call("GET", "/v1/me", ADMIN)).toMatchObject({ status: 403, body: { code: "admin_token" } });
    expect(await s.call("POST", "/mcp", ADMIN, {})).toMatchObject({ status: 403, body: { code: "admin_token" } });
    expect(await s.call("POST", "/mcp", s.ben, {})).toMatchObject({ status: 403, body: { code: "agent_token_required" } });
    expect(await s.call("GET", "/admin/tokens", s.ana)).toMatchObject({ status: 401 });
    expect(JSON.stringify((await s.call("GET", "/admin/tokens", ADMIN)).body)).not.toContain(s.ana);
  });

  it("denies the very next request after a token is revoked", async () => {
    const s = await seeded();
    expect((await s.call("GET", "/v1/me", s.agent)).status).toBe(200);
    await s.call("DELETE", `/admin/tokens/${s.agentId}`, ADMIN);
    expect(await s.call("GET", "/v1/me", s.agent)).toMatchObject({ status: 403, body: { code: "revoked" } });
    expect(await s.call("POST", "/mcp", s.agent, {})).toMatchObject({ status: 403, body: { code: "revoked" } });
  });
});

describe("context for a task", () => {
  it("puts binding knowledge first with its citations, and reports what it left out", async () => {
    const s = await seeded();
    const paper = await s.add(s.ana, "https://example.com/soil", "soil testing guide");
    await s.add(s.ana, "https://example.com/recipes", "dinner ideas");
    await s.call("POST", "/v1/spaces/garden/writes", s.ana, { type: "record", kind: "decision", text: "Test the soil before planting", cites: [{ source: paper }] });
    const limit = "Spend no more than the agreed amount on soil, seeds, tools and water this season, and write down every purchase with its price, its date and who bought it, so the shared budget stays easy to check.";
    await s.call("POST", "/v1/spaces/garden/writes", s.ben, { type: "record", kind: "constraint", text: limit, cites: [] });

    type Context = { status: string; usedTokens: number; included: { required: boolean; text: string }[]; citations: unknown[]; omitted: unknown[] };
    const result = (await s.call("POST", "/v1/spaces/garden/context", s.agent, { task: "plan the soil work", budget: 500 })).body as Context;
    expect(result.status).toBe("ok");
    expect(result.included.filter((item) => item.required)).toHaveLength(2);
    expect(result.included.map((item) => item.text).join("\n")).toContain("Test the soil before planting");
    expect(result.citations).toEqual([expect.objectContaining({ id: paper, url: "https://example.com/soil" })]);
    expect(result.omitted).toContainEqual(expect.objectContaining({ reason: "no_match" }));
    expect(result.usedTokens).toBeLessThanOrEqual(500);

    const tight = (await s.call("POST", "/v1/spaces/garden/context", s.agent, { task: "soil", budget: 50 })).body;
    expect(tight).toMatchObject({ status: "required_exceeds_budget" });
    expect(JSON.stringify(tight)).not.toContain("Test the soil");
    const preview = (await s.call("POST", "/v1/spaces/garden/context", s.agent, { task: "soil", budget: 50, partialRequired: true })).body;
    expect(preview).toMatchObject({ status: "required_exceeds_budget", partial: { usedTokens: expect.any(Number), included: [{ required: true, text: expect.stringContaining("Test the soil") }], omitted: [{ reason: "over_budget" }] } });
    expect(JSON.stringify(preview)).not.toContain(limit);
  });

  it("never squeezes a disputed decision into a hook without its objection", async () => {
    const s = await seeded();
    const record = async (kind: string, text: string, targets?: string[]) => {
      const response = await s.call("POST", "/v1/spaces/garden/writes", s.ana, { type: "record", kind, text, targets, cites: [] });
      expect(response.status).toBe(200);
      return String(response.body.entryId);
    };
    const decision = await record("decision", "Plant early");
    const objection = await record("objection", "Frost is still possible. ".repeat(10), [decision]);
    const constraint = await record("constraint", "Water weekly");
    const answer = await s.call("POST", "/v1/spaces/garden/context", s.agent, { task: "soil", budget: 50, partialRequired: true });
    expect(answer.body.partial).toMatchObject({
      included: [{ ref: constraint + "@1" }],
      omitted: [{ ref: decision + "@1" }, { ref: objection + "@1" }],
    });
    expect(JSON.stringify(answer.body)).not.toMatch(/Plant early|Frost/);
  });
});

describe("restarts", () => {
  it("reads back every acknowledged write from disk", async () => {
    const s = await seeded();
    const paper = await s.add(s.ana, "https://example.com/paper");
    const id = String((await s.call("POST", "/v1/spaces/garden/writes", s.ana, { type: "record", kind: "constraint", text: "Stay under budget", cites: [{ source: paper }] })).body.entryId);

    const again = await server(s.dataDir);
    const entry = (await again.call("GET", `/v1/spaces/garden/entries/${id}`, s.ben)).body.entry as EntryView;
    expect(entry.current?.text).toBe("Stay under budget");
    expect((await again.call("GET", "/v1/me", s.agent)).status).toBe(200);
  });
});

describe("MCP over HTTP", () => {
  it("serves an agent's tools to a real MCP client, as that agent", async () => {
    const s = await seeded();
    const paper = await s.add(s.ana, "https://example.com/compost", "compost basics");
    const listening = serve({ fetch: s.app.fetch, port: 0, hostname: "127.0.0.1" });
    await new Promise((resolve) => listening.once("listening", resolve));
    const { port } = listening.address() as AddressInfo;
    const client = new Client({ name: "test-agent", version: "1.0.0" });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${s.agent}` } } }));
      const tools = (await client.listTools()).tools.map((t) => t.name).sort();
      expect(tools).toEqual(["add_source", "capture", "contribute", "explore", "get_context", "list_entries", "list_spaces", "list_tags", "log", "propose", "read_entry", "read_source", "search", "tag_source"]);
      const log = await client.callTool({ name: "log", arguments: { space: "garden" } });
      expect(log.structuredContent).toMatchObject({ changes: [{ actor: "person:ana", op: "put", kind: "source", id: paper }] });
      expect((await client.callTool({ name: "log", arguments: { space: "ana-notes" } })).isError).toBe(true);
      const handoff = { type: "handoff", text: "Resume the compost trial with seedlings." };
      const add = await client.callTool({ name: "contribute", arguments: { space: "garden", item: handoff } });
      expect(add.structuredContent).toMatchObject({ status: "added" });
      const handoffs = await client.callTool({ name: "explore", arguments: { space: "garden", type: "handoffs" } });
      expect(handoffs.structuredContent).toMatchObject({ rows: [{ by: "ben-claude for ben", detail: handoff.text }] });
      expect((await client.callTool({ name: "explore", arguments: { space: "ana-notes", type: "handoffs" } })).isError).toBe(true);
      const report = { space: "garden", channel: "fieldlog", words: "Leave the seedlings in shade." };
      const capture = (input: object) => client.callTool({ name: "capture", arguments: { ...report, ...input } });
      const author = { kind: "agent", name: "ben-claude", for: "ben" };
      expect((await capture({})).structuredContent).toMatchObject({ status: "added", source: { addedBy: author, notes: [{ by: author, text: report.words, reportedVia: "fieldlog" }] } });
      expect((await capture({})).structuredContent).toMatchObject({ status: "unchanged" });
      expect((await capture({ url: "https://example.com/compost" })).structuredContent).toMatchObject({ status: "noted", source: { id: paper, addedBy: { id: "ana" } } });
      expect((await capture({ space: "ana-notes" })).isError).toBe(true);
      expect((await capture({ url: "secondary:local/spoof" })).isError).toBe(true);
      expect((await capture({ author: "ana" })).isError).toBe(true);

      const found = await client.callTool({ name: "search", arguments: { space: "garden", query: "compost" } });
      expect(JSON.stringify(found.structuredContent)).toContain(paper);
      const proposed = await client.callTool({ name: "propose", arguments: { space: "garden", kind: "lesson", text: "Turn the compost weekly", cites: [{ source: paper }] } });
      expect(proposed.structuredContent).toMatchObject({ ok: true, status: "proposed" });
      const blank = [{ kind: "lesson", text: "   " }, { kind: "lesson", text: "Rest the beds", cites: [{ source: paper, quote: " " }] }];
      for (const args of blank) expect((await client.callTool({ name: "propose", arguments: { space: "garden", ...args } })).isError).toBe(true);
      expect((await (await server(s.dataDir)).call("GET", "/v1/spaces/garden/all", s.ana)).status).toBe(200);
      const outside = await client.callTool({ name: "search", arguments: { space: "ana-notes", query: "anything" } });
      expect(outside.isError).toBe(true);
    } finally {
      await client.close();
      await new Promise((resolve) => listening.close(resolve));
    }
  });
});
