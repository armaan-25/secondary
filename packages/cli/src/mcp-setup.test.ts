import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureToolResult, checkRules } from "./capture/tool";
import { configureTool, setupAgent, toolRules } from "./mcp-setup";
import { readSpaceConfig, writeSpaceConfig } from "./space-config";
import { realSpace } from "./test-server";

const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
let home: string, bin: string, config: string, agentHome: string;
const read = (path: string) => readFileSync(path, "utf8");

// These are the only executables on the child CLI's PATH. Neither client sees the real home.
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "connect-"));
  bin = join(home, "bin");
  config = join(home, ".config", "secondary");
  agentHome = join(home, "client");
  for (const dir of [bin, config, agentHome]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(config, "space.json"), JSON.stringify({
    url: "http://127.0.0.1:1", spaces: ["garden"], token: "invented-person",
    agents: { codex: "invented-codex", "claude-code": "invented-claude" },
  }));
  for (const name of ["codex", "claude"]) writeFileSync(join(bin, name), `#!${process.execPath}
const fs = require("node:fs");
const [mcp, op, ...args] = process.argv.slice(2);
const codex = process.argv[1].endsWith("codex");
const dir = codex ? process.env.CODEX_HOME : process.env.CLAUDE_CONFIG_DIR;
const file = dir + (codex ? "/servers" : "/.claude.json");
const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : { mcpServers: {} };
if (process.env.SECONDARY_SPACE_TOKEN || mcp !== "mcp") process.exit(2);
if (op === "get" && codex && args.join(" ") === "secondary --json") {
  if (!state.mcpServers.secondary) {
    console.error("Error: No MCP server named 'secondary' found.");
    process.exit(1);
  }
  console.log(JSON.stringify({ transport: state.mcpServers.secondary }));
  process.exit(0);
}
if (!codex && args.splice(0, 2).join(" ") !== "--scope user") process.exit(3);
if (args.shift() !== "secondary") process.exit(4);
if (op === "add" && args.shift() === "--") state.mcpServers.secondary = { command: args.shift(), args };
else if (op === "remove") delete state.mcpServers.secondary;
else process.exit(5);
fs.writeFileSync(file, JSON.stringify(state));
if (fs.existsSync(dir + "/fail-" + op) || fs.existsSync(dir + "/fail-" + op + (codex ? "-codex" : "-claude"))) process.exit(6);
`, { mode: 0o700 });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function run(...args: string[]) {
  const out = execFileSync(process.execPath, [cli, "--json", ...args], {
    cwd: home, stdio: "pipe", timeout: 10_000,
    env: { HOME: home, PATH: bin, CLAUDE_CONFIG_DIR: agentHome, CODEX_HOME: agentHome, SECONDARY_SPACE_TOKEN: "invented-env" },
  }).toString();
  expect(out).not.toMatch(/invented-|unrelated/);
  return JSON.parse(out).data;
}

