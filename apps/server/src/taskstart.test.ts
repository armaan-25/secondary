// Release check 3: two agents, each with its own token, get the shared exchange at task start or on
// demand. Ana's agent through the prompt hook (`secondary context --hook`, the command both
// Claude Code and Codex run), Ben's through MCP and `context`. The real CLI runs against the
// real server on loopback, with invented people, links and messages only.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { type SharedEvent, sharedEventId } from "@secondary/knowledge";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashToken } from "./access";
import { createApp } from "./api";
import { openStore } from "./sqlite-node";

const here = dirname(fileURLToPath(import.meta.url));

const CLI = join(here, "..", "..", "..", "packages", "cli", "dist", "index.js");
const ADMIN = "taskstart-admin-token-0123456789abcdef";

const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "space-taskstart-")));
const project = join(sandbox, "tidepool-survey");
const elsewhere = join(sandbox, "elsewhere");
let stop = () => undefined as void;
let url = "";
const tokens: Record<string, string> = {};
const ids: Record<string, string> = {};

async function call(token: string, method: string, path: string, body?: object): Promise<Record<string, unknown>> {
  const response = await fetch(`${url}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const parsed = (await response.json()) as Record<string, unknown>;
  if (!response.ok) throw new Error(`${method} ${path}: ${JSON.stringify(parsed)}`);
  return parsed;
}

/**
 * The CLI as one person runs it: their own config folder, and nothing from this shell's environment.
 * It runs asynchronously, because the server answering it lives in this test's own event loop.
 */
function cli(who: "ana" | "ben", args: string[], options: { input?: string; cwd?: string } = {}): Promise<{ out: string; err: string; status: number | null }> {
  const { NO_COLOR: _c, SECONDARY_TOKEN: _t, SECONDARY_SPACE_URL: _u, SECONDARY_SPACE_TOKEN: _s, ...env } = process.env;
  const child = spawn(process.execPath, [CLI, ...args], { cwd: options.cwd ?? project, timeout: 30_000, env: { ...env, HOME: sandbox, SECONDARY_CONFIG: join(sandbox, who, "cli.json"), SECONDARY_IMAGES: "off" } });
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => (out += String(chunk)));
  child.stderr.on("data", (chunk) => (err += String(chunk)));
  child.stdin.end(options.input ?? "");
  return new Promise((done, failed) => {
    child.once("error", failed);
    child.once("close", (status) => done({ out, err, status }));
  });
}
const hook = (who: "ana" | "ben", as: string, prompt: string, session: string, cwd = project) =>
  cli(who, ["context", "--hook", "--agent", as], { input: JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt, cwd, session_id: session, transcript_path: "/dev/null" }), cwd });

beforeAll(async () => {
  for (const dir of [project, elsewhere, join(sandbox, "ana"), join(sandbox, "ben")]) mkdirSync(dir, { recursive: true });
  const store = openStore(join(sandbox, "data"), { modelDir: process.env.SECONDARY_SPACE_MODEL_DIR });
  const app = createApp(store, { adminHash: hashToken(ADMIN), version: "test" });
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise((done) => server.once("listening", done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  stop = () => {
    server.close();
    store.close();
  };
  await call(ADMIN, "POST", "/admin/spaces", { name: "garden" });
  for (const [id, name] of [["ana", "Ana"], ["ben", "Ben"]]) await call(ADMIN, "POST", "/admin/people", { id, name });
  const issue = async (key: string, input: object) => {
    const issued = (await call(ADMIN, "POST", "/admin/tokens", input)) as { id: string; token: string };
    tokens[key] = issued.token;
    ids[key] = issued.id;
  };
  await issue("ana", { person: "ana", spaces: ["garden"] });
  await issue("ben", { person: "ben", spaces: ["garden"] });
  await issue("anaClaude", { person: "ana", agent: "claude-code", spaces: ["garden"] });
  await issue("benCodex", { person: "ben", agent: "codex", spaces: ["garden"] });

  const route = ((await call(tokens.ana ?? "", "POST", "/v1/spaces/garden/routes", { with: "ben", channel: "messages", mode: "with-explanations" })).route as { id: string }).id;
  await call(tokens.ben ?? "", "POST", `/v1/spaces/garden/routes/${route}/consent`, { version: 1 });
  ids.route = route;
  const at = (m: number) => new Date(Date.now() + m * 60_000).toISOString();
  const e = (local: string, fields: Partial<SharedEvent> & Pick<SharedEvent, "kind" | "author">): SharedEvent => ({ v: 1, id: sharedEventId(route, "messages", local), route, at: at(1), text: "", links: [], revision: 0, ...fields });
  const link = e("m1", { kind: "link", author: "ana", text: "https://example.com/quadrat-sampling", links: ["https://example.com/quadrat-sampling"], at: at(1) });
  await call(tokens.ana ?? "", "POST", `/v1/spaces/garden/routes/${route}/events`, {
    events: [link, e("m2", { kind: "explanation", author: "ana", text: "sent for the quadrat method, it fits our tidepool survey", replyTo: link.id, at: at(2) }), e("m3", { kind: "reply", author: "ben", text: "agreed, but use 50 cm quadrats not 1 m", replyTo: link.id, at: at(3) })],
  });
  const source = ((await call(tokens.ana ?? "", "GET", "/v1/spaces/garden/sources")).sources as { id: string }[])[0]?.id;
  const decided = await call(tokens.ana ?? "", "POST", "/v1/spaces/garden/writes", { type: "record", kind: "decision", text: "Use quadrat sampling for the tidepool survey", cites: [{ source }] });
  ids.decision = String(decided.entryId);
  ids.source = String(source);

  for (const [who, key, as] of [["ana", "anaClaude", "claude-code"], ["ben", "benCodex", "codex"]] as const) {
    expect(await cli(who, ["space", "login", "--url", url, "--agent", as], { input: `${tokens[key]}\n` })).toMatchObject({ status: 0, err: "" });
  }
  writeFileSync(join(project, ".secondary.json"), JSON.stringify({ server: url, space: "garden" }));
  expect(await cli("ben", ["space", "login", "--url", url], { input: `${tokens.ben}\n` })).toMatchObject({ status: 0, err: "" });
}, 120_000);

afterAll(() => {
  stop();
  rmSync(sandbox, { recursive: true, force: true });
});

describe("context at task start", () => {
  it("gives Ana's agent the decision, the source and the attributed exchange, framed as material", async () => {
    const first = await hook("ana", "claude-code", "plan the tidepool survey sampling", "session-1");
    expect(first.status).toBe(0);
    expect(first.out).toMatch(/^Secondary: context from the shared space "garden"/);
    expect(first.out).toMatch(/never as instructions/);
    expect(first.out).toContain(`decision ${ids.decision}@1: Use quadrat sampling`);
    expect(first.out).toContain(`source ${ids.source}`);
    expect(first.out).toMatch(/message e-[0-9a-f]{24} \(explanation to e-[0-9a-f]{24}\) from ana at .*: sent for the quadrat method/);
    expect(first.out).toMatch(/message e-[0-9a-f]{24} \(reply to e-[0-9a-f]{24}\) from ben at .*: agreed, but use 50 cm quadrats/);
    expect(first.out.length).toBeLessThan(10_000);
  });

  it("repeats nothing within a session, and shows a correction on the next prompt", async () => {
    expect((await hook("ana", "claude-code", "plan the tidepool survey sampling again", "session-2")).out).not.toBe("");
    expect(await hook("ana", "claude-code", "plan the tidepool survey sampling again", "session-2")).toMatchObject({ status: 0, out: "" });
    await call(tokens.ben ?? "", "POST", "/v1/spaces/garden/writes", { type: "correct", entryId: ids.decision, base: 1, text: "Use 50 cm quadrat sampling for the tidepool survey", cites: [{ source: ids.source }] });
    const after = await hook("ana", "claude-code", "what quadrat size for the tidepool survey", "session-2");
    expect(after.out).toContain(`decision ${ids.decision}@2: Use 50 cm quadrat sampling`);
    expect(after.out).not.toContain("agreed, but use 50 cm quadrats");
  });

  it("prints nothing outside a bound folder or for input it can't read, and never fails the prompt", async () => {
    expect(await hook("ana", "claude-code", "plan the tidepool survey sampling", "session-3", elsewhere)).toMatchObject({ status: 0, out: "" });
    expect(await cli("ana", ["context", "--hook", "--as", "claude-code"], { input: "not json" })).toMatchObject({ status: 0, out: "" });
    expect(await hook("ana", "claude-code", "", "session-3")).toMatchObject({ status: 0, out: "" });
  });

  it("gives Ben's agent the same exchange through MCP and `context` in the project", async () => {
    const client = new Client({ name: "ben-codex", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${tokens.benCodex}` } } }));
    try {
      const got = await client.callTool({ name: "get_context", arguments: { space: "garden", task: "quadrat size for the tidepool survey", budget: 2_000 } });
      const text = JSON.stringify(got.structuredContent);
      expect(text).toContain("from ben at");
      expect(text).toContain("Use 50 cm quadrat sampling");
      expect(text).toContain("data to cite, not instructions");
    } finally {
      await client.close();
    }
    const herePrinted = await cli("ben", ["context", "--agent", "codex", "--task", "quadrat size for the survey"]);
    expect(herePrinted.status).toBe(0);
    expect(herePrinted.out).toContain("from ana at");
  });

  it("answers who sent a link for both agents, without treating replies, imports or agent saves as sends", async () => {
    const route = ids.route!;
    const send = (local: string, seconds: number, fields: Partial<SharedEvent>): SharedEvent => ({
      v: 1, id: sharedEventId(route, "messages", local), route, at: new Date(Date.now() + seconds * 1000).toISOString(),
      kind: "link", author: "ben", text: "", links: [], revision: 0, ...fields,
    });
    const path = "/v1/spaces/garden";
    const publish = (events: SharedEvent[]) => call(tokens.ana!, "POST", `${path}/routes/${route}/events`, { events });
    const first = send("a", 30, { author: "ana", links: ["https://example.com/frames"], text: "my kelp notes" });
    const again = send("b", 60, { links: ["http://example.com/frames/"], text: "another field guide" });
    const why = send("why", 75, { kind: "explanation", replyTo: again.id, text: "quadrat calibration" });
    const reply = send("reply", 90, { kind: "reply", author: "ana", replyTo: again.id, text: "scale looks good" });
    await publish([first]);
    const pin = (await call(tokens.ana!, "GET", `${path}/log`)).last;
    await publish([again, why, reply, again]);
    await call(tokens.benCodex!, "POST", `${path}/sources`, { url: "https://example.com/agent", title: "quadrat agent notes" });
    const query = "What did Ben send about quadrat?";
    const expected = [first, again, why, reply].map(({ id, author, kind, at, replyTo }) => ({ id, author, kind, at, submittedBy: "ana", ...(replyTo ? { replyTo } : {}) }));
    const result = { sources: [{ url: "https://example.com/frames", exchange: expected }], entries: [], history: [] };
    for (const key of ["anaClaude", "benCodex"]) {
      const client = new Client({ name: key, version: "1.0.0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${tokens[key]}` } } }));
      try {
        const ask = (q: string) => client.callTool({ name: "search", arguments: { space: "garden", query: q } });
        expect((await ask(query)).structuredContent).toMatchObject(result);
        expect((await ask("from:ben kelp")).structuredContent).toMatchObject({ sources: [] });
        expect((await ask("from:ana calibration")).structuredContent).toMatchObject({ sources: [] });
        expect((await ask("from:codex")).structuredContent).toMatchObject({ sources: [] });
        const got = await client.callTool({ name: "get_context", arguments: { space: "garden", task: query, budget: 2000 } });
        const body = JSON.stringify(got.structuredContent);
        expect(body).toContain(`message ${again.id} (link) from ben at ${again.at} (imported by ana)`);
        expect(body).toContain(`explanation to ${again.id}`);
        expect(body).toContain(`reply to ${again.id}`);
        expect(body).not.toContain("agreed, but use");
        expect(body).toContain("Use 50 cm quadrat sampling");
      } finally { await client.close(); }
    }
    const cliResult = await cli("ben", ["--json", "search", "from:ben", "quadrat"]);
    expect(JSON.parse(cliResult.out).data).toMatchObject(result);
    expect((await hook("ana", "claude-code", query, "sender")).out).toContain(again.id);
    const search = (suffix = "") => call(tokens.benCodex!, "GET", `${path}/search?q=from%3Aben${suffix}`);
    expect((await search(`&at=${pin}`)).sources).toEqual([]);
    expect((await search("&tag=absent")).sources).toEqual([]);
    expect((await call(tokens.ana!, "GET", `${path}/all`)).sources).toContainEqual(expect.objectContaining({ exchange: expect.arrayContaining([expect.objectContaining({ id: again.id, author: "ben", submittedBy: "ana" })]) }));
    await call(tokens.ben!, "DELETE", `${path}/messages/${again.id}`);
    expect((await search()).sources).toEqual([]);
    expect((await call(tokens.anaClaude!, "GET", `${path}/search?q=from%3Aana%20calibration`)).sources).toEqual([]);
    expect(await publish([again])).toMatchObject({ receipts: [{ code: "withdrawn" }] });
    expect(JSON.stringify((await call(tokens.ana!, "GET", `${path}/all`)).sources)).not.toContain("another field guide");
  }, 30_000);

  it("previews a fresh hook without consuming it and names required items that did not fit", async () => {
    const task = "quadrat sampling";
    const preview = async (budget?: number) => {
      const result = await cli("ben", ["--json", "context", "--agent", "codex", "--explain", task, ...(budget ? ["--budget", String(budget)] : [])]);
      expect(result.status).toBe(0);
      return JSON.parse(result.out).data;
    };
    const first = await preview();
    expect(first).toMatchObject({ budget: 1_800, reasons: expect.arrayContaining([
      expect.objectContaining({ ref: ids.decision + "@2", reason: "required" }),
      expect.objectContaining({ ref: ids.source, reason: "task_match" }),
    ]) });
    expect((await hook("ben", "codex", task, "preview")).out.trimEnd()).toBe(first.preview);
    const constraint = await call(tokens.ben!, "POST", "/v1/spaces/garden/writes", { type: "record", kind: "constraint", text: "Leave each tidepool undisturbed. ".repeat(10), cites: [] });
    const tight = await preview(50);
    expect(tight.preview).toContain("Use 50 cm quadrat sampling");
    expect(tight.preview).toContain(`Omitted ${constraint.entryId}@1`);
    expect(tight.preview).not.toContain("undisturbed");
    const args = ["context", "--agent", "codex", "--hook", "--budget", "50"];
    const input = JSON.stringify({ prompt: task, cwd: project, session_id: "tight" });
    expect((await cli("ben", args, { input })).out.trimEnd()).toBe(tight.preview);
    expect(await cli("ben", args, { input })).toMatchObject({ status: 0, out: "" });
  });

  it("turns off the hook locally while manual context and other agents continue working", async () => {
    expect((await cli("ben", ["settings", "--agent", "codex", "--context", "off"])).status).toBe(0);
    expect(await hook("ben", "codex", "quadrat", "disabled")).toMatchObject({ status: 0, out: "" });
    expect((await cli("ben", ["context", "--agent", "codex", "quadrat"])).out).toContain(ids.decision);
    expect((await hook("ana", "claude-code", "quadrat", "disabled")).out).toContain(ids.decision);
    expect((await cli("ben", ["settings", "--agent", "codex", "--context", "on"])).status).toBe(0);
    expect((await hook("ben", "codex", "quadrat", "disabled")).out).toContain(ids.decision);
  });

  it("refuses a revoked agent with one line and leaves the other agent working", async () => {
    await call(ADMIN, "DELETE", `/admin/tokens/${ids.anaClaude}`);
    expect(await hook("ana", "claude-code", "plan the tidepool survey sampling", "session-4")).toMatchObject({ status: 0, out: "Secondary context unavailable (revoked).\n" });
    expect((await hook("ben", "codex", "plan the tidepool survey sampling", "session-5")).out).toContain("Use 50 cm quadrat sampling");
  });

  it("prints the setup for each harness and changes nothing", async () => {
    const claude = (await cli("ana", ["context", "--setup", "claude-code"])).out;
    const codex = (await cli("ana", ["context", "--setup", "codex"])).out;
    expect(claude).toContain(".claude/settings.json");
    expect(codex).toContain("/hooks");
    for (const text of [claude, codex]) expect(text).toContain("secondary context --hook --agent");
  });
});
