// invite, join, add, search, context, log and mcp --remote --as, run as a person would, against the
// real server answering in-process. Invented people and links only.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerCommands } from "./commands";
import { parseInvite } from "./commands/onboard";
import { spaceConfigPath } from "./space-config";
import { type RealSpace, realSpace } from "./test-server";

const SERVER = "http://127.0.0.1:1";
const terminal = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
let home = "";
let server: RealSpace;
let ana = { url: SERVER, token: "" };

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "onboard-")));
  server = await realSpace({ spaces: ["garden"], people: ["ana"] });
  ana = { url: SERVER, token: server.tokens.ana ?? "" };
  vi.stubEnv("SECONDARY_CONFIG", join(home, "config", "cli.json"));
  vi.stubEnv("SECONDARY_SPACE_URL", undefined);
  vi.stubEnv("SECONDARY_SPACE_TOKEN", undefined);
  vi.stubGlobal("fetch", server.fetch);
});
afterEach(() => {
  server.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  if (terminal) Object.defineProperty(process.stdout, "isTTY", terminal);
  else Reflect.deleteProperty(process.stdout, "isTTY");
  rmSync(home, { recursive: true, force: true });
});

/** Runs `secondary …` in-process, as a person at a terminal (`human`) or a script would see it. */
async function secondary(args: string[], options: { human?: boolean; as?: { url?: string; token?: string } } = {}): Promise<string> {
  if (options.as?.url) vi.stubEnv("SECONDARY_SPACE_URL", options.as.url);
  if (options.as?.token) vi.stubEnv("SECONDARY_SPACE_TOKEN", options.as.token);
  Object.defineProperty(process.stdout, "isTTY", { value: options.human ?? true, configurable: true });
  let out = "";
  const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    out += String(chunk);
    return true;
  });
  vi.spyOn(process, "cwd").mockReturnValue(home);
  try {
    const program = new Command();
    registerCommands(program, "0.0.0");
    await program.parseAsync(["node", "secondary", ...args]);
  } finally {
    write.mockRestore();
    vi.unstubAllEnvs();
    vi.stubEnv("SECONDARY_CONFIG", join(home, "config", "cli.json"));
    vi.stubEnv("SECONDARY_SPACE_URL", undefined);
    vi.stubEnv("SECONDARY_SPACE_TOKEN", undefined);
  }
  return out;
}
const TOKEN = /^sec_/;
const data = (out: string) => (JSON.parse(out) as { data: Record<string, unknown> }).data;

describe("settings and status", () => {
  it("checks only the current login and never prints credentials, even when offline", async () => {
    expect(data(await secondary(["status"], { human: false }))).toMatchObject({ health: "no_login" });
    mkdirSync(join(home, "config"), { recursive: true });
    const other = "https://example.com/other";
    writeFileSync(spaceConfigPath(), JSON.stringify({
      ...ana, spaces: ["garden"], agents: { codex: "invented-agent" },
      servers: { [other]: { url: other, token: "invented-other" } },
    }));
    const status = await secondary(["status"], { human: false });
    expect(data(status)).toMatchObject({ server: SERVER, servers: [SERVER, other], health: "ok", person: "ana", spaces: ["garden"], agents: ["codex"], routes: [] });
    expect(status).not.toMatch(/sec_|invented-/);
    expect(data(status).semantic).toBe("off");
    expect(server.requests).toEqual(["GET /v1/me?index=1"]);
    vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
    expect(await secondary(["status"])).toContain("Saved spaces  garden");
    expect(data(await secondary(["status"], { human: false }))).toMatchObject({ health: "connection", person: null });
  });

  it("keeps context settings local and makes off win before contacting a server", async () => {
    const binding = join(home, ".secondary.json");
    const text = JSON.stringify({ server: SERVER, space: "garden" });
    writeFileSync(binding, text);
    const settings = (scope: string[], choice: string) => secondary(["settings", "--context", choice, ...scope]);
    const explain = () => secondary(["context", "--agent", "codex", "--explain", "soil"]);
    await settings(["--project"], "off");
    await settings(["--agent", "codex"], "off");
    await settings([], "off");
    await settings(["--agent", "codex"], "on");
    expect(await explain()).toContain("Prompt context is off");
    await settings([], "on");
    expect(await explain()).toContain("Prompt context is off");
    await settings(["--project"], "on");
    await settings(["--agent", "codex"], "off");
    expect(await explain()).toContain("Prompt context is off");
    expect(data(await secondary(["settings"], { human: false }))).toEqual({ enabled: true, disabledAgents: ["codex"], disabledProjects: [] });
    expect(readFileSync(binding, "utf8")).toBe(text);
    expect(server.requests).toEqual([]);
  });
});

