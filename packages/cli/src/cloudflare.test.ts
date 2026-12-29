// `secondary serve --cloudflare` against a fake wrangler on PATH. The fake records its arguments,
// stdin and metrics setting, keeps the secret it was given as the "Worker" would, and reports a URL
// that points at a real space server in this test: createApp over openStore in a temp folder, built
// with whatever secret the fake last stored, and 503 until there is one, as the Worker is. The real
// wrangler never runs. Temp folders and invented names only.
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { hashToken } from "../../../apps/server/src/access";
import { createApp } from "../../../apps/server/src/api";
import { openStore } from "../../../apps/server/src/sqlite-node";
import { deployedUrl } from "./cloudflare";

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, "..", "dist", "index.js");
const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "cf-")));
const bin = join(sandbox, "bin");
const state = join(sandbox, "worker");
const calls = join(sandbox, "calls.ndjson");

const FAKE_WRANGLER = `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const state = process.env.FAKE_WORKER;
const args = process.argv.slice(2);
const stdin = args[0] === "secret" ? readFileSync(0, "utf8") : null;
appendFileSync(process.env.FAKE_CALLS, JSON.stringify({ args, stdin, metrics: process.env.WRANGLER_SEND_METRICS ?? null }) + "\\n");
if (args[0] === "whoami") {
  if (existsSync(join(state, "signed-out"))) { process.stderr.write("You are not authenticated. Please run \`wrangler login\`.\\n"); process.exit(1); }
  process.stdout.write(JSON.stringify({ loggedIn: true, authType: "OAuth Token", email: "ana@example.com", accounts: [{ id: "acc1", name: "Ana's Account" }] }));
} else if (args[0] === "secret") {
  writeFileSync(join(state, "secret"), stdin);
  process.stdout.write('🌀 Creating the secret for the Worker "secondary-spaces"\\n✨ Success! Uploaded secret ADMIN_TOKEN\\n');
} else if (args[0] === "deploy") {
  if (existsSync(join(state, "fail-deploy"))) { process.stderr.write("✘ [ERROR] A request to the Cloudflare API failed. (code 10000)\\n"); process.exit(1); }
  if (args[2].endsWith(".json")) writeFileSync(join(state, "config"), readFileSync(args[2]));
  const url = readFileSync(join(state, "url"), "utf8");
  process.stdout.write("Total Upload: 812.40 KiB / gzip: 160.12 KiB\\nUploaded secondary-spaces (2.10 sec)\\nDeployed secondary-spaces triggers (0.40 sec)\\n  " + url + "\\nCurrent Version ID: 0000-fake\\n");
  appendFileSync(process.env.WRANGLER_OUTPUT_FILE_PATH, JSON.stringify({ type: "wrangler-session", version: 1 }) + "\\n" + JSON.stringify({ type: "deploy", version: 1, worker_name: "secondary-spaces", targets: [url] }) + "\\n");
} else { process.stderr.write("fake wrangler: unexpected " + args.join(" ") + "\\n"); process.exit(2); }
`;

const Call = z.object({ args: z.array(z.string()), stdin: z.string().nullable(), metrics: z.string().nullable() });
const recorded = () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map((line) => Call.parse(JSON.parse(line))) : []);

/** The "Worker": one store for every deploy, as the Durable Object keeps its data across them. */
const store = openStore(join(sandbox, "data"));
let app: { secret: string; fetch: (request: Request) => Response | Promise<Response> } | undefined;
const bootstrapRequests: string[] = [];
async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const secretFile = join(state, "secret");
  const secret = existsSync(secretFile) ? readFileSync(secretFile, "utf8").trim() : "";
  if (app?.secret !== secret) app = secret.length < 24 ? undefined : { secret, fetch: createApp(store, { adminHash: hashToken(secret), version: "0.0.0" }).fetch };
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  if (req.method === "POST" && req.url?.startsWith("/admin/")) {
    bootstrapRequests.push(req.url);
    if (req.url === "/admin/spaces" && bootstrapRequests.length === 1) {
      res.writeHead(404, { "content-type": "text/html" });
      res.end("Not Found");
      return;
    }
  }
  const request = new Request(`http://127.0.0.1${req.url ?? "/"}`, { method: req.method, headers: Object.entries(req.headers).flatMap(([key, value]) => (typeof value === "string" ? [[key, value]] : [])), ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) });
  const response = app ? await app.fetch(request) : Response.json({ ok: false, code: "not_configured" }, { status: 503 });
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
}
let server: Server;
let url = "";