it("previews local setup, connects the selected clients and restarts serve on the same port and login", async () => {
  const file = join(config, "space.json");
  rmSync(file);
  const flags = ["init", "--host", "local", "--name", "Ana", "--port", "0", "--space", "garden",
    "--agent", "codex", "--agent", "claude-code", "--context", "off", "--capture", "skip", "--sync", "keep"];
  const plan = run(...flags);
  expect(plan).toMatchObject({ applied: false, detected: ["claude-code", "codex"], context: "off", capture: null, jobs: [] });
  expect(plan.apply).toContain("--apply");
  expect(existsSync(file)).toBe(false);
  expect(existsSync(join(home, ".local"))).toBe(false);
  expect(existsSync(join(agentHome, "hooks.json"))).toBe(false);
  const result = run(...flags, "--apply");
  expect(result).toMatchObject({ applied: true, agents: [{ agent: "codex", applied: true }, { agent: "claude-code", applied: true }] });
  const profile = JSON.parse(read(file));
  expect(profile.url).toBe(result.server + "/");
  expect(new URL(profile.url).port).not.toBe("0");
  expect(profile.spaces).toEqual(["garden"]);
  expect(profile.injection.enabled).toBe(false);
  expect(new Set([profile.token, profile.agents.codex, profile.agents["claude-code"]]).size).toBe(3);
  expect(JSON.stringify(result)).not.toContain("sec_");
  expect(read(join(agentHome, "hooks.json"))).toContain("--agent codex");
  expect(read(join(agentHome, "settings.json"))).toContain("--agent claude-code");
  const before = read(file);
  expect(run("init", "--apply")).toMatchObject({ host: "saved", context: "off", agents: [], capture: null, sync: "keep" });
  const owner = join(home, ".local", "share", "secondary-server", "owner.json");
  expect(run("init", "--host", "local", "--semantic", "on").apply).toContain("--semantic on");
  expect(JSON.parse(read(owner)).semantic).toBeUndefined();
  run("init", "--host", "local", "--semantic", "on", "--apply");
  expect(JSON.parse(read(owner)).semantic).toBe("on");
  run("init", "--host", "local", "--semantic", "off", "--apply");
  expect(JSON.parse(read(owner)).semantic).toBe("off");
  expect(existsSync(join(home, ".cache", "secondary"))).toBe(false);
  const options = { cwd: home, env: { HOME: home, PATH: bin, CLAUDE_CONFIG_DIR: agentHome, CODEX_HOME: agentHome } };
  const server = spawn(process.execPath, [cli, "serve"], { ...options, timeout: 10_000 });
  const closed = once(server, "close");
  try {
    for await (const line of createInterface({ input: server.stdout })) {
      if (line.startsWith("It listens on this machine only")) break;
    }
    const status = execFileSync(process.execPath, [cli, "--json", "status"], { ...options, timeout: 5_000 });
    expect(JSON.parse(status.toString()).data).toMatchObject({ server: result.server, health: "ok", person: "ana", spaces: ["garden"] });
  } finally {
    server.kill("SIGTERM");
    await closed;
  }
  expect(read(file)).toBe(before);
}, 20_000);

it("checks agent conflicts and invalid selections before creating a server or changing settings", () => {
  rmSync(join(config, "space.json"));
  writeFileSync(join(agentHome, ".claude.json"), '{"mcpServers":{"secondary":{"command":"other"}}}');
  const init = ["init", "--host", "local", "--name", "Ana", "--port", "0", "--apply"];
  expect(() => run(...init, "--agent", "codex", "--agent", "claude-code")).toThrow(/already/);
  expect(() => run(...init, "--chat", "papers")).toThrow(/--with/);
  expect(() => run(...init, "--sync", "daily")).toThrow(/span/);
  expect(existsSync(join(config, "space.json"))).toBe(false);
  expect(existsSync(join(home, ".local"))).toBe(false);
  expect(existsSync(join(agentHome, "servers"))).toBe(false);
});

it("undoes earlier connections and restores prompt settings if the second client cannot register", () => {
  const file = join(config, "space.json");
  const before = JSON.parse(read(file));
  before.injection = { enabled: true, disabledAgents: ["codex"], disabledProjects: [home] };
  writeFileSync(file, JSON.stringify(before));
  writeFileSync(join(agentHome, "fail-add-claude"), "");
  expect(() => run("init", "--host", "saved", "--agent", "codex", "--agent", "claude-code", "--context", "off", "--apply")).toThrow(/mcp add/);
  for (const name of ["servers", ".claude.json"]) expect(JSON.parse(read(join(agentHome, name))).mcpServers).toEqual({});
  for (const name of ["hooks.json", "settings.json"]) expect(existsSync(join(agentHome, name))).toBe(false);
  for (const agent of ["codex", "claude-code"]) expect(existsSync(join(config, "connections", agent + ".json"))).toBe(false);
  expect(JSON.parse(read(file))).toMatchObject(before);
});

