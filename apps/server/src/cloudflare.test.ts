// The server on Cloudflare's local runtime (workerd, through wrangler): the real Worker and Durable
// Object from wrangler.jsonc, reached over HTTP, with its database in a temp folder. Nothing here
// logs in, deploys or leaves the machine.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RETENTION } from "./sqlite-durable";

const ADMIN = "cf-admin-token-invented-for-tests-0123456789";
const CONFIG = join(dirname(fileURLToPath(import.meta.url)), "..", "wrangler.jsonc");
const dir = mkdtempSync(join(tmpdir(), "cf-"));
process.env.WRANGLER_SEND_METRICS = "false";
process.env.WRANGLER_LOG_PATH = join(dir, "logs");
const { unstable_startWorker } = await import("wrangler");
type Worker = Awaited<ReturnType<typeof unstable_startWorker>>;

const local = { hostname: "127.0.0.1", port: 0 };
const dev = (persist: string) => ({ persist, server: local, inspector: false as const, watch: false, logLevel: "error" as const });

/** The production Worker, with an invented admin token in a temp .dev.vars and its state in `state`. */
async function startServer(semantic = false): Promise<{ worker: Worker; url: string }> {
  const { name, main, compatibility_date, compatibility_flags, durable_objects, migrations } =
    JSON.parse(readFileSync(CONFIG, "utf8").replace(/^\s*\/\/.*$/gm, ""));
  const entry = join(dirname(CONFIG), main);
  const config = join(dir, "test-server.json");
  const fixture = join(dir, "binding.ts");
  if (semantic) {
    writeFileSync(fixture, `import worker, { SpaceServer as Server } from ${JSON.stringify(entry)};
      export default worker;
      export class SpaceServer extends Server {
        constructor(ctx, env) {
          super(ctx, { ...env, SECONDARY_AI_SPACES: "garden", AI: {
            async run(model, { text }) {
              return { data: text.map(words => {
                const row = Array(384).fill(0);
                row[/bicycle|bike/i.test(words) ? 0 : 1] = 1;
                return row;
              }) };
            }
          } });
        }
      }`);
  }
  writeFileSync(config, JSON.stringify({ name, main: semantic ? fixture : entry, compatibility_date, compatibility_flags, durable_objects, migrations }));
  const worker = await unstable_startWorker({ config, envFiles: [join(dir, ".dev.vars")], dev: dev(join(dir, "state")) });
  await worker.ready;
  return { worker, url: String(await worker.url).replace(/\/$/, "") };
}

/** Runs the SQLite the server's search index needs inside a Durable Object of its own. Never deployed. */
const PROBE = `export class Probe {
  constructor(ctx) { this.sql = ctx.storage.sql; }
  fetch() {
    const sql = this.sql;
    const result = (step) => { try { return { ok: true, value: step() }; } catch (error) { return { ok: false, value: String(error) }; } };
    return Response.json({
      contentless: result(() => sql.exec("CREATE VIRTUAL TABLE f USING fts5(title, body, content='', contentless_delete=1)").toArray()),
      secureDelete: result(() => sql.exec("INSERT INTO f(f, rank) VALUES('secure-delete', 1)").toArray()),
      bm25: result(() => {
        sql.exec("INSERT INTO f(rowid, title, body) VALUES (1, 'notes', 'compost compost compost'), (2, 'compost', 'notes')");
        return sql.exec("SELECT rowid FROM f WHERE f MATCH 'compost' ORDER BY bm25(f, 10.0, 1.0)").toArray().map((row) => row.rowid);
      }),
      deleted: result(() => {
        sql.exec("DELETE FROM f WHERE rowid = 2");
        return sql.exec("SELECT rowid FROM f WHERE f MATCH 'compost'").toArray().map((row) => row.rowid);
      }),
      vocab: result(() => {
        sql.exec("CREATE VIRTUAL TABLE v USING fts5vocab(f, row)");
        return sql.exec("SELECT term, doc FROM v WHERE term IN ('compost', 'notes') ORDER BY term").toArray();
      }),
      docsize: result(() => sql.exec("SELECT count(*) AS n FROM f_docsize").toArray()),
    });
  }
}
export default { fetch: (request, env) => env.PROBE.get(env.PROBE.idFromName("probe")).fetch(request) };
`;