describe("invite and join", () => {
  it("offers two commands for one invite, and joining saves the tokens without printing any", async () => {
    const invited = await secondary(["invite", "Ben", "Ito", "--space", "garden"], { as: ana });
    const line = invited.trim().split("\n").at(-1)!;
    expect(line).toMatch(/^secondary join http:\/\/127\.0\.0\.1:1#inv_[A-Za-z0-9_-]{32}$/);
    expect(invited).toMatch(/^Ben Ito · garden · one use until \d{4}-\d\d-\d\d \d\d:\d\d/);
    expect(invited).toContain("This computer only");
    expect(invited).toContain("Already installed");
    expect(invited).toContain('scripts/install-cli.sh" --join ' + line.slice("secondary join ".length));
    expect(server.requests).toContain("POST /v1/invites");

    const joined = await secondary(["join", (line ?? "").replace(/^secondary join /, ""), "--agent", "claude-code", "--agent", "codex"]);
    const saved = JSON.parse(readFileSync(spaceConfigPath(), "utf8")) as Record<string, unknown>;
    expect(saved).toMatchObject({ url: `${SERVER}/`, token: expect.stringMatching(TOKEN), spaces: ["garden"], agents: { "claude-code": expect.stringMatching(TOKEN), codex: expect.stringMatching(TOKEN) } });
    const tokens = [saved.token, ...Object.values(saved.agents as Record<string, string>)].map(String);
    expect(new Set(tokens).size).toBe(3);
    expect(server.store.access().people.find((p) => p.id === "ben-ito")).toMatchObject({ name: "Ben Ito" });
    expect(statSync(spaceConfigPath()).mode & 0o777).toBe(0o600);
    expect(joined).toContain("secondary connect claude-code");
    expect(joined).toContain("secondary connect codex");
    expect(joined).toContain("claude mcp add secondary -- secondary mcp --remote --agent claude-code");
    expect(joined).toContain("codex mcp add secondary -- secondary mcp --remote --agent codex");
    expect(joined).toContain("secondary context --hook --agent claude-code");
    expect(joined).toContain('{"server":"http://127.0.0.1:1","space":"garden"}');
    for (const token of tokens) expect(joined).not.toContain(token);

    await expect(secondary(["join", line ?? ""])).rejects.toMatchObject({ code: "invalid_invite", status: 403 });
  });

  it("falls back to the same private commands without minting another invite when no clipboard is available", async () => {
    vi.stubEnv("PATH", home);
    const text = await secondary(["invite", "Ben", "--space", "garden", "--copy"], { as: { ...ana, url: "https://spaces.example.com" } });
    expect(text).toContain("Clipboard unavailable");
    expect(text).toContain("Share privately");
    expect(text).not.toContain("This computer only");
    expect(text).toContain("secondary join https://spaces.example.com#inv_");
    expect(text).toContain("git clone --depth 1 https://github.com/armaan-25/secondary.git");
    expect(server.requests).toEqual(["POST /v1/invites"]);
    expect(text).not.toContain(ana.token);
  });

  it("asks for claude-code's token unless agents are named, and sends no Authorization header", async () => {
    const { join: line, install, local } = data(await secondary(["invite", "ben", "--space", "garden"], { as: ana, human: false }));
    expect(local).toBe(true);
    expect(install).toContain("--join " + String(line).split(" ").at(-1));
    const seen: (string | null)[] = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      seen.push(request.headers.get("authorization"));
      return server.fetch(request);
    });
    const joined = data(await secondary(["join", String(line)], { human: false }));
    expect(seen).toEqual([null]);
    expect(joined).toMatchObject({ person: { id: "ben" }, spaces: ["garden"], agents: [{ agent: "claude-code", connect: "claude mcp add secondary -- secondary mcp --remote --agent claude-code" }] });
    expect(JSON.stringify(joined)).not.toMatch(/sec_/);
  });

  it("keeps agent tokens for the same server and drops another server's", async () => {
    mkdirSync(join(home, "config"), { recursive: true });
    writeFileSync(spaceConfigPath(), JSON.stringify({ url: "https://elsewhere.example.com/", token: "old", agents: { codex: "old-agent" } }));
    const line = (await secondary(["invite", "ben", "--space", "garden"], { as: ana })).trim().split("\n").at(-1)!;
    await secondary(["join", line]);
    expect(JSON.parse(readFileSync(spaceConfigPath(), "utf8"))).toMatchObject({ url: `${SERVER}/`, agents: { "claude-code": expect.stringMatching(TOKEN) } });
    expect(JSON.parse(readFileSync(spaceConfigPath(), "utf8")).agents.codex).toBeUndefined();
  });

  it("reads an invite as printed, and refuses anything else", () => {
    expect(parseInvite("secondary join https://spaces.example.com#inv_abc")).toMatchObject({ code: "inv_abc", url: new URL("https://spaces.example.com") });
    expect(parseInvite("https://x.example.workers.dev/#inv_a-b_c").code).toBe("inv_a-b_c");
    expect(() => parseInvite("https://spaces.example.com")).toThrow(/invite looks like/);
    expect(() => parseInvite("http://spaces.example.com#inv_abc")).toThrow(/https/);
  });
});