const { SECONDARY_SPACE_URL: _u, SECONDARY_SPACE_TOKEN: _t, CLOUDFLARE_API_TOKEN: _c, ...inherited } = process.env;
const envFor = (config: string) => ({ ...inherited, HOME: sandbox, SECONDARY_CONFIG: join(sandbox, config, "cli.json"), PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(":"), FAKE_WORKER: state, FAKE_CALLS: calls });
const outputs: string[] = [];

function secondary(config: string, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done) => {
    execFile(process.execPath, [CLI, ...args], { cwd: join(here, ".."), env: envFor(config) }, (error, stdout, stderr) => {
      outputs.push(stdout, stderr);
      done({ code: error ? Number(error.code ?? 1) : 0, stdout, stderr });
    });
  });
}
const deploy = (config = "config") => secondary(config, "serve", "--cloudflare", "--name", "Ana Lima", "--space", "garden");
const spaceJson = (config = "config") => z.object({ url: z.string(), token: z.string(), spaces: z.array(z.string()), agents: z.record(z.string(), z.string()) }).parse(JSON.parse(readFileSync(join(sandbox, config, "space.json"), "utf8")));
const secretOf = (config = "config") => readFileSync(join(sandbox, config, "cloudflare", "admin-token"), "utf8").trim();
const flag = (name: string, on: boolean) => (on ? writeFileSync(join(state, name), "") : rmSync(join(state, name), { force: true }));

beforeAll(async () => {
  mkdirSync(bin);
  mkdirSync(state);
  writeFileSync(join(bin, "wrangler"), FAKE_WRANGLER);
  chmodSync(join(bin, "wrangler"), 0o755);
  server = createServer((req, res) => void handle(req, res));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  writeFileSync(join(state, "url"), url);
});

afterAll(async () => {
  await new Promise((done) => server.close(done));
  rmSync(sandbox, { recursive: true, force: true });
});