it.runIf(process.platform === "darwin")("previews, installs and removes login jobs for this CLI without launching them", () => {
  const file = join(config, "space.json");
  rmSync(file);
  const result = run("init", "--host", "local", "--name", "Ana", "--port", "0", "--space", "garden", "--apply");
  expect(JSON.parse(read(file)).agents).toEqual({});
  const jobs = join(home, "Library", "LaunchAgents");
  const local = join(jobs, "so.secondary.local.plist");
  const timer = join(jobs, "so.secondary.refresh.plist");
  const flags = ["init", "--host", "local", "--service", "on", "--sync", "1m"];
  const plan = run(...flags);
  expect(plan.server).toBe(result.server);
  expect(plan.jobs[1].everySeconds).toBe(600);
  expect(existsSync(jobs)).toBe(false);
  run(...flags, "--apply");
  for (const path of [local, timer]) {
    expect(read(path)).toContain("<string>" + cli + "</string>");
    expect(read(path)).not.toMatch(/sec_|invented-/);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    execFileSync("/usr/bin/plutil", ["-lint", path]);
  }
  expect(read(local)).toContain("<string>" + new URL(result.server).port + "</string>");
  expect(read(local)).toContain("<key>RunAtLoad</key><true/>");
  expect(read(timer)).toContain("<key>StartInterval</key><integer>600</integer>");
  run("init", "--host", "local", "--service", "off", "--sync", "manual", "--apply");
  expect(existsSync(local) || existsSync(timer)).toBe(false);
}, 20_000);