describe("add and search, with tags and text", () => {
  it("adds with tags and text, and prints the tags the server gave and related sources", async () => {
    await secondary(["add", "https://example.com/soil-water", "how", "soil", "holds", "water", "--title", "Soil and water", "--space", "garden"], { as: ana });
    const text = join(home, "abstract.txt");
    writeFileSync(text, "We measured how soil keeps water after rain.");
    const out = await secondary(["add", "https://arxiv.org/abs/2601.00001", "--title", "Soil moisture study", "--tag", "Field Notes", "--text-file", text, "--space", "garden"], { as: ana });
    expect(out).toMatch(/^added s-[0-9a-f]{12} https:\/\/arxiv\.org\/abs\/2601\.00001\n {2}Soil moisture study {2}\[paper, field-notes\]\nRelated:\n {2}s-[0-9a-f]{12} {2}Soil and water {2}<https:\/\/example\.com\/soil-water>/);
    const stored = data(await secondary(["search", "moisture", "--space", "garden"], { human: false, as: ana }));
    expect(stored).toMatchObject({ sources: [{ title: "Soil moisture study", tags: ["paper", "field-notes"], snippet: "We measured how soil keeps water after rain." }] });
    await expect(secondary(["add", "https://example.com/x", "--tag", "no/slash", "--space", "garden"], { as: ana })).rejects.toMatchObject({ code: "invalid_tag" });
    await expect(secondary(["add", "https://example.com/x", "--text-file", text, "--text-stdin", "--space", "garden"], { as: ana })).rejects.toThrow(/not both/);
  });

  it("searches by tags, ANDed, and pinned to a change, and shows a snippet", async () => {
    await secondary(["add", "https://example.com/a", "--title", "Soil a", "--tag", "soil", "--space", "garden"], { as: ana });
    await secondary(["add", "https://example.com/b", "--title", "Soil b", "--tag", "soil", "--tag", "clay", "--space", "garden"], { as: ana });
    const pin = server.store.log("garden", 0, 1000).last;
    await secondary(["add", "https://example.com/c", "--title", "Soil c", "--tag", "soil", "--tag", "clay", "--space", "garden"], { as: ana });
    const out = await secondary(["search", "soil", "--tag", "soil", "--tag", "clay", "--at", String(pin), "--space", "garden"], { as: ana });
    expect(server.requests.at(-1)).toBe(`GET /v1/spaces/garden/search?q=soil&tag=soil&tag=clay&at=${pin}`);
    expect(out.trim()).toMatch(/^s-[0-9a-f]{12} {2}Soil b {2}<https:\/\/example\.com\/b> {2}\[soil, clay\]$/);
  });
});