describe("secondary serve --cloudflare", () => {
  it("stops with the login command when wrangler isn't signed in, and makes nothing", async () => {
    flag("signed-out", true);
    const result = await deploy();
    flag("signed-out", false);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("isn't signed in to Cloudflare");
    expect(result.stderr).toMatch(/\n {2}wrangler login\n/);
    expect(recorded().map((call) => call.args[0])).toEqual(["whoami"]);
    expect(existsSync(join(sandbox, "config", "cloudflare"))).toBe(false);
    expect(existsSync(join(sandbox, "config", "space.json"))).toBe(false);
  }, 30_000);

  it("recovers from a transient edge 404 after health without repeating token issuance", async () => {
    rmSync(calls, { force: true });
    const result = await deploy();
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(bootstrapRequests).toEqual(["/admin/spaces", "/admin/spaces", "/admin/people", "/admin/tokens", "/admin/tokens"]);
    expect(result.stdout).toContain("Made an admin secret in");
    expect(result.stdout).toContain("Set up Ana Lima as the owner.");
    expect(result.stdout).toContain(`This server is ${url}. Its owner is Ana Lima (ana-lima), with the space "garden".`);
    expect(result.stdout).toContain("secondary invite <name>");
    expect(result.stdout).toContain("claude mcp add secondary -- secondary mcp --remote --agent claude-code");

    const secret = secretOf();
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(statSync(join(sandbox, "config", "cloudflare", "admin-token")).mode & 0o777).toBe(0o600);
    expect(statSync(join(sandbox, "config", "cloudflare")).mode & 0o777).toBe(0o700);
    const made = recorded();
    expect(made.map((call) => call.args.slice(0, 2))).toEqual([["whoami", "--json"], ["secret", "put"], ["deploy", "--config"]]);
    expect(made[1]?.args).toEqual(["secret", "put", "ADMIN_TOKEN", "--config", expect.stringMatching(/apps\/server\/wrangler\.jsonc$/)]);
    expect(made[1]?.stdin).toBe(secret);
    expect(made[2]?.args[2]).toMatch(/apps\/server\/wrangler\.jsonc$/);
    expect(made.every((call) => call.metrics === "false")).toBe(true);

    const saved = spaceJson();
    expect(saved).toMatchObject({ url: `${url}/`, spaces: ["garden"] });
    expect(saved.agents["claude-code"]).toMatch(/\S{20,}/);
    const added = await secondary("config", "--json", "add", "https://example.com/soil", "the clearest guide");
    expect(added.code).toBe(0);
    expect(JSON.parse(added.stdout)).toMatchObject({ data: { status: "added", source: { url: "https://example.com/soil" } } });
  }, 60_000);

  it("redeploys on a second run and keeps the secret, the owner and the data", async () => {
    const before = { secret: secretOf(), saved: spaceJson() };
    const tokens = await fetch(`${url}/admin/tokens`, { headers: { authorization: `Bearer ${before.secret}` } }).then((response) => response.json());
    rmSync(calls, { force: true });
    const result = await deploy();
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Using the admin secret in");
    expect(result.stdout).not.toContain("Set up");
    expect(result.stdout).toContain(`This server is ${url}. Its owner is Ana Lima (ana-lima)`);
    expect(recorded().map((call) => call.args[0])).toEqual(["whoami", "secret", "deploy"]);
    expect(recorded()[1]?.stdin).toBe(before.secret);
    expect(secretOf()).toBe(before.secret);
    expect(spaceJson()).toEqual(before.saved);
    expect(await fetch(`${url}/admin/tokens`, { headers: { authorization: `Bearer ${before.secret}` } }).then((response) => response.json())).toEqual(tokens);
    const found = await secondary("config", "--json", "search", "clearest");
    expect(found.stdout).toContain("https://example.com/soil");
  }, 60_000);

  it("opts specific spaces into remote inference only for the requested deployment", async () => {
    rmSync(calls, { force: true });
    for (const flags of [["--semantic-spaces", "garden"], ["--cloudflare", "--semantic-spaces", "garden,*"]]) {
      expect((await secondary("config", "serve", ...flags)).code).not.toBe(0);
    }
    expect(recorded()).toEqual([]);
    const result = await secondary("config", "serve", "--cloudflare", "--name", "Ana", "--semantic-spaces", "garden,orchard");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Workers AI will process existing and future text and searches in garden,orchard");
    const config = JSON.parse(readFileSync(join(state, "config"), "utf8"));
    expect(config).toMatchObject({ ai: { binding: "AI" }, vars: { SECONDARY_AI_SPACES: "garden,orchard" } });
    expect(existsSync(config.main)).toBe(true);
    expect(existsSync(recorded()[2]!.args[2]!)).toBe(false);
    expect(JSON.stringify(config)).not.toContain(secretOf());
  }, 30_000);

  it("stops when wrangler deploy fails, and sets up no owner", async () => {
    flag("fail-deploy", true);
    const result = await deploy("other");
    flag("fail-deploy", false);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("A request to the Cloudflare API failed");
    expect(result.stderr).toContain("wrangler deploy failed (exit 1)");
    expect(existsSync(join(sandbox, "other", "cloudflare", "owner.json"))).toBe(false);
    expect(existsSync(join(sandbox, "other", "space.json"))).toBe(false);
  }, 30_000);

  it("never puts a secret or a token in wrangler's arguments or in what it prints", () => {
    const secrets = [secretOf(), secretOf("other"), spaceJson().token, ...Object.values(spaceJson().agents)];
    const args = recorded().flatMap((call) => call.args);
    for (const secret of secrets) {
      expect(secret.length).toBeGreaterThan(20);
      for (const arg of args) expect(arg).not.toContain(secret);
      for (const output of outputs) expect(output).not.toContain(secret);
    }
  });
});

describe("the deployed URL", () => {
  it("is the workers.dev target wrangler reported, else the first one the CLI may reach", () => {
    const entry = (targets: string[]) => JSON.stringify({ type: "deploy", targets });
    expect(deployedUrl(`${JSON.stringify({ type: "wrangler-session" })}\n${entry(["example.com (custom domain)", "https://secondary-spaces.ana.workers.dev"])}\n`)?.href).toBe("https://secondary-spaces.ana.workers.dev/");
    expect(deployedUrl(entry(["https://spaces.example.com"]))?.href).toBe("https://spaces.example.com/");
    expect(deployedUrl(entry(["http://spaces.example.com", "schedule: * * * * *"]))).toBeNull();
    expect(deployedUrl("not json\n")).toBeNull();
  });
});