async function startProbe(): Promise<Worker> {
  writeFileSync(join(dir, "probe.js"), PROBE);
  return unstable_startWorker({
    entrypoint: join(dir, "probe.js"),
    compatibilityDate: "2026-12-01",
    compatibilityFlags: ["nodejs_compat"],
    bindings: { PROBE: { type: "durable_object_namespace", class_name: "Probe" } },
    migrations: [{ tag: "v1", new_sqlite_classes: ["Probe"] }],
    dev: dev(join(dir, "probe-state")),
  });
}

let server: { worker: Worker; url: string };
let probe: Worker;
beforeAll(async () => {
  writeFileSync(join(dir, ".dev.vars"), `ADMIN_TOKEN=${ADMIN}\n`, { mode: 0o600 });
  [server, probe] = await Promise.all([startServer(), startProbe()]);
}, 60_000);
afterAll(async () => {
  await Promise.all([server?.worker.dispose(), probe?.dispose()]);
  rmSync(dir, { recursive: true, force: true });
});

async function call(method: string, path: string, token: string | null, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(`${server.url}${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const tokens = { ana: "", ben: "", agent: "", cy: "", cyAgent: "" };
const ids = { paper: "", mistake: "", heap: "" };

describe("the server on Cloudflare's local runtime", () => {
  it("answers health from the Durable Object's database", async () => {
    expect(await call("GET", "/health", null)).toMatchObject({ status: 200, body: { ok: true } });
  });

  it("lets the admin set up a space, two people and their tokens", async () => {
    expect((await call("POST", "/admin/spaces", ADMIN, { name: "garden" })).body).toEqual({ name: "garden", created: true });
    expect((await call("POST", "/admin/spaces", ADMIN, { name: "garden" })).body).toEqual({ name: "garden", created: false });
    for (const [id, name] of [["ana", "Ana"], ["ben", "Ben"]]) expect((await call("POST", "/admin/people", ADMIN, { id, name })).status).toBe(200);
    const issue = async (input: object) => String((await call("POST", "/admin/tokens", ADMIN, input)).body.token);
    tokens.ana = await issue({ person: "ana", spaces: ["garden"], owner: true });
    tokens.ben = await issue({ person: "ben", spaces: ["garden"] });
    tokens.agent = await issue({ person: "ben", agent: "ben-claude", spaces: ["garden"] });
    expect((await call("GET", "/v1/me", tokens.agent)).body).toMatchObject({ kind: "agent", person: "ben", spaces: ["garden"] });
  });

  it("keeps both people's notes on one source", async () => {
    const first = await call("POST", "/v1/spaces/garden/sources", tokens.ana, { url: "https://example.com/compost-paper", title: "Hot composting, measured", note: "the clearest account of turning a heap" });
    const second = await call("POST", "/v1/spaces/garden/sources", tokens.ben, { url: "https://example.com/compost-paper/", note: "the appendix has the temperatures" });
    expect(first.body).toMatchObject({ ok: true, status: "added" });
    expect(second.body).toMatchObject({ ok: true, status: "noted" });
    ids.paper = String((first.body.source as { id: string }).id);
    expect((second.body.source as { id: string }).id).toBe(ids.paper);
    const read = (await call("GET", `/v1/spaces/garden/sources/${ids.paper}`, tokens.ben)).body.source as { notes: { text: string }[] };
    expect(read.notes.map((n) => n.text)).toEqual(["the clearest account of turning a heap", "the appendix has the temperatures"]);
  });

  it("searches and gives context for a task", async () => {
    const found = (await call("GET", "/v1/spaces/garden/search?q=composting", tokens.ben)).body as { sources: { id: string }[] };
    expect(found.sources.map((s) => s.id)).toContain(ids.paper);
    /** A word only Ben's note has, stemmed: it's found through the FTS5 index, not the title. */
    const noted = (await call("GET", "/v1/spaces/garden/search?q=temperature", tokens.ana)).body as { sources: { id: string }[] };
    expect(noted.sources.map((s) => s.id)).toEqual([ids.paper]);
    const recorded = await call("POST", "/v1/spaces/garden/writes", tokens.ana, { type: "record", kind: "decision", text: "Turn the compost heap every week", cites: [{ source: ids.paper }] });
    expect(recorded.body).toMatchObject({ ok: true, status: "recorded" });
    const context = await call("POST", "/v1/spaces/garden/context", tokens.ben, { task: "plan the compost heap", budget: 2_000 });
    expect(context.status).toBe(200);
    expect(JSON.stringify(context.body)).toContain("Turn the compost heap every week");
  });

  it("logs each change by id and reads the space as it was at one", async () => {
    const log = (await call("GET", "/v1/spaces/garden/log?since=0", tokens.ben)).body as { changes: { seq: number; actor: string; op: string; kind: string; id: string }[]; last: number };
    expect(log.changes.map(({ actor, op, kind, id }) => [actor, op, kind, id]).slice(0, 2)).toEqual([
      ["person:ana", "put", "source", ids.paper],
      ["person:ben", "put", "source", ids.paper],
    ]);
    expect(log.last).toBe(log.changes.at(-1)?.seq);
    expect(JSON.stringify(log)).not.toContain("appendix");
    const first = log.changes[0]?.seq ?? 0;
    expect((await call("GET", `/v1/spaces/garden/log?since=${first}&limit=1`, tokens.ben)).body).toMatchObject({ changes: [{ seq: log.changes[1]?.seq }], last: log.last });

    const pinned = (await call("GET", `/v1/spaces/garden/sources/${ids.paper}?at=${first}`, tokens.ben)).body.source as { notes: { text: string }[] };
    expect(pinned.notes.map((n) => n.text)).toEqual(["the clearest account of turning a heap"]);
    const before = (await call("GET", `/v1/spaces/garden/search?q=temperature&at=${first}`, tokens.ben)).body as { sources: unknown[] };
    expect(before.sources).toEqual([]);
    expect(await call("GET", `/v1/spaces/garden/sources/${ids.paper}?at=${log.last + 1000}`, tokens.ben)).toMatchObject({ status: 404, body: { code: "unknown_change" } });
  });

  it("serves MCP to an agent token and refuses a person's token there", async () => {
    const client = new Client({ name: "ben-claude", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${tokens.agent}` } } }));
    try {
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual(expect.arrayContaining(["search", "get_context", "add_source", "propose"]));
      const found = await client.callTool({ name: "search", arguments: { space: "garden", query: "compost" } });
      expect(JSON.stringify(found.structuredContent)).toContain(ids.paper);
      const context = await client.callTool({ name: "get_context", arguments: { space: "garden", task: "compost heap", budget: 2_000 } });
      expect(JSON.stringify(context.structuredContent)).toContain("Turn the compost heap every week");
    } finally {
      await client.close();
    }
    const person = await call("POST", "/mcp", tokens.ana, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(person).toMatchObject({ status: 403, body: { code: "agent_token_required" } });
    expect((await call("POST", "/mcp", ADMIN, {})).status).toBe(403);
  });

  it("lets the owner invite a person, who joins with an agent, once", async () => {
    const invite = await call("POST", "/v1/invites", tokens.ana, { person: { id: "cy", name: "Cy" }, spaces: ["garden"] });
    expect(invite.body).toMatchObject({ code: expect.stringMatching(/^inv_[A-Za-z0-9_-]{32}$/) });
    expect((await call("POST", "/v1/invites", tokens.ben, { person: { id: "dee", name: "Dee" }, spaces: ["garden"] })).body).toMatchObject({ code: "not_owner" });
    const joined = await call("POST", "/v1/join", null, { code: invite.body.code, agents: ["cy-claude"] });
    expect(joined.body).toMatchObject({ person: { id: "cy", name: "Cy" }, spaces: ["garden"], agents: [{ agent: "cy-claude" }] });
    tokens.cy = String(joined.body.token);
    tokens.cyAgent = String((joined.body.agents as { token: string }[])[0]?.token);
    expect((await call("POST", "/v1/join", null, { code: invite.body.code })).body).toMatchObject({ code: "invalid_invite" });
    expect((await call("GET", "/v1/me", tokens.cyAgent)).body).toMatchObject({ kind: "agent", person: "cy", spaces: ["garden"] });
    const own = (await call("GET", "/v1/tokens", tokens.cy)).body;
    expect(JSON.stringify(own)).not.toContain(tokens.cy);
    expect((await call("POST", "/v1/spaces", tokens.ana, { name: "orchard" })).body).toMatchObject({ ok: true, status: "created" });
  });

  it("adds sources with tags and text, answers with related ones, and finds them by tag", async () => {
    const added = await call("POST", "/v1/spaces/garden/sources", tokens.cy, {
      url: "https://arxiv.org/abs/2612.00042",
      title: "Turning a compost heap",
      tags: ["Soil Science"],
      text: "How often a heap is turned decides how fast it composts.",
    });
    expect(added.body).toMatchObject({ ok: true, status: "added", source: { tags: ["paper", "soil-science"], text: expect.stringContaining("heap is turned"), textBy: { kind: "person", id: "cy" } } });
    expect((added.body.related as { id: string }[]).map((r) => r.id)).toContain(ids.paper);
    ids.heap = String((added.body.source as { id: string }).id);
    const tagged = (await call("GET", "/v1/spaces/garden/search?q=&tag=paper&tag=soil-science", tokens.ben)).body as { sources: { id: string; text?: string }[] };
    expect(tagged.sources.map((s) => s.id)).toEqual([ids.heap]);
    const worded = (await call("GET", "/v1/spaces/garden/search?q=turned&tag=soil-science", tokens.ben)).body as { sources: { id: string; snippet?: string; text?: string }[] };
    expect(worded.sources).toMatchObject([{ id: ids.heap, snippet: expect.stringContaining("turned") }]);
    expect(worded.sources[0]?.text).toBeUndefined();
    expect((await call("GET", "/v1/spaces/garden/tags", tokens.ben)).body).toEqual({ tags: [{ tag: "paper", count: 1 }, { tag: "soil-science", count: 1 }] });
    expect((await call("POST", "/v1/spaces/garden/sources", tokens.cy, { url: "https://example.com/x", tags: ["no/slash"] })).body).toMatchObject({ code: "invalid_tag" });
    const log = (await call("GET", "/v1/spaces/garden/log?since=0&limit=1000", tokens.cy)).body as { changes: { actor: string; op: string; kind: string; id: string }[] };
    expect(log.changes).toEqual(expect.arrayContaining([expect.objectContaining({ actor: "person:cy", op: "put", kind: "source", id: ids.heap })]));
    expect(JSON.stringify(log)).not.toContain("composts");
  });

  it("lets an agent add with text and tags, tag, list tags and read the log over MCP", async () => {
    const client = new Client({ name: "cy-claude", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${tokens.cyAgent}` } } }));
    try {
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual(expect.arrayContaining(["log", "list_tags", "tag_source"]));
      const added = await client.callTool({ name: "add_source", arguments: { space: "garden", url: "https://github.com/example/heap-logger", title: "Heap logger", tags: ["tools"], text: "Logs a heap's turns." } });
      const source = (added.structuredContent as { source: { id: string; tags: string[]; textBy: unknown } }).source;
      expect(source).toMatchObject({ tags: ["repo", "tools"], textBy: { kind: "agent", name: "cy-claude", for: "cy" } });
      const tagged = await client.callTool({ name: "tag_source", arguments: { space: "garden", id: source.id, add: ["soil-science"], remove: ["tools"] } });
      expect(tagged.structuredContent).toMatchObject({ ok: true, status: "tagged", source: { tags: ["repo", "soil-science"] } });
      expect((await client.callTool({ name: "list_tags", arguments: { space: "garden" } })).structuredContent).toMatchObject({ tags: [{ tag: "soil-science", count: 2 }, { tag: "paper", count: 1 }, { tag: "repo", count: 1 }] });
      const found = await client.callTool({ name: "search", arguments: { space: "garden", query: "", tag: ["repo"] } });
      expect((found.structuredContent as { sources: { id: string }[] }).sources.map((s) => s.id)).toEqual([source.id]);
      const log = (await client.callTool({ name: "log", arguments: { space: "garden", limit: 1000 } })).structuredContent as { changes: { actor: string; id: string }[] };
      expect(log.changes).toEqual(expect.arrayContaining([expect.objectContaining({ actor: "agent:cy-claude@cy", id: source.id })]));
    } finally {
      await client.close();
    }
  });

  it("limits failed sign-ins by the address CF-Connecting-IP gives", async () => {
    const from = (address: string) => ({ "cf-connecting-ip": address });
    for (let n = 0; n < 20; n++) expect((await call("GET", "/v1/me", `sec_wrong-${String(n).padStart(12, "0")}`, undefined, from("203.0.113.7"))).status).toBe(401);
    const blocked = await call("GET", "/v1/me", tokens.ben, undefined, from("203.0.113.7"));
    expect(blocked).toMatchObject({ status: 429, body: { code: "rate_limited" } });
    expect((await call("GET", "/v1/me", tokens.ben, undefined, from("203.0.113.8"))).status).toBe(200);
  });

  it("keeps everything across a restart of the runtime", async () => {
    await server.worker.dispose();
    expect(readdirSync(join(dir, "state"), { recursive: true }).map(String).some((file) => file.endsWith(".sqlite"))).toBe(true);
    server = await startServer();
    const read = (await call("GET", `/v1/spaces/garden/sources/${ids.paper}`, tokens.ana)).body.source as { notes: unknown[] };
    expect(read.notes).toHaveLength(2);
    expect((await call("GET", "/v1/me", tokens.agent)).status).toBe(200);
  }, 30_000);

  it("withdraws a source from every read and says the host retains its history", async () => {
    const added = await call("POST", "/v1/spaces/garden/sources", tokens.ana, { url: "https://example.com/added-by-mistake", note: "a wrong link about vermiculite" });
    ids.mistake = String((added.body.source as { id: string }).id);
    const found = async () => ((await call("GET", "/v1/spaces/garden/search?q=vermiculite", tokens.ben)).body as { sources: { id: string }[] }).sources.map((s) => s.id);
    expect(await found()).toEqual([ids.mistake]);
    const { last } = (await call("GET", "/v1/spaces/garden/log", tokens.ben)).body as { last: number };
    const withdrawn = await call("DELETE", `/v1/spaces/garden/sources/${ids.mistake}`, tokens.ana);
    expect(withdrawn.body).toMatchObject({ ok: true, status: "withdrawn", id: ids.mistake, retained: RETENTION });
    expect((await call("GET", `/v1/spaces/garden/sources/${ids.mistake}`, tokens.ben)).body).toMatchObject({ code: "withdrawn" });
    expect(await found()).toEqual([]);
    /** Reading the space as it was before the withdrawal doesn't bring the text back. */
    expect((await call("GET", `/v1/spaces/garden/sources/${ids.mistake}?at=${last}`, tokens.ben)).body).toMatchObject({ code: "withdrawn" });
    expect(((await call("GET", `/v1/spaces/garden/search?q=vermiculite&at=${last}`, tokens.ben)).body as { sources: unknown[] }).sources).toEqual([]);
    const log = (await call("GET", `/v1/spaces/garden/log?since=${last}`, tokens.ben)).body as { changes: { op: string; kind: string; id: string }[] };
    expect(log.changes.map(({ op, kind, id }) => [op, kind, id])).toEqual(expect.arrayContaining([["remove", "source", ids.mistake]]));
    expect(JSON.stringify(log)).not.toContain("vermiculite");
    expect((await call("POST", "/v1/spaces/garden/sources", tokens.ben, { url: "https://example.com/added-by-mistake" })).status).toBe(409);
  });

  it("keeps the index and the log across another restart, without the withdrawn text", async () => {
    await server.worker.dispose();
    server = await startServer();
    const search = async (q: string) => ((await call("GET", `/v1/spaces/garden/search?q=${q}`, tokens.ben)).body as { sources: { id: string }[] }).sources.map((s) => s.id);
    expect(await search("vermiculite")).toEqual([]);
    expect(await search("temperature")).toEqual([ids.paper]);
    const log = (await call("GET", "/v1/spaces/garden/log", tokens.ben)).body as { changes: { op: string; id: string }[] };
    expect(log.changes.some((c) => c.op === "remove" && c.id === ids.mistake)).toBe(true);
  }, 30_000);

  it("runs inference on a Durable Object alarm, keeps vectors on restart and erases them on opt-out", async () => {
    const source = await call("POST", "/v1/spaces/garden/sources", tokens.ana, { url: "https://example.com/road", title: "bike" });
    const id = (source.body.source as { id: string }).id;
    const found = async () => (await call("GET", "/v1/spaces/garden/search?q=bicycle", tokens.agent)).body.sources;
    const status = async () => (await call("GET", "/v1/me?index=1", tokens.agent)).body;
    expect(await found()).toEqual([]);
    await server.worker.dispose();
    server = await startServer(true);
    await expect.poll(status, { timeout: 10_000 }).toMatchObject({ semantic: "ready", workersAiSpaces: ["garden"] });
    expect(await found()).toMatchObject([{ id }]);
    await server.worker.dispose();
    server = await startServer(true);
    expect(await found()).toMatchObject([{ id }]);
    await server.worker.dispose();
    server = await startServer();
    expect(await status()).toMatchObject({ semantic: "off" });
    expect(await found()).toEqual([]);
  }, 45_000);

  it("keeps questions and handoffs searchable across a local Worker restart", async () => {
    const post = (input: object, token = tokens.ana) => call("POST", "/v1/spaces/garden/contributions", token, input);
    const explore = (type: string) => call("POST", "/v1/spaces/garden/insights", tokens.agent, { type });
    const ask = await post({ type: "question", text: "How warm is the compost heap?" });
    expect(ask.status).toBe(200);
    const report = await post({ type: "handoff", text: "Measure the compost heap tomorrow." }, tokens.agent);
    expect(report.status).toBe(200);
    await server.worker.dispose();
    server = await startServer();
    expect(JSON.stringify((await explore("questions")).body)).toContain(ask.body.id);
    expect((await explore("handoffs")).body).toMatchObject({ rows: [{ ref: report.body.id }] });
    const answer = { type: "answer", source: ask.body.id, ref: ids.paper };
    expect((await post(answer, tokens.agent)).status).toBe(403);
    expect((await post(answer, tokens.ben)).status).toBe(200);
    expect((await explore("questions")).body).toMatchObject({ rows: [] });
    await post({ type: "flag", source: ids.paper, status: "outdated" });
    expect(JSON.stringify((await explore("questions")).body)).toContain("answer reported outdated");
  }, 30_000);

  it("has the SQLite the search index needs: contentless FTS5 with delete, secure-delete, weighted bm25 and term counts", async () => {
    const result = (await (await probe.fetch("http://probe/")).json()) as Record<string, { ok: boolean; value: unknown }>;
    expect(result).toEqual({
      contentless: { ok: true, value: [] },
      secureDelete: { ok: true, value: [] },
      bm25: { ok: true, value: [2, 1] },
      deleted: { ok: true, value: [1] },
      vocab: { ok: true, value: [{ term: "compost", doc: 1 }, { term: "notes", doc: 1 }] },
      docsize: { ok: true, value: [{ n: 1 }] },
    });
  });
});