describe("context and log", () => {
  let as = { url: SERVER, token: "" };
  beforeEach(() => {
    as = ana;
  });

  it("pins context to a change, and refuses one the space doesn't have", async () => {
    await secondary(["add", "https://example.com/soil", "--title", "Soil before rain", "--space", "garden"], { as });
    const pin = server.store.log("garden", 0, 1).last;
    await secondary(["add", "https://example.com/soil-later", "--title", "Soil after rain", "--space", "garden"], { as });
    let body: unknown;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method === "POST") body = await request.clone().json();
      return server.fetch(request);
    });
    const then = data(await secondary(["context", "soil", "--at", String(pin), "--space", "garden"], { human: false, as }));
    expect(body).toEqual({ task: "soil", budget: 2000, at: pin });
    expect(JSON.stringify(then)).toContain("Soil before rain");
    expect(JSON.stringify(then)).not.toContain("Soil after rain");
    expect(JSON.stringify(data(await secondary(["context", "soil", "--space", "garden"], { human: false, as })))).toContain("Soil after rain");
    await expect(secondary(["context", "soil", "--at", "99", "--space", "garden"], { as })).rejects.toMatchObject({ code: "unknown_change" });
    const found = (out: string) => (data(out) as { sources: { title: string }[] }).sources.map((source) => source.title);
    expect(found(await secondary(["search", "soil", "--at", String(pin), "--space", "garden"], { human: false, as }))).toEqual(["Soil before rain"]);
    expect(found(await secondary(["search", "soil", "--space", "garden"], { human: false, as })).sort()).toEqual(["Soil after rain", "Soil before rain"]);
  });

  it("prints the log by number, and how to read on", async () => {
    for (const path of ["a", "b", "c"]) await secondary(["add", `https://example.com/${path}`, "--space", "garden"], { as });
    const out = await secondary(["log", "--since", "1", "--limit", "1", "--space", "garden"], { as });
    expect(out).toMatch(/^ {5}2 {2}\d{4}-\d\d-\d\d \d\d:\d\d {2}person:ana {2}put source s-[0-9a-f]{12}\nMore: secondary log --since 2\n$/);
    expect(await secondary(["log", "--since", "3", "--space", "garden"], { as })).toBe("Nothing in garden after change 3. The latest is 3.\n");
  });
});

describe("mcp --remote --as", () => {
  it("never sends an agent's saved token to a server it wasn't issued for", async () => {
    mkdirSync(join(home, "config"), { recursive: true });
    writeFileSync(spaceConfigPath(), JSON.stringify({ url: `${SERVER}/`, token: ana.token, agents: { "claude-code": "sec_invented-agent-token" } }));
    await expect(secondary(["mcp", "--remote", "https://elsewhere.example.com", "--as", "claude-code"])).rejects.toMatchObject({ code: "other_server" });
    await expect(secondary(["mcp", "--remote", "--as", "codex"])).rejects.toMatchObject({ code: "no_token" });
    await expect(secondary(["mcp", "--remote"])).rejects.toMatchObject({ code: "no_server" });
    expect(server.requests).toEqual([]);
  });
});
