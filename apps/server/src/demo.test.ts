// The v1 demo from SPEC.md, run against real processes: the server started the way it's deployed,
// the real `secondary` CLI, a real MCP client over HTTP, the stdio bridge, and a killed server
// that is started again. Two invented people, Ana and Ben, and invented links only.
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));

const SERVER = join(here, "main.ts");
const CLI = join(here, "..", "..", "..", "packages", "cli", "dist", "index.js");
const ADMIN = "demo-admin-token-0123456789abcdef";

const sandbox = mkdtempSync(join(tmpdir(), "space-demo-"));
const dataDir = join(sandbox, "data");
let server: ChildProcess | undefined;
let url = "";

afterAll(() => {
  server?.kill("SIGKILL");
  rmSync(sandbox, { recursive: true, force: true });
});

async function startServer(port = 0): Promise<void> {
  /** Node itself, with tsx as a loader, so the process killed below is the server and not a wrapper around it. */
  const child = spawn(process.execPath, ["--import", "tsx", SERVER], { cwd: join(here, ".."), env: { ...process.env, HOME: sandbox, SECONDARY_SERVER_DATA: dataDir, SECONDARY_ADMIN_TOKEN: ADMIN, PORT: String(port) }, stdio: ["ignore", "pipe", "inherit"] });
  server = child;
  const lines = createInterface({ input: child.stdout ?? process.stdin });
  for await (const line of lines) {
    const match = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(line);
    if (match?.[1]) {
      url = match[1];
      return;
    }
  }
  throw new Error("The server exited before listening.");
}

type Ran = { code: number; data: Record<string, unknown>; stderr: string };

/** Runs the real CLI. Not a terminal, so it prints `{schemaVersion, data}` JSON. */
function secondary(token: { person?: string; admin?: true }, ...args: string[]): Promise<Ran> {
  const env = { ...process.env, HOME: sandbox, SECONDARY_SPACE_URL: url, ...(token.person ? { SECONDARY_SPACE_TOKEN: token.person } : {}), ...(token.admin ? { SECONDARY_SPACE_ADMIN_TOKEN: ADMIN } : {}) };
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { env }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
      const parsed = stdout.trim() ? (JSON.parse(stdout) as { data: Record<string, unknown> }) : { data: {} };
      resolve({ code, data: parsed.data, stderr });
    });
  });
}

async function ok(token: { person?: string; admin?: true }, ...args: string[]) {
  const ran = await secondary(token, ...args);
  if (ran.code !== 0) throw new Error(`secondary ${args.join(" ")} exited ${ran.code}: ${ran.stderr}`);
  return ran.data;
}