it("scopes a new token to the previewed spaces, retries offline undo and preserves a rotated login", async () => {
  const server = await realSpace({ spaces: ["garden", "orchard"], people: ["ana"] });
  const url = "http://127.0.0.1:1";
  const wrapper = join(bin, "Ana's CLI");
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`, { mode: 0o700 });
  vi.stubEnv("HOME", home);
  vi.stubEnv("PATH", bin);
  vi.stubEnv("CODEX_HOME", agentHome);
  vi.stubEnv("SECONDARY_CONFIG", join(config, "cli.json"));
  vi.stubEnv("SECONDARY_CLI_EXECUTABLE", wrapper);
  vi.stubEnv("SECONDARY_SPACE_URL", undefined);
  vi.stubEnv("SECONDARY_SPACE_TOKEN", "invented-env");
  vi.stubGlobal("fetch", server.fetch);
  const log = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    await writeSpaceConfig({ url, token: server.tokens.ana, spaces: ["garden"] });
    const preview = await setupAgent("connect", "codex", false);
    expect(preview.info.token).toContain("garden");
    expect(preview.info.command).toContain("'\\''");
    expect(server.requests).toEqual([]);
    await setupAgent("connect", "codex", true);
    const saved = await readSpaceConfig();
    const token = saved.agents.codex!;
    const identity = () => server.fetch(url + "/v1/me", { headers: { authorization: "Bearer " + token } });
    expect(await (await identity()).json()).toEqual({ kind: "agent", agent: "codex", person: "ana", spaces: ["garden"] });
    const backup = join(config, "connections", "codex.json");
    for (const secret of [token, server.tokens.ana!]) {
      expect(read(backup)).not.toContain(secret);
      expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
    }
    await writeSpaceConfig({ ...saved, agents: { codex: "invented-rotated" } });
    const other = "https://example.com/team";
    await writeSpaceConfig({ url: other, token: "invented-other" });
    const path = join(agentHome, "hooks.json");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(read(path)), theme: "keep" }));
    vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
    await expect(setupAgent("disconnect", "codex", true)).rejects.toThrow(/offline/);
    expect(existsSync(backup)).toBe(true);
    expect(JSON.parse(read(path))).toEqual({ theme: "keep" });
    vi.stubGlobal("fetch", server.fetch);
    await setupAgent("disconnect", "codex", true);
    expect((await identity()).status).toBe(403);
    expect(existsSync(backup)).toBe(false);
    expect((await readSpaceConfig()).url).toBe(other);
    expect((await readSpaceConfig(process.env, new URL(url))).agents.codex).toBe("invented-rotated");
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    server.close();
  }
});

it("only autosaves approved tool results, keeps filters on a move and stops before sending to a changed audience", async () => {
  const server = await realSpace({ spaces: ["garden", "orchard"], people: ["ana", "ben"] });
  const url = "http://127.0.0.1:1", agent = "claude-code", from = "slack:C123";
  const path = join(agentHome, "settings.json");
  const original = JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Read", hooks: [] }] }, theme: "keep" });
  writeFileSync(path, original);
  vi.stubEnv("HOME", home);
  vi.stubEnv("PATH", bin);
  vi.stubEnv("CLAUDE_CONFIG_DIR", agentHome);
  vi.stubEnv("SECONDARY_CONFIG", join(config, "cli.json"));
  vi.stubEnv("SECONDARY_CLI_EXECUTABLE", process.execPath);
  vi.stubEnv("SECONDARY_SPACE_URL", undefined);
  vi.stubGlobal("fetch", server.fetch);
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    await writeSpaceConfig({ url, token: server.tokens.ana, spaces: ["garden", "orchard"] });
    await setupAgent("connect", agent, true);
    const connected = read(path);
    const options = { from, space: "garden", domain: "arxiv.org" };
    expect((await configureTool(agent, options)).rule).toMatchObject({ readers: 2, save: "links" });
    expect(read(path)).toBe(connected);
    expect(toolRules(agent)).toEqual([]);
    const { hook, rule } = await configureTool(agent, { ...options, apply: true });
    expect(JSON.parse(read(path)).hooks.PostToolUse).toEqual([{ matcher: "Read", hooks: [] }, hook]);
    const paper = "https://arxiv.org/abs/1603.09320";
    const messages = [
      { text: "Use HNSW <" + paper + "|paper>\nPrivate aside" },
      { text: "https://arxiv.org.example.com/other" },
      { channel_id: "C456", text: "https://arxiv.org/other" },
      { deleted: true, text: "https://arxiv.org/deleted" },
    ];
    const event = { hook_event_name: "PostToolUse", tool_name: rule!.tool, tool_input: { channel_id: "C123" },
      tool_response: { content: [{ type: "text", text: JSON.stringify({ messages }) }] } };
    const capture = (extra = {}) => captureToolResult(agent, toolRules(agent), { ...event, ...extra });
    const start = server.requests.length;
    await capture({ tool_input: { channel_id: "C456" } });
    await capture({ tool_input: { channel_id: "C123", channel: "C456" } });
    await capture({ tool_name: "mcp__slack__search" });
    await capture({ tool_response: { isError: true, messages } });
    await capture({ hook_event_name: "PostToolUseFailure" });
    expect(server.requests).toHaveLength(start);
    await capture();
    const sources = (name: string) => server.store.space(name)!.sources;
    expect(sources("garden")).toMatchObject([{ url: paper, tags: ["paper", "via-slack"], notes: [] }]);
    const moving = { from, space: "orchard", save: "with-notes" };
    await configureTool(agent, moving);
    expect(toolRules(agent)[0]?.space).toBe("garden");
    const moved = await configureTool(agent, { ...moving, apply: true });
    expect(moved.rule?.domain).toBe("arxiv.org");
    await capture();
    await capture();
    expect(sources("garden")[0]!.notes).toEqual([]);
    expect(sources("orchard")).toMatchObject([{ url: paper, notes: [
      { text: "Use HNSW", reportedVia: "slack", by: { kind: "agent", for: "ana", name: agent } },
    ] }]);
    await capture({ tool_response: [{ type: "text", text: "Private aside " + paper }] });
    expect(sources("orchard")[0]!.notes).toHaveLength(1);
    expect(sources("orchard")[0]!.tags).toContain("via-slack");
    expect(await checkRules(agent, toolRules(agent))).toMatchObject([{ status: "ready" }]);
    server.store.updateAccess(access => ({ next: { ...access, tokens: access.tokens.filter(t => t.person !== "ben") }, result: true }));
    expect(await checkRules(agent, toolRules(agent))).toMatchObject([{ status: "paused · review access" }]);
    const at = server.requests.length;
    await expect(capture()).rejects.toThrow(/Destination changed/);
    expect(server.requests.slice(at)).toEqual(["GET /v1/spaces/orchard/autosave"]);
    const token = (await readSpaceConfig()).agents[agent];
    const stale = await server.fetch(url + "/v1/spaces/orchard/autosave", {
      method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ scope: moved.rule!.scope, channel: "slack", links: [{ url: "https://arxiv.org/other" }] }),
    });
    expect(stale.status).toBe(409);
    expect(sources("orchard")).toHaveLength(1);
    await configureTool(agent, { from, save: "off", apply: true });
    expect(JSON.parse(read(path))).toEqual(JSON.parse(connected));
    await capture();
    expect(toolRules(agent)).toEqual([]);
    await configureTool(agent, { ...options, apply: true });
    await setupAgent("disconnect", agent, true);
    expect(read(path)).toBe(original);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    server.close();
  }
});

it("saves only approved links from a named library and folder in a bookmark reader", async () => {
  const server = await realSpace({ spaces: ["garden"], people: ["ana", "ben"] });
  const agent = "codex", tool = "mcp__library__query_library", from = "bookmarks:collection.papers";
  vi.stubEnv("HOME", home);
  vi.stubEnv("PATH", bin);
  vi.stubEnv("CODEX_HOME", agentHome);
  vi.stubEnv("SECONDARY_CONFIG", join(config, "cli.json"));
  vi.stubEnv("SECONDARY_CLI_EXECUTABLE", process.execPath);
  vi.stubEnv("SECONDARY_SPACE_URL", undefined);
  vi.stubGlobal("fetch", server.fetch);
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    await writeSpaceConfig({ url: "http://127.0.0.1:1", token: server.tokens.ana, spaces: ["garden"] });
    await setupAgent("connect", agent, true);
    const options = { from, space: "garden", domain: "example.org", tool, apply: true };
    await expect(configureTool(agent, { ...options, save: "with-notes" })).rejects.toThrow(/links only/);
    await configureTool(agent, options);
    const item = { libraryId: "collection", folderIds: ["papers"], url: "https://example.org/soil", note: "private", title: "Private title" };
    const page = { libraryId: "collection", saves: [item, { ...item, deletedAt: 1, url: "https://example.org/deleted" },
      { ...item, url: "https://example.org/elsewhere", folderIds: ["private"] }, { ...item, url: "https://example.net/other" },
      { ...item, url: "https://example.org/other", libraryId: "other" }] };
    const event = { hook_event_name: "PostToolUse", tool_name: tool, tool_input: { library: "collection", scope: { folderIds: ["papers"] }, include: ["saves"] },
      tool_response: { content: [{ type: "text", text: JSON.stringify(page) }] } };
    const capture = (extra = {}) => captureToolResult(agent, toolRules(agent), { ...event, ...extra });
    const start = server.requests.length;
    await capture({ tool_input: { scope: { folderIds: ["private", "papers"] } } });
    await capture({ tool_input: { library: "other", folderId: "papers" } });
    await capture({ tool_response: { structuredContent: { ...page, libraryId: "other" } } });
    await capture({ tool_response: { isError: true, ...event.tool_response } });
    await capture({ tool_response: { content: [{ type: "text", text: item.url }] } });
    expect(server.requests).toHaveLength(start);
    await capture();
    await capture({ tool_response: { structuredContent: page } });
    const saved = server.store.space("garden")!.sources;
    expect(saved).toMatchObject([{ url: item.url, notes: [], tags: ["via-bookmarks"], saves: [{ by: { kind: "agent", name: agent, for: "ana" }, via: "bookmarks" }] }]);
    expect(JSON.stringify(saved).toLowerCase()).not.toContain("private");
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    server.close();
  }
});

it("sends only the approved URL from a named Codex reader and preserves hooks installed later", async () => {
  const file = join(agentHome, "hooks.json");
  const from = "email:papers", tool = "mcp__mail__read_label";
  const scope = "invented-scope";
  const sent: unknown[] = [];
  run("connect", "codex", "--apply");
  vi.stubEnv("HOME", home);
  vi.stubEnv("CODEX_HOME", agentHome);
  vi.stubEnv("PATH", bin);
  vi.stubEnv("SECONDARY_CONFIG", join(config, "cli.json"));
  vi.stubEnv("SECONDARY_SPACE_URL", undefined);
  vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const req = new Request(url, init);
    if (req.method === "GET") return Response.json({ agent: "codex", scope, readers: 1 });
    sent.push(await req.json());
    return Response.json({ saved: 1, refused: 0, unchanged: 0 });
  });
  try {
    await configureTool("codex", { from, tool, space: "garden", apply: true });
    const url = "https://example.com/reading";
    await captureToolResult("codex", toolRules("codex"), {
      hook_event_name: "PostToolUse", tool_name: tool, tool_input: { label_id: "papers" },
      tool_response: { structuredContent: { messages: [{ text: "Ben's private aside " + url }] } },
    });
    expect(sent).toEqual([{ channel: "email", scope, links: [{ url }] }]);
    const settings = JSON.parse(read(file));
    const other = { matcher: "Read", hooks: [] };
    settings.hooks.PostToolUse.push(other);
    writeFileSync(file, JSON.stringify(settings));
    await configureTool("codex", { from, save: "off", apply: true });
    expect(JSON.parse(read(file)).hooks.PostToolUse).toEqual([other]);
    run("disconnect", "codex", "--apply");
    expect(JSON.parse(read(file))).toEqual({ hooks: { PostToolUse: [other] } });
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});

describe.each(["codex", "claude-code"])("%s setup", agent => {
  const hooks = () => join(agentHome, agent === "codex" ? "hooks.json" : "settings.json");
  const servers = () => join(agentHome, agent === "codex" ? "servers" : ".claude.json");
  const backup = () => join(config, "connections", agent + ".json");
  it("keeps a custom config root when the agent starts MCP with a stripped environment", () => {
    const root = join(home, "Ana's settings");
    const custom = join(root, "secondary");
    mkdirSync(custom, { recursive: true });
    writeFileSync(join(custom, "space.json"), read(join(config, "space.json")));
    rmSync(join(config, "space.json"));
    const env = { HOME: home, PATH: bin, XDG_CONFIG_HOME: root, CLAUDE_CONFIG_DIR: agentHome, CODEX_HOME: agentHome };
    const apply = (action: string) => execFileSync(process.execPath, [cli, action, agent, "--apply"], { env, cwd: home, stdio: "pipe" });
    apply("connect");
    const { command, args } = JSON.parse(read(servers())).mcpServers.secondary;
    expect(read(servers())).not.toContain("invented-");
    const result = execFileSync(command, args, { cwd: home, env: { HOME: home, PATH: bin }, input: "", timeout: 4000, stdio: "pipe" });
    expect(result.length).toBe(0);
    apply("disconnect");
    expect(JSON.parse(read(servers())).mcpServers.secondary).toBeUndefined();
  });

  it("previews, adds the built CLI and restores the exact settings without touching other servers", () => {
    const original = '{"theme":"unrelated", "hooks":{"UserPromptSubmit":[{"hooks":[]}]}}\n';
    writeFileSync(hooks(), original, { mode: 0o640 });
    writeFileSync(servers(), '{"mcpServers":{"unrelated":{"command":"other"}}}');
    const preview = run("connect", agent);
    expect(preview).toMatchObject({ agent, applied: false, path: hooks() });
    expect(preview.command).toContain("mcp add");
    expect(read(hooks())).toBe(original);
    expect(existsSync(backup())).toBe(false);
    expect(JSON.parse(read(servers())).mcpServers.secondary).toBeUndefined();
    expect(run("connect", agent, "--apply")).toEqual({ ...preview, applied: true });
    expect(JSON.parse(read(servers())).mcpServers.secondary).toEqual({
      command: process.execPath, args: [cli, "mcp", "--remote", "--agent", agent],
    });
    expect(statSync(backup()).mode & 0o777).toBe(0o600);
    expect(read(backup())).not.toContain("invented-");
    expect(statSync(hooks()).mode & 0o777).toBe(0o640);
    const entries = JSON.parse(read(hooks())).hooks.UserPromptSubmit;
    expect(entries).toEqual([{ hooks: [] }, preview.hook]);
    expect(entries[1].hooks[0].command).toContain(`context --hook --agent ${agent}`);
    expect(() => run("connect", agent, "--apply")).toThrow(/already/);
    expect(run("disconnect", agent).command).toContain("mcp remove");
    expect(read(hooks())).not.toBe(original);
    run("disconnect", agent, "--apply");
    expect(read(hooks())).toBe(original);
    expect(existsSync(backup())).toBe(false);
    expect(JSON.parse(read(servers())).mcpServers).toEqual({ unrelated: { command: "other" } });
    expect(JSON.parse(read(join(config, "space.json"))).agents[agent]).toBeTruthy();
  });

  it("preserves later edits and refuses to remove someone else's MCP command", () => {
    run("connect", agent, "--apply");
    const settings = JSON.parse(read(hooks()));
    settings.theme = "unrelated";
    settings.hooks.UserPromptSubmit.unshift({ hooks: [] });
    writeFileSync(hooks(), JSON.stringify(settings));
    const before = read(servers());
    writeFileSync(servers(), '{"mcpServers":{"secondary":{"command":"other","args":[]}}}');
    expect(() => run("disconnect", agent, "--apply")).toThrow(/changed/);
    expect(read(hooks())).toBe(JSON.stringify(settings));
    writeFileSync(servers(), before);
    run("disconnect", agent, "--apply");
    expect(JSON.parse(read(hooks()))).toEqual({ theme: "unrelated", hooks: { UserPromptSubmit: [{ hooks: [] }] } });
  });

  it("rolls back an add that fails after writing and allows a clean retry", () => {
    const fail = join(agentHome, "fail-add");
    writeFileSync(fail, "");
    expect(() => run("connect", agent, "--apply")).toThrow(/mcp add/);
    expect(JSON.parse(read(servers())).mcpServers).toEqual({});
    expect(existsSync(hooks())).toBe(false);
    expect(existsSync(backup())).toBe(false);
    rmSync(fail);
    run("connect", agent, "--apply");
    run("disconnect", agent, "--apply");
    expect(existsSync(hooks())).toBe(false);
  });

  it("refuses malformed files, symlinks, preexisting servers and manual hooks before writing", () => {
    writeFileSync(hooks(), '{"hooks":{"UserPromptSubmit":false}}');
    expect(() => run("connect", agent, "--apply")).toThrow(/settings/);
    rmSync(hooks());
    symlinkSync(join(config, "space.json"), hooks());
    expect(() => run("connect", agent, "--apply")).toThrow(/regular file/);
    rmSync(hooks());
    writeFileSync(hooks(), '{"hooks":{"UserPromptSubmit":[{"hooks":[{"command":"secondary context --hook --agent codex"}]}]}}');
    expect(() => run("connect", agent, "--apply")).toThrow(/hook/);
    rmSync(hooks());
    writeFileSync(servers(), '{"mcpServers":{"secondary":{"command":"other"}}}');
    expect(() => run("connect", agent, "--apply")).toThrow(/already/);
    expect(existsSync(backup())).toBe(false);
    expect(existsSync(hooks())).toBe(false);
  });
});
