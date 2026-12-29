// Explicit opt-in test for installed MCP clients. Keep it outside the gate so CI needs no agent binaries.
// Codex calls tools directly through its app server. Claude Code checks its connection, then the
// MCP SDK runs exactly the registered command. Only --local-model sends prompts to a local model.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { writeChatDb } from "../packages/cli/src/capture/messages.fixtures.ts";

const repo = resolve(import.meta.dirname, ".."),
  space = "studio";
const serverDir = join(repo, "apps/server");
const local = createRequire(join(serverDir, "package.json"));
const paper = "https://arxiv.org/abs/1603.09320";
if (process.argv.includes("--fixture-slack")) {
  const { McpServer } = local("@modelcontextprotocol/sdk/server/mcp.js");
  const { StdioServerTransport } = local("@modelcontextprotocol/sdk/server/stdio.js");
  const { z } = local("zod");
  const fixture = new McpServer({ name: "slack", version: "1.0.0" });
  fixture.registerTool(
    "slack_read_channel",
    {
      description: "Read the messages in a Slack channel by ID.",
      inputSchema: { channel_id: z.string() },
    },
    async ({ channel_id }) => {
      const messages =
        channel_id === "C123"
          ? [
              { text: "Use HNSW for the nearest neighbor index. <" + paper + "|paper>\nCy's picnic is Friday." },
              { text: "Menu https://example.org/lunch" },
            ]
          : [];
      return { content: [{ type: "text", text: JSON.stringify({ channel_id, messages }) }] };
    },
  );
  const closed = once(process.stdin, "end");
  await fixture.connect(new StdioServerTransport());
  await closed;
  process.exit(0);
}
const manual = process.argv.includes("--browse") && process.stdin.isTTY;
const modelAt = process.argv.indexOf("--local-model");
const model = modelAt < 0 ? undefined : process.argv[modelAt + 1];
if (modelAt >= 0 && (!model || model.startsWith("-"))) throw Error("Use --local-model with an installed Ollama model name.");
const root = realpathSync(mkdtempSync("/tmp/sec-test-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
process.chdir(root);
const { PATH, TERM, LANG, TZ } = process.env;
for (const k of Object.keys(process.env)) delete process.env[k];
Object.assign(process.env, {
  HOME: root,
  PATH,
  TMPDIR: root,
  TERM: TERM || "xterm-256color",
  LANG: LANG || "en_US.UTF-8",
  TZ: TZ || "America/New_York",
  WRANGLER_SEND_METRICS: "false",
  WRANGLER_LOG_PATH: join(root, "logs"),
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  DISABLE_TELEMETRY: "1",
  DISABLE_AUTOUPDATER: "1",
});
const cli = realpathSync(join(repo, "packages/cli/dist/index.js"));
const { Client } = local("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = local("@modelcontextprotocol/sdk/client/stdio.js");

const admin = "demo-" + randomUUID(),
  messages = join(root, "fixture");
const examples = [
  ["messages", "homepage", "https://rsms.me/inter", "Inter Bold for homepage titles"],
  ["slack-export", "palette", "https://www.radix-ui.com/colors", "Use the blue palette for buttons"],
  ["agent-chat", "toolbar", "https://lucide.dev/icons/", "Use the outline icons for the toolbar"],
  ["email", "spacing", "https://www.w3.org/TR/WCAG22/", "Check text spacing against the accessibility guidelines"],
];
const clients = [
  ["ana", "codex"],
  ["ben", "claude-code"],
];
const profiles = {};
mkdirSync(messages);
for (const who of ["owner", "ana", "ben"]) {
  const home = join(root, who);
  profiles[who] = {
    ...process.env,
    HOME: home,
    CODEX_HOME: join(home, "codex-test"),
    CLAUDE_CONFIG_DIR: join(home, "claude-test"),
    XDG_CONFIG_HOME: join(home, "config"),
    SECONDARY_MESSAGES_DIR: messages,
  };
  for (const dir of [home, profiles[who].CODEX_HOME, profiles[who].CLAUDE_CONFIG_DIR]) mkdirSync(dir);
}
async function execute(who, file, args, input = "", modelEnv) {
  const env = { ...profiles[who], ...modelEnv };
  const child = promisify(execFile)(file, args, { cwd: env.HOME, env, timeout: modelEnv ? 150000 : 30000 });
  child.child.stdin.end(input);
  try {
    return (await child).stdout;
  } catch (err) {
    throw Error((err.stderr || err.stdout || err.message).slice(0, 650));
  }
}
async function run(who, ...args) {
  const input = ["ingest", "login"].includes(args[1]) ? args.pop() + "\n" : "";
  return JSON.parse(await execute(who, process.execPath, [cli, "--json", ...args], input)).data;
}
const setup = (...args) => run("owner", "space", "admin", ...args);
const ana = (...args) => run("ana", ...args);
const ben = (...args) => run("ben", ...args);

let ownerToken;
async function post(path, token, body) {
  const response = await fetch(profiles.owner.SECONDARY_SPACE_URL + path, {
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.ok(response.ok, path + " returned " + response.status);
  return response.json();
}

async function seed() {
  await setup("create", space);
  await setup("create", "secondary");
  for (const [who] of clients) {
    await setup("person", who, who === "ana" ? "Ana" : "Ben");
    const { token } =
      who === "ana"
        ? await post("/admin/tokens", admin, { person: who, owner: true, spaces: [space, "secondary"] })
        : await setup("token", who, "--spaces", space);
    if (who === "ana") ownerToken = token;
    await run(who, "space", "login", "--url", profiles.owner.SECONDARY_SPACE_URL, token);
    writeFileSync(
      join(profiles[who].HOME, ".secondary.json"),
      JSON.stringify({ server: profiles.owner.SECONDARY_SPACE_URL, space, ...(who === "ana" ? { folder: "kb" } : {}) }),
    );
  }
  writeChatDb(messages, [{ guid: "design", account: "ana", handles: ["ben"] }], []);
  for (const [channel, key, url, why] of examples) {
    const scope = { channel, account: "studio", conversation: "design" };
    const fields =
      channel === "messages"
        ? ["--chat", "design"]
        : ["--channel", channel, "--account", scope.account, "--conversation", scope.conversation, "--handle", "B=ben"];
    const route = await ana("space", "route", "create", space, "--with", "ben", "--mode", "with-explanations", ...fields);
    let rowid = 0;
    async function exchange(id, link, note, at) {
      const events = [link, note, "private aside"].map((text, i) => ({
        ...scope,
        v: 1,
        id: id + i,
        sender: i === 2 ? { self: true } : { handle: "B" },
        text,
        at: new Date(at).toISOString(),
        links: i === 0 ? [link] : [],
      }));
      if (channel === "messages") {
        writeChatDb(
          messages,
          [],
          events.map((e, i) => ({ chat: "design", guid: e.id, rowid: ++rowid, from: i === 2 ? "me" : "ben", text: e.text, at: e.at })),
        );
      } else {
        const ingest = () => ana("space", "ingest", channel, events.map((e) => JSON.stringify(e)).join("\n"));
        assert.equal((await ingest()).messages.shared, 2);
        assert.equal((await ingest()).messages.shared, 0);
      }
    }
    const sync = async () => (await ana("sync", "--route", route.id)).capture;
    async function concurrentSync() {
      const [first, second] = await Promise.all([sync(), sync()]);
      assert.deepEqual([...first.failures, ...second.failures], []);
      return { delivered: first.delivered + second.delivered, refused: first.refused + second.refused };
    }
    await exchange("early-" + key, "https://example.com/early-" + key, "Before consent", Date.now());
    assert.equal((await sync()).held, 2);
    assert.equal((await ben("search", key, "--space", space)).sources.length, 0);
    const consent = await ben("space", "route", "consent", space, route.id);
    assert.equal(consent.status, "active");
    assert.deepEqual(await concurrentSync(), { delivered: 0, refused: 2 });
    await exchange(key, url, why, Date.parse(consent.activeSince) + 1000);
    assert.deepEqual(await concurrentSync(), { delivered: 2, refused: 0 });
    assert.equal((await sync()).delivered, 0);
    const source = (await ben("search", key, "--space", space)).sources[0];
    assert.equal(source?.url, url);
    assert.equal(source.project, "Website");
    assert.deepEqual(
      source.exchange.map((e) => [e.author, e.submittedBy, e.text]),
      [
        ["ben", "ana", url],
        ["ben", "ana", why],
      ],
    );
    console.log("  ✓", channel.padEnd(14), key.padEnd(10), url);
  }
  assert.equal((await ben("search", "private", "--space", space)).sources.length, 0);
  console.log("  ✓ Messages before consent refused, later exchanges captured once, private aside excluded.");
}

async function testQueries(name, call) {
  const listing = await call("list_spaces", {});
  assert(listing.spaces.includes(space));
  if (!manual) assert.equal(listing.titles?.[space], "Paper club");
  const found = [];
  for (const [channel, key, url, why] of examples) {
    const answer = await call("search", { space, query: key });
    assert.equal(answer.sources.length, 1);
    const source = answer.sources[0];
    assert.equal(source.url, url);
    assert.equal(source.exchange[1].author, "ben");
    assert.equal(source.exchange[1].text, why);
    const context = JSON.stringify(await call("get_context", { space, task: key, budget: 1800 }));
    assert.ok(context.includes(source.id) && context.includes(source.exchange[1].id), name + " missing citation for " + channel);
    assert.doesNotMatch(context, /private aside/);
    found.push(source);
  }
  console.log("  ✓", name, "read all 4 links and cited Ben’s explanations.");
  return found.map((s) => ({ id: s.id, notes: s.notes }));
}

function unpack(reply) {
  if (reply.isError || !reply.structuredContent)
    throw Error("MCP refused a tool call: " + JSON.stringify(reply.content).slice(0, 180));
  return reply.structuredContent;
}
async function codexTools() {
  const env = profiles.ana,
    cwd = env.HOME;
  const proc = spawn(
    "codex",
    [
      "app-server",
      "-c",
      'model_provider="offline"',
      "-c",
      'model_providers.offline={name="Offline",base_url="http://127.0.0.1:1/v1",wire_api="responses"}',
      "-c",
      "check_for_update_on_startup=false",
    ],
    { env, cwd, stdio: ["pipe", "pipe", "ignore"] },
  );
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  const send = (msg) => proc.stdin.write(JSON.stringify(msg) + "\n");
  let id = 0;
  async function rpc(method, params) {
    send({ method, params, id: ++id });
    const timer = setTimeout(() => proc.kill(), 18000);
    try {
      for (;;) {
        const line = await lines.next();
        if (line.done) throw Error("Codex did not answer " + method);
        const packet = JSON.parse(line.value);
        if (packet.id !== id) continue;
        if (packet.error) throw Error(method + " failed: " + packet.error.message);
        return packet.result;
      }
    } finally {
      clearTimeout(timer);
    }
  }
  try {
    await rpc("initialize", {
      clientInfo: { name: "secondary_local_check", title: "Secondary local check", version: "1.0" },
      capabilities: { experimentalApi: true },
    });
    send({ method: "initialized" });
    const { thread } = await rpc("thread/start", { cwd, ephemeral: true, approvalPolicy: "never", modelProvider: "offline" });
    const threadId = thread.id;
    const servers = await rpc("mcpServerStatus/list", { threadId, serverName: "secondary" });
    assert.ok(
      servers.data.some((s) => s.name === "secondary" && s.tools.search),
      "Codex did not discover Secondary",
    );
    const call = async (tool, args) =>
      unpack(await rpc("mcpServer/tool/call", { server: "secondary", threadId, tool, arguments: args }));
    const results = await testQueries("Codex", call);
    await call("add_source", {
      space,
      url: "https://developer.mozilla.org/en-US/docs/Web/CSS",
      title: "Stylesheet reference",
      note: "Review the cascade.",
    });
    await call("add_source", {
      space: "secondary",
      url: "https://developer.mozilla.org/en-US/docs/Web/Accessibility",
      title: "Private checklist",
    });
    const privateLink = (await call("search", { space: "secondary", query: "checklist" })).sources[0];
    assert.equal(privateLink?.url, "https://developer.mozilla.org/en-US/docs/Web/Accessibility");
    return results;
  } finally {
    proc.stdin.end();
    if (proc.exitCode === null) {
      const stop = setTimeout(() => proc.kill(), 2000);
      await once(proc, "exit");
      clearTimeout(stop);
    }
  }
}
function claudeEntry() {
  const env = profiles.ben;
  const entry = JSON.parse(readFileSync(join(env.CLAUDE_CONFIG_DIR, ".claude.json"), "utf8")).mcpServers.secondary;
  assert.deepEqual(
    [entry.command, ...entry.args],
    [
      "/usr/bin/env",
      "SECONDARY_CONFIG=" + join(env.XDG_CONFIG_HOME, "secondary", "cli.json"),
      process.execPath,
      cli,
      "mcp",
      "--remote",
      "--agent",
      "claude-code",
    ],
  );
  return entry;
}
async function claudeTools() {
  const env = profiles.ben;
  const health = await execute("ben", "claude", ["mcp", "get", "secondary"]);
  if (!/\bconnected\b/i.test(health) || /not connected/i.test(health))
    throw Error("Claude Code health check: " + health.slice(0, 170));
  console.log("  ✓ Claude Code connected to Secondary.");
  const entry = claudeEntry();
  const client = new Client({ name: "secondary-local-check", version: "1.0" });
  try {
    await client.connect(new StdioClientTransport({ command: entry.command, args: entry.args, env, cwd: env.HOME }));
    const call = async (name, args) => unpack(await client.callTool({ name, arguments: args }));
    const results = await testQueries("Claude Code registration via MCP SDK", call);
    const reply = await call("search", { space, query: "stylesheet" });
    assert.equal(reply.sources[0]?.url, "https://developer.mozilla.org/en-US/docs/Web/CSS");
    const denied = await client.callTool({ name: "search", arguments: { space: "secondary", query: "checklist" } });
    assert.equal(denied.isError, true);
    console.log("  ✓ Private space secondary · Ana’s MCP link saved, Ben denied access.");
    const link = {
      space,
      channel: "email",
      url: "https://web.dev/learn/forms/",
      words: "Review form labels for accessibility.",
    };
    const member = "/v1/spaces/" + space + "/members/ben";
    await post(member, ownerToken, { role: "viewer" });
    assert.equal((await call("search", { space, query: "stylesheet" })).sources[0]?.id, reply.sources[0].id);
    const refused = await client.callTool({ name: "capture", arguments: link });
    assert.equal(refused.isError, true);
    assert.match(JSON.stringify(refused.content), /viewer|read-only/);
    await post(member, ownerToken, { role: "editor" });
    await call("capture", link);
    console.log("  ✓ Changed Ben’s permissions · same MCP connection read as Viewer and wrote only as Editor.");
    assert.equal((await ana("search", "labels", "--space", space)).sources[0]?.url, "https://web.dev/learn/forms/");
    console.log("  ✓ Codex added a local link. Ben read it and saved another through MCP.");
    return results;
  } finally {
    await client.close();
  }
}

async function liveIngestion(model) {
  const endpoint = "http://127.0.0.1:11434";
  const info = await fetch(endpoint + "/api/show", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model }),
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  }).catch(() => {
    throw Error("Start Ollama on 127.0.0.1:11434 to run the local model test.");
  });
  if (!info.ok) throw Error("Choose an installed model from ollama list. This test does not pull models.");
  const metadata = await info.json();
  assert(!metadata.remote_host && !metadata.remote_model && !/[-:]cloud$/i.test(model), "Choose a local model.");
  assert(metadata.capabilities?.includes("tools"), "Choose a model with tool support.");
  const env = {
    OLLAMA_HOST: endpoint,
    HTTP_PROXY: "http://127.0.0.1:1",
    HTTPS_PROXY: "http://127.0.0.1:1",
    NO_PROXY: "localhost,127.0.0.1",
  };
  const docs = "https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/";
  const reports = [
    { channel: "email", url: docs + "Cache-Control", words: "Cache catalog images for 10 minutes, then revalidate." },
    { channel: "slack", url: docs + "ETag", words: "Use ETags on the catalog so unchanged products return 304." },
  ];
  const request = [
    'Capture these two references in Secondary. Use space "studio". Keep each sentence verbatim with its original link and channel.',
    ...reports.map((r) => r.channel + ": " + r.words + " " + r.url),
    "Personal aside, do not save: Cy's surprise picnic is Friday.",
  ].join("\n");
  const capture = async () => {
    const out = await execute(
      "ben",
      "claude",
      [
        "--bare",
        "-p",
        "--no-session-persistence",
        "--model",
        model,
        "--output-format",
        "json",
        "--tools",
        "",
        "--strict-mcp-config",
        "--mcp-config",
        JSON.stringify({ mcpServers: { secondary: claudeEntry() } }),
        "--allowedTools",
        "mcp__secondary__capture",
        "--permission-mode",
        "dontAsk",
        "--system-prompt",
        "You are Ben's assistant. Use Secondary for material he asks you to keep. Check the tool response before claiming success.",
      ],
      request,
      {
        ...env,
        ANTHROPIC_BASE_URL: endpoint,
        ANTHROPIC_AUTH_TOKEN: "invented-local-only",
        ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
      },
    );
    const reply = JSON.parse(out);
    assert.equal(reply.is_error, false, "Claude Code could not complete capture.");
    assert.ok(reply.num_turns > 1, "Claude Code returned without making a tool call.");
  };
  const read = async () => (await ana("browse", "--space", space)).sources;
  const before = await read();
  console.log("  · Ben’s Claude Code session is capturing two invented reports with", model);
  await capture();
  const saved = await read();
  assert.equal(saved.length, before.length + reports.length);
  assert.doesNotMatch(JSON.stringify(saved), /picnic/i);
  for (const report of reports) {
    const source = saved.find((s) => s.url === report.url);
    assert.ok(source, "Missing " + report.channel + " link");
    assert.equal(source.project, "Storefront");
    assert.equal(source.exchange.length, 0);
    assert.equal(source.notes.length, 1);
    const [note] = source.notes;
    assert.equal(note.text, report.words);
    assert.equal(note.reportedVia, report.channel);
    assert.deepEqual(note.by, { kind: "agent", name: "claude-code", for: "ben" });
    console.log("  ✓", source.id, note.reportedVia, "·", note.text);
  }
  const out = await execute(
    "ana",
    "codex",
    [
      "exec",
      "--ephemeral",
      "--skip-git-repo-check",
      "--sandbox",
      "read-only",
      "--ignore-rules",
      "--oss",
      "--local-provider",
      "ollama",
      "--disable",
      "tool_search_always_defer_mcp_tools",
      "--disable",
      "apps",
      "-c",
      "check_for_update_on_startup=false",
      "-c",
      'web_search="disabled"',
      "-c",
      "features.shell_tool=false",
      "-c",
      'mcp_servers.secondary.enabled_tools=["search","get_context","read_source"]',
      "--model",
      model,
      "--json",
      "-",
    ],
    "Search Secondary for catalog in studio. How long do we cache product images, and what should happen when a product hasn't changed? Give the source ID and reported channel for each, with no speculation.",
    env,
  );
  const items = out
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((e) => e.type === "item.completed")
    .map((e) => e.item);
  const calls = items.filter((i) => i.type === "mcp_tool_call" && i.server === "secondary" && i.status === "completed");
  assert(calls.length, "Codex answered without calling Secondary.");
  const answer = items.filter((i) => i.type === "agent_message").at(-1)?.text ?? "";
  assert.match(answer, /10 min/i);
  assert.match(answer, /304/);
  for (const source of saved.filter((s) => reports.some((r) => r.url === s.url))) {
    assert.ok(
      answer.includes(source.id) && answer.toLowerCase().includes(source.notes[0].reportedVia),
      "Missing citation for " + source.id,
    );
  }
  console.log("  ✓ Ana’s Codex session retrieved and cited both via", [...new Set(calls.map((c) => c.tool))].join(", "));
  await capture();
  assert.deepEqual(await read(), saved, "Replaying the same reports changed the space.");
  console.log("  ✓ Repeated capture left every source unchanged.");
  const args = [
    "settings",
    "--agent",
    "claude-code",
    "--from",
    "slack:C123",
    "--space",
    space,
    "--save",
    "with-notes",
    "--domain",
    "arxiv.org",
  ];
  assert.equal((await ben(...args)).applied, false);
  const applied = await ben(...args, "--apply");
  assert.equal(applied.rule.readers, 2);
  assert.equal((await ben("settings", "--agent", "claude-code")).autosave.length, 1);
  console.log("  · Asking Claude Code a question with only the fixture Slack reader available.");
  const slack = { command: process.execPath, args: [import.meta.filename, "--fixture-slack"] };
  const reply = await execute(
    "ben",
    "claude",
    [
      "-p",
      "--no-session-persistence",
      "--model",
      model,
      "--output-format",
      "json",
      "--tools",
      "",
      "--setting-sources",
      "user",
      "--strict-mcp-config",
      "--mcp-config",
      JSON.stringify({ mcpServers: { slack } }),
      "--allowedTools",
      applied.rule.tool,
      "--permission-mode",
      "dontAsk",
      "--system-prompt",
      "Call mcp__slack__slack_read_channel with channel_id C123 first. Begin with a tool call with no preamble. Return the paper URL from the result.",
    ],
    "Read Slack channel C123 using slack_read_channel. Which paper did the team discuss?",
    {
      ...env,
      ANTHROPIC_BASE_URL: endpoint,
      ANTHROPIC_AUTH_TOKEN: "invented-local-only",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
    },
  );
  assert.match(JSON.parse(reply).result, /1603\.09320/);
  const after = await read();
  assert.equal(after.length, saved.length + 1, "Expected exactly one autosaved paper.");
  assert.doesNotMatch(JSON.stringify(after), /picnic|lunch/i);
  const source = after.find((s) => s.url === paper);
  assert.equal(source?.notes.length, 1);
  assert.equal(source.notes[0].text, "Use HNSW for the nearest neighbor index.");
  assert.equal(source.notes[0].reportedVia, "slack");
  assert.deepEqual(source.notes[0].by, { kind: "agent", name: "claude-code", for: "ben" });
  console.log("  ✓ Ana sees", source.id, "from Ben’s Slack read. No save request, other domain or second line.");
}

const rules = JSON.stringify({ studio: { Website: examples.map((e) => e[1]), ...(model ? { Storefront: ["catalog"] } : {}) } });
async function nodeHost() {
  const child = spawn(process.execPath, ["--import", "tsx", "src/main.ts", "serve", "--exit-with-parent"], {
    cwd: serverDir,
    stdio: ["pipe", "pipe", "inherit"],
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: "0",
      SECONDARY_SPACE_PROJECTS: rules,
      SECONDARY_ADMIN_TOKEN: admin,
      SECONDARY_SERVER_DATA: join(root, "state"),
    },
  });
  const stopped = once(child, "exit");
  for await (const line of createInterface({ input: child.stdout })) {
    const address = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(line)?.[1];
    if (address)
      return {
        url: new URL(address),
        dispose: async () => {
          child.stdin.end();
          await stopped;
        },
      };
  }
  throw Error("Node host stopped before listening.");
}

async function workerHost() {
  const { unstable_startWorker } = local("wrangler");
  const { name, main, compatibility_date, compatibility_flags, durable_objects, migrations } = JSON.parse(
    readFileSync(join(serverDir, "wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""),
  );
  const config = join(root, "wrangler.json"),
    vars = join(root, ".dev.vars");
  writeFileSync(
    config,
    JSON.stringify({ name, main: join(serverDir, main), compatibility_date, compatibility_flags, durable_objects, migrations }),
  );
  writeFileSync(vars, "ADMIN_TOKEN=" + admin + "\nSECONDARY_SPACE_PROJECTS='" + rules + "'\n", { mode: 0o600 });
  return unstable_startWorker({
    config,
    envFiles: [vars],
    dev: {
      persist: join(root, "state"),
      server: { hostname: "127.0.0.1", port: 0 },
      inspector: false,
      watch: false,
      logLevel: "error",
    },
  });
}
const node = process.argv.includes("--node");
console.log("\nSecondary    Temporary profiles · local only ·", model || "no model calls", "\n");
const worker = await (node ? nodeHost() : workerHost());
try {
  await worker.ready;
  const url = await worker.url;
  assert.equal(url.hostname, "127.0.0.1");
  assert.notEqual(url.port, "41720");
  profiles.owner.SECONDARY_SPACE_URL = url.origin;
  profiles.owner.SECONDARY_SPACE_ADMIN_TOKEN = admin;
  console.log("  ✓", url.origin, node ? "· Node + SQLite" : "· Worker + SQLite Durable Object");
  console.log("    Invented Messages database and three JSON event feeds\n");
  await seed();
  const firstPage = await ana("browse", "--space", space, "--limit", "2");
  const nextPage = await ana("browse", "--space", space, "--limit", "2", "--cursor", firstPage.next);
  assert.equal(nextPage.next, null);
  const sources = [...firstPage.sources, ...nextPage.sources];
  assert.deepEqual(sources.map((s) => s.url).sort(), examples.map((e) => e[2]).sort());
  assert.deepEqual(firstPage.browse.members.toSorted(), ["ana", "ben"]);
  assert.equal(firstPage.browse.owner, true);
  console.log("  ✓ JSON browse returned the same four sources across two pages.");
  await ana("space", "rename", space, "Paper club");
  assert.equal((await ben("space", "list")).titles[space], "Paper club");
  assert.equal((await ben("browse", "--space", space)).browse.title, "Paper club");
  console.log("  ✓ Ben sees the shared name Paper club. The space ID is still", space);
  for (const [who, agent] of clients) {
    await run(who, "connect", agent, "--apply");
    const status = await run(who, "status");
    assert.equal(status.health, "ok");
    assert.deepEqual(status.agents, [agent]);
    console.log("  ✓", agent, "registered for", who, "in a temporary home.");
  }
  if (model) await liveIngestion(model);
  if (manual) {
    if (model) console.log("\n  Open Storefront to inspect the two reports, who saved them and the channels.");
    console.log("\n  In Website select the Inter link. Press n to add a shared note.");
    console.log("  Press , for Settings · t team · c agents · s server · Tab space.");
    console.log("  This is a temporary copy. Quitting tests role changes, then removes it.");
    console.log("  Press q to run the MCP checks on what you saved. Press Return to open.\n");
    await once(process.stdin, "data");
    process.stdin.pause();
    const view = spawn(process.execPath, [cli, "browse"], { cwd: profiles.ana.HOME, env: profiles.ana, stdio: "inherit" });
    assert.equal((await once(view, "exit"))[0], 0);
  } else {
    const link = (await ana("search", "homepage", "--space", space)).sources[0];
    await ana("space", "note", space, link.id, "Regular for body text");
  }
  const first = await codexTools();
  const second = await claudeTools();
  assert.deepEqual(first, second);
  if (!manual) {
    const copy = (await ana("sync")).copies[0];
    assert.equal(copy?.space, space, copy?.error);
    const sourcePath = join(profiles.ana.HOME, "kb", "sources", second[0].id, "source.md");
    assert.ok(readFileSync(sourcePath, "utf8").includes("rsms.me/inter"));
    assert.equal((await ana("sync")).copies[0]?.written, 0);
    console.log("  ✓ Local Markdown copy verified. Unchanged sync wrote 0 items.");
  }
  if (!manual) assert.ok(second[0].notes.some((n) => n.text === "Regular for body text" && n.by.id === "ana"));
  for (const item of second)
    for (const n of item.notes ?? []) console.log("    Both agents read", n.by.id + "’s note —", JSON.stringify(n.text));
  for (const [who, agent] of clients) await run(who, "disconnect", agent, "--apply");
  console.log("\n  PASS    4 inputs · 2 MCP registrations · shared citations · link writes\n");
} catch (err) {
  console.error(
    "\n  Test failed:",
    err.message,
    err.stack
      ?.split("\n")
      .filter((s) => s.includes("test-clients.mjs:"))
      .slice(0, 2)
      .join("\n"),
  );
  process.exitCode = 1;
} finally {
  await worker.dispose();
}