async function agentClient(token: string) {
  const client = new Client({ name: "bens-agent", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return client;
}

/** The stdio bridge, as an agent host without HTTP support would start it. */
async function throughBridge(token: string, messages: object[]): Promise<Record<string, unknown>[]> {
  const child = spawn(process.execPath, [CLI, "mcp", "--remote", url], { env: { ...process.env, HOME: sandbox, SECONDARY_SPACE_TOKEN: token }, stdio: ["pipe", "pipe", "inherit"] });
  const replies: Record<string, unknown>[] = [];
  const done = new Promise<void>((resolve) => {
    createInterface({ input: child.stdout ?? process.stdin }).on("line", (line) => replies.push(JSON.parse(line) as Record<string, unknown>));
    child.on("close", () => resolve());
  });
  for (const message of messages) child.stdin?.write(`${JSON.stringify(message)}\n`);
  child.stdin?.end();
  await done;
  return replies;
}

const text = (result: unknown) => JSON.stringify(result);

describe("the v1 demo", { timeout: 120_000 }, () => {
  it("runs end to end for two people and an agent", async () => {
    await startServer();
    for (const space of ["garden", "ana-notes"]) await ok({ admin: true }, "space", "admin", "create", space);
    await ok({ admin: true }, "space", "admin", "person", "ana", "Ana");
    await ok({ admin: true }, "space", "admin", "person", "ben", "Ben");
    const ana = String((await ok({ admin: true }, "space", "admin", "token", "ana", "--spaces", "garden", "ana-notes")).token);
    const ben = String((await ok({ admin: true }, "space", "admin", "token", "ben", "--spaces", "garden")).token);
    const agentIssued = await ok({ admin: true }, "space", "admin", "token", "ben", "--spaces", "garden", "--agent", "bens-agent");
    const agent = String(agentIssued.token);

    // 1. Ana adds two sources with notes, and Ben adds one.
    const soil = (await ok({ person: ana }, "add", "https://example.com/soil-guide", "the", "clearest", "soil", "testing", "guide", "--space", "garden")).source as { id: string };
    await ok({ person: ana }, "add", "https://example.com/seed-catalog", "seeds", "we", "liked", "--space", "garden");
    const compost = (await ok({ person: ben }, "add", "https://example.com/compost", "compost", "basics", "--space", "garden")).source as { id: string };
    await ok({ person: ana }, "add", "https://example.com/private-plan", "only", "for", "me", "--space", "ana-notes");

    // 2. Ana records a decision citing one of them.
    const decided = await ok({ person: ana }, "space", "decide", "garden", "Test", "the", "soil", "before", "planting", "--cite", soil.id);
    const decision = String(decided.entryId);
    expect(decided).toMatchObject({ status: "recorded", version: 1 });

    // 3. Ben's agent asks for context within a budget, and gets the decision with its citation.
    const client = await agentClient(agent);
    if (process.env.SECONDARY_SPACE_MODEL_DIR) {
      const repair = await ok({ person: ana }, "add", "https://example.com/workshop", "Repairing a broken bicycle chain", "--space", "garden", "--tag", "workshop");
      const id = (repair.source as { id: string }).id;
      const query = "fixing a damaged bike";
      expect(await ok({ person: ben }, "search", query, "--space", "garden", "--tag", "workshop")).toMatchObject({ sources: [{ id }] });
      expect((await client.callTool({ name: "search", arguments: { space: "garden", query } })).structuredContent).toMatchObject({ sources: [expect.objectContaining({ id })] });
      expect(text((await client.callTool({ name: "get_context", arguments: { space: "garden", task: query, budget: 400 } })).structuredContent)).toContain("broken bicycle chain");
      await ok({ person: ana }, "space", "withdraw", "garden", id);
      expect(text((await client.callTool({ name: "search", arguments: { space: "garden", query } })).structuredContent)).not.toContain(id);
    }
    const first = await client.callTool({ name: "get_context", arguments: { space: "garden", task: "plan the soil work for spring", budget: 400 } });
    expect(text(first.structuredContent)).toContain("Test the soil before planting");
    expect(first.structuredContent).toMatchObject({ status: "ok", citations: [expect.objectContaining({ id: soil.id, url: "https://example.com/soil-guide" })] });

    // 4. Ben corrects the decision; Ana's correction from the old version is refused; history shows both.
    expect(await ok({ person: ben }, "space", "correct", "garden", decision, "Test", "the", "soil", "and", "add", "compost", "before", "planting", "--base", "1", "--cite", soil.id, compost.id)).toMatchObject({ status: "corrected", version: 2 });
    const late = await secondary({ person: ana }, "space", "correct", "garden", decision, "Skip", "the", "soil", "test", "--base", "1");
    expect(late.code).toBe(5);
    expect(late.stderr).toContain("stale_base");
    const shown = (await ok({ person: ana }, "space", "show", "garden", decision)).entry as { history: { version: number; adoptedBy: unknown }[] };
    expect(shown.history.map((v) => v.adoptedBy)).toEqual([{ kind: "person", id: "ana" }, { kind: "person", id: "ben" }]);
    const corrected = await client.callTool({ name: "get_context", arguments: { space: "garden", task: "plan the soil work", budget: 400 } });
    expect(text(corrected.structuredContent)).toContain("add compost before planting");

    // 5. Ben's agent proposes, Ana accepts; a proposal Ana rejected comes back refused.
    const lesson = (await client.callTool({ name: "propose", arguments: { space: "garden", kind: "lesson", text: "Turn the compost every week", cites: [{ source: compost.id }] } })).structuredContent as { entryId: string; proposalId: string };
    expect(await ok({ person: ana }, "space", "accept", "garden", lesson.entryId, lesson.proposalId)).toMatchObject({ status: "accepted" });
    const idea = (await client.callTool({ name: "propose", arguments: { space: "garden", kind: "preference", text: "Water at noon every day" } })).structuredContent as { entryId: string; proposalId: string };
    await ok({ person: ana }, "space", "reject", "garden", idea.entryId, idea.proposalId, "--reason", "Noon watering burns the leaves");
    const again = await client.callTool({ name: "propose", arguments: { space: "garden", kind: "preference", text: "water at noon, every day" } });
    expect(again.isError).toBe(true);
    expect(text(again.content)).toContain("already_rejected");
    expect(text(again.content)).toContain("Noon watering burns the leaves");

    // 6. What Ana didn't share can't be reached by Ben or his agent.
    expect((await secondary({ person: ben }, "space", "sources", "ana-notes")).code).toBe(3);
    expect((await client.callTool({ name: "search", arguments: { space: "ana-notes", query: "plan" } })).isError).toBe(true);
    const everything = await ok({ person: ben }, "context", "private", "plan", "--space", "garden", "--budget", "4000");
    expect(text(everything)).not.toContain("private-plan");
    expect(text(await ok({ person: ben }, "search", "private", "plan", "--space", "garden"))).not.toContain("private-plan");

    // The bridge gives an agent without HTTP support the same tools, with the same limits.
    const bridged = await throughBridge(agent, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "stdio-host", version: "1.0.0" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_context", arguments: { space: "garden", task: "compost", budget: 400 } } },
    ]);
    expect(text(bridged.find((reply) => reply.id === 2))).toContain("Turn the compost every week");

    // 10, while Ben's agent still has its token. Ana takes back a source she shared. Ben's agent can't read it, find it or add it again.
    const catalog = (await ok({ person: ana }, "add", "https://example.com/seed-catalog", "--space", "garden")).source as { id: string };
    expect(await ok({ person: ana }, "space", "withdraw", "garden", catalog.id)).toMatchObject({ status: "withdrawn", citedBy: [] });
    expect(text((await client.callTool({ name: "read_source", arguments: { space: "garden", id: catalog.id } })).content)).toContain("withdrawn by ana");
    expect(text((await client.callTool({ name: "search", arguments: { space: "garden", query: "seeds we liked catalog" } })).structuredContent)).not.toContain("catalog");
    expect((await client.callTool({ name: "add_source", arguments: { space: "garden", url: "https://example.com/seed-catalog" } })).isError).toBe(true);

    // 7. Ana revokes Ben's agent; its very next request is denied, over HTTP and through the bridge.
    await ok({ admin: true }, "space", "admin", "revoke", String(agentIssued.id));
    await expect(client.callTool({ name: "list_spaces", arguments: {} })).rejects.toThrow(/403|revoked/);
    await client.close().catch(() => undefined);
    const afterRevoke = await throughBridge(agent, [{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "stdio-host", version: "1.0.0" } } }]);
    expect(text(afterRevoke)).toContain("revoked");
    expect((await ok({ person: ben }, "space", "list")).spaces).toEqual(["garden"]);

    // 8. Kill the server outright and start it again: everything is still there.
    const port = new URL(url).port;
    server?.kill("SIGKILL");
    await new Promise((resolve) => server?.once("exit", resolve));
    await startServer(Number(port));
    const after = (await ok({ person: ben }, "space", "show", "garden", decision)).entry as { version: number; history: unknown[] };
    expect(after).toMatchObject({ version: 2 });
    expect(after.history).toHaveLength(2);
    expect(text(await ok({ person: ben }, "space", "entries", "garden"))).toContain("Turn the compost every week");
    expect((await secondary({ person: agent }, "space", "list")).code).toBe(3);
  });
});
