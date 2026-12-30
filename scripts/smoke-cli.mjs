import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { endianness, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { writeChatDb } from "../packages/cli/src/capture/messages.fixtures.ts";

const repo = resolve(import.meta.dirname, "..");
const cli = join(repo, "packages/cli/dist/index.js");
const admin = "smoke-admin-invented-0123456789abcdef";
const serverDir = join(repo, "apps/server");
const rules = JSON.stringify({ garden: { Navigation: ["hierarchical learning"] } });

// The built CLI makes blocking calls. Keep the local Worker runtime in a separate process too.
if (process.argv[2] === "--local-runtime") {
  const state = process.env.SECONDARY_SERVER_DATA;
  assert.ok(/^sec-cli-[a-zA-Z0-9]{6}$/.test(basename(process.env.HOME)));
  assert.ok(state && state === join(process.env.HOME, "data"));
  const { unstable_startWorker } = createRequire(join(serverDir, "package.json"))("wrangler");
  const vars = join(process.env.HOME, ".dev.vars");
  writeFileSync(vars, `ADMIN_TOKEN=${admin}\nSECONDARY_SPACE_PROJECTS='${rules}'\n`, { mode: 0o600 });
  // Wrangler can call real services in dev. Copy only the local runtime settings.
  const { name, main, compatibility_date, compatibility_flags, durable_objects, migrations } =
    JSON.parse(readFileSync(join(serverDir, "wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
  const config = join(process.env.HOME, "wrangler.json");
  const entry = resolve(serverDir, main);
  const port = Number(process.env.SMOKE_AI_PORT);
  const wrapper = join(process.env.HOME, "binding.ts");
  if (port) {
    assert.ok(Number.isInteger(port) && port >= 49152 && port <= 65535);
    writeFileSync(wrapper, `import worker, { SpaceServer as Server } from ${JSON.stringify(entry)};
      export default worker;
      export class SpaceServer extends Server {
        constructor(ctx, env) {
          super(ctx, { ...env, SECONDARY_AI_SPACES: "garden", AI: {
            async run(model, { text }) {
              const response = await fetch("http://127.0.0.1:${port}/", {
                method: "POST", redirect: "manual", body: JSON.stringify({ model, text })
              });
              if (!response.ok) throw Error("Local embedding fixture failed");
              return response.json();
            }
          } });
        }
      }`);
  }
  writeFileSync(config, JSON.stringify({ name, compatibility_date, compatibility_flags, durable_objects, migrations, main: port ? wrapper : entry }));
  const worker = await unstable_startWorker({
    config, envFiles: [vars],
    dev: { persist: state, server: { hostname: "127.0.0.1", port: Number(process.env.PORT) }, inspector: false, watch: false, logLevel: "error" },
  });
  await worker.ready;
  console.log("listening on " + await worker.url);
  process.stdin.resume();
  await once(process.stdin, "end");
  await worker.dispose();
  process.exit(0);
}

const hosted = process.argv.includes("--worker");
const portAt = process.argv.indexOf("--embedding-port");
let embeddingPort = portAt > 0 ? Number(process.argv[portAt + 1]) : undefined;
if (portAt > 0) assert.ok(hosted && Number.isInteger(embeddingPort) && embeddingPort >= 49152 && embeddingPort <= 65535);
const modelAt = process.argv.indexOf("--model-dir");
let model = modelAt > 0 ? resolve(process.argv[modelAt + 1]) : undefined;
if (hosted && model) throw new Error("A local model directory is for the Node server only.");
const home = mkdtempSync(join(tmpdir(), "sec-cli-"));
const env = { HOME: home, PATH: process.env.PATH };
let server;
async function stop() {
  if (!server || server.exitCode !== null || server.signalCode !== null) return;
  const stopped = once(server, "exit");
  if (hosted) server.stdin.end();
  else server.kill("SIGTERM");
  assert.equal((await stopped)[0], 0);
}
async function start() {
  const port = env.SECONDARY_SPACE_URL ? new URL(env.SECONDARY_SPACE_URL).port : "0";
  const args = hosted ? [import.meta.filename, "--local-runtime"] : ["--import", "tsx", "src/main.ts"];
  server = spawn(process.execPath, args, {
    cwd: serverDir, stdio: ["pipe", "pipe", "inherit"],
    env: { HOME: home, PATH: process.env.PATH, SECONDARY_SERVER_DATA: join(home, "data"), SECONDARY_ADMIN_TOKEN: admin, PORT: port, SECONDARY_SPACE_PROJECTS: rules,
      ...(embeddingPort ? { SMOKE_AI_PORT: String(embeddingPort) } : {}), WRANGLER_SEND_METRICS: "false", WRANGLER_LOG_PATH: join(home, "logs"), ...(model ? { SECONDARY_SPACE_MODEL_DIR: model } : {}) },
  });
  const lines = createInterface({ input: server.stdout });
  for await (const line of lines) {
    const url = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(line)?.[1];
    if (url) {
      if (port !== "0") assert.equal(env.SECONDARY_SPACE_URL, url);
      env.SECONDARY_SPACE_URL = url;
      return;
    }
  }
  throw new Error("The local test server stopped before listening.");
}

try {
  await start();
  const version = execFileSync(process.execPath, [cli, "--version"], { env, cwd: home, encoding: "utf8" }).trim();
  const health = await fetch(env.SECONDARY_SPACE_URL + "/health", { redirect: "error" });
  assert.equal(health.status, 200);
  assert.equal((await health.json()).version, version, "The CLI and server release versions differ");
  console.log(`Built CLI and ${hosted ? "local Worker" : "Node server"} agree on version ${version}.`);
  const messages = join(home, "messages");
  mkdirSync(messages);
  const run = (who, token, ...args) => {
    const dir = join(home, who);
    mkdirSync(dir, { recursive: true });
    const input = args[1] === "ingest" || args[1] === "finish" ? args.pop() : args[1] === "login" ? token + "\n" : "";
    const output = execFileSync(process.execPath, [cli, "--json", ...args], {
      cwd: dir, encoding: "utf8", timeout: 15000, input, stdio: ["pipe", "pipe", "pipe"],
      env: { ...env, HOME: dir, SECONDARY_MESSAGES_DIR: messages, ...(args[0] === "init" ? { PATH: dir } : {}),
        ...(token === admin ? { SECONDARY_SPACE_ADMIN_TOKEN: admin } : { SECONDARY_SPACE_TOKEN: token }) },
    });
    return JSON.parse(output).data;
  };
  const setup = (...args) => run("ana", admin, "space", "admin", ...args);
  setup("create", "garden");
  setup("person", "ana", "Ana");
  const issued = await fetch(env.SECONDARY_SPACE_URL + "/admin/tokens", {
    method: "POST", headers: { authorization: "Bearer " + admin, "content-type": "application/json" },
    body: JSON.stringify({ person: "ana", owner: true, spaces: ["garden"] }),
  });
  assert.equal(issued.ok, true);
  const ownerToken = (await issued.json()).token;
  const ana = (...args) => run("ana", ownerToken, ...args);
  const ben = (...args) => run("ben", undefined, ...args);
  // Exercise a one-use join code entirely inside this loopback fixture.
  const code = ana("invite", "Ben", "--space", "garden").join.split(" ").at(-1);
  const joined = ben("join", code, "--agent", "ben-agent");
  assert.deepEqual(joined.spaces, ["garden"]);
  assert.equal(joined.person.id, "ben");
  assert.equal(ana("settings", "--space", "garden").memory, "balanced");
  assert.equal(ana("settings", "--space", "garden", "--memory", "manual").memory, "manual");
  assert.equal(ben("settings", "--space", "garden").memory, "manual");
  assert.equal(ana("settings", "--space", "garden", "--memory", "balanced").memory, "balanced");
  const agents = [];
  for (const id of ["ana", "ben"]) {
    const agent = id === "ben" ? JSON.parse(readFileSync(joined.path, "utf8")).agents["ben-agent"]
      : setup("token", id, "--spaces", "garden", "--agent", "ana-agent").token;
    assert.ok(agent && agent !== ownerToken);
    const tool = (name, input) => {
      const requests = [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: id, version: "1" } } },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: { space: "garden", ...input } } },
      ];
      const dir = join(home, id);
      const lines = execFileSync(process.execPath, [cli, "mcp", "--remote", env.SECONDARY_SPACE_URL], {
        env: { ...env, HOME: dir, SECONDARY_SPACE_TOKEN: agent }, cwd: dir, timeout: 15000, encoding: "utf8",
        input: requests.map(r => JSON.stringify(r)).join("\n") + "\n",
      });
      const response = lines.trim().split("\n").map(line => JSON.parse(line)).find(r => r.id === 2);
      assert.ok(response?.result?.structuredContent && !response.result.isError, "MCP failed for " + id + " " + name);
      return response.result.structuredContent;
    };
    agents.push(Object.assign((...args) => run(id, agent, ...args), { tool }));
  }
  setup("create", "personal");
  const owner = setup("token", "ana", "--spaces", "personal").token;
  const personal = (...args) => run("ana", owner, ...args);
  const library = join(home, "invented-library");
  const item = (id, data) => {
    const dir = join(library, "items", id + ".info");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "info.json");
    writeFileSync(file, JSON.stringify(data));
    return file;
  };
  const saved = item("paper", { url: "https://example.com/private", title: "Private paper", notes: "method", tags: ["research"] });
  const original = readFileSync(saved);
  item("note", { url: "secondary:local/ana-note", mediaType: "text", description: "A preserved observation" });
  item("gone", { url: "https://example.com/gone", deletedAt: new Date().toISOString() });
  const load = () => personal("space", "import-library", "personal", library);
  assert.deepEqual(load(), { imported: 2, unchanged: 0, skipped: 1, unreadable: 0 });
  assert.equal(load().unchanged, 2);
  assert.deepEqual(readFileSync(saved), original);
  assert.match(JSON.stringify(personal("search", "observation", "--space", "personal")), /secondary:local/);
  const sessions = join(home, "invented-sessions");
  const project = join(home, "garden");
  const folder = join(sessions, project.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(folder, { recursive: true });
  const human = { type: "user", uuid: "m1", sessionId: "s1", timestamp: new Date().toISOString(), cwd: project,
    origin: { kind: "human" }, message: { role: "user", content: "Try https://example.com/seedling" } };
  writeFileSync(join(folder, "ana.jsonl"), JSON.stringify(human) + "\n");
  const read = () => personal("space", "import-sessions", "personal", "claude-code", sessions, "--project", project);
  assert.equal(read().imported, 1);
  assert.equal(read().imported, 0);
  setup("token", "ben", "--spaces", "personal");
  assert.throws(load, /only you can read/);
  console.log("Private imports: links, notes, sessions, repeat import, unchanged input and audience checks passed.");
  const key = join(home, "device.key");
  const file = join(home, "finished.jsonl");
  const raw = JSON.stringify({ ...human, message: { role: "user", content: "mintarchive " + " ".repeat(220000) } }) + "\n";
  writeFileSync(file, raw);
  ana("trace", "key", key);
  const snapshot = ana("trace", "import", file, "--project", "garden");
  assert.equal(ana("trace", "import", file, "--project", "garden").unchanged, true);
  rmSync(file);
  const secondToken = setup("token", "ana", "--spaces", "garden");
  const device = (...args) => run("second-device", secondToken.token, "trace", ...args);
  const pull = ["sync", "--key", key, "--apply"];
  assert.equal(ana("trace", "sync", "--key", key, "--push", snapshot.id).preview, true);
  assert.equal(device(...pull).imported, 0);
  assert.equal(ana("trace", ...pull, "--push", snapshot.id).total, 2);
  assert.equal(ana("trace", ...pull, "--push", snapshot.id).requests, 1);
  assert.equal(device(...pull).imported, 1);
  assert.equal(device(...pull).imported, 0);
  assert.equal(device("search", "mintarchive")[0].project, "garden");
  assert.equal(device("view", snapshot.id, "--limit", "1").items[0].ordinal, 1);
  const page = join(home, "dialogue.html");
  device("export", snapshot.id, "--format", "html", "--out", page);
  assert.match(readFileSync(page, "utf8"), /mintarchive/);
  assert.deepEqual(ana("search", "mintarchive", "--space", "garden").sources, []);
  assert.equal(ben("trace", ...pull).imported, 0);
  const recovered = join(home, "restored.jsonl");
  device("export", snapshot.id, "--format", "original", "--out", recovered);
  assert.equal(readFileSync(recovered, "utf8"), raw);
  assert.equal(ana("trace", ...pull, "--remove", snapshot.id).removed, snapshot.id);
  assert.equal(device(...pull).removedFromServer, 1);
  assert.throws(() => ana("trace", ...pull, "--push", snapshot.id), /trace_conflict/);
  assert.equal(device("forget", snapshot.id, "--apply").removed, snapshot.id);
  assert.deepEqual(device("search", "mintarchive"), []);
  {
    const inbox = join(home, "finished");
    mkdirSync(inbox);
    const done = join(sessions, "finished.jsonl");
    writeFileSync(done, JSON.stringify({ ...human, message: { role: "user", content: "We decided to water the orchard early." } }));
    const event = JSON.stringify({ hook_event_name: "SessionEnd", cwd: home, session_id: "s1", transcript_path: done });
    const hook = ["trace", "finish", "--root", sessions, "--cwd", home, "--project", "garden", "--sync-with", inbox, "--apply", event];
    const finished = ana(...hook);
    assert.equal(ana(...hook).unchanged, true);
    rmSync(done);
    const watch = ["trace", "watch", inbox, "--key", key, "--once", "--project", "garden"];
    assert.equal(ana(...watch).files, 0);
    assert.equal(device(...pull).imported, 0);
    assert.equal(ana(...watch, "--apply").uploaded, 1);
    assert.equal(ana(...watch, "--apply").uploaded, 0);
    assert.equal(device(...pull).imported, 1);
    assert.equal(device("resume", "--project", "garden", "--provider", "claude-code").id, finished.id);
    assert.equal(device("decisions", "--project", "garden")[0].status, "candidate");
    device("review", finished.id, "1", "accepted");
    assert.equal(ana("trace", "decisions", "--project", "garden")[0].status, "candidate");
    assert.equal(device("recall", "orchard", "--project", "garden")[0].id, finished.id);
    const privateRequests = [
      { id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }, { method: "notifications/initialized" },
      { id: 2, method: "tools/list" },
      { id: 3, method: "tools/call", params: { name: "resume_session", arguments: { provider: "claude-code" } } },
    ];
    const replies = execFileSync(process.execPath, [cli, "trace", "mcp", "--project", "garden"], {
      cwd: home, env: { ...env, HOME: join(home, "second-device") }, timeout: 15000, encoding: "utf8",
      input: privateRequests.map(r => JSON.stringify({ jsonrpc: "2.0", ...r })).join("\n") + "\n",
    }).trim().split("\n").map(line => JSON.parse(line));
    assert.equal(replies[1].result.tools.length, 3);
    assert.equal(JSON.parse(replies[2].result.content[0].text).data.accepted[0].id, finished.id);
    console.log("SessionEnd, automatic encrypted delivery, local review and second-device private MCP handoff passed.");
  }
  console.log("Private traces passed encrypted two-device sync, retry, person isolation, offline recovery and removal.");
  const chat = { guid: "papers", account: "ana", handles: ["ben"] };
  writeChatDb(messages, [chat, { guid: "private", account: "ana", handles: ["cy"] }], []);
  const flags = ["garden", "--with", "ben", "--chat", "papers", "--mode", "with-explanations"];
  assert.deepEqual(ana("space", "route", "preview", ...flags).server.audience, ["ana", "ben"]);
  ana("space", "login");
  const init = ["init", "--host", "saved", "--space", ...flags];
  const plan = ana(...init);
  assert.deepEqual(plan.capture.audience, ["ana", "ben"]);
  assert.equal(plan.capture.mode, "with-explanations");
  assert.equal(plan.applied, false);
  assert.deepEqual(ana("space", "route", "list", "garden"), []);
  const { route } = ana(...init, "--apply");
  assert.equal(route.status, "waiting_for_consent");
  const before = ana("settings");
  assert.throws(() => ana(...init, "--context", "off", "--apply"), /already has route/);
  assert.deepEqual(ana("settings"), before);
  assert.equal(ana("space", "route", "list", "garden").length, 1);
  assert.equal(ben("space", "route", "consent", "garden", route.id).status, "active");
  const at = new Date().toISOString();
  const later = seconds => new Date(Date.parse(at) + seconds * 1000).toISOString();
  const row = { chat: "papers", at, from: "ben" };
  writeChatDb(messages, [], [
    { ...row, rowid: 1, guid: "link", text: "hierarchical learning for self-driving cars https://example.com/hierarchy" },
    { ...row, at: later(1), rowid: 2, guid: "why", text: "Helps with planning" },
    { ...row, at: later(2), rowid: 3, guid: "reply", from: "me", text: "Useful for our project", thread: "link" },
    { ...row, at: later(3), rowid: 4, guid: "private", from: "me", text: "Private aside" },
    { chat: "private", rowid: 5, guid: "cy-link", from: "cy", at, text: "hierarchical learning https://example.com/confidential" },
  ]);
  assert.equal(ana("sync").capture.delivered, 3);
  assert.equal(ana("sync").capture.delivered, 0);
  assert.equal(ana("space", "route", "pause", "garden", route.id).state, "paused");
  writeChatDb(messages, [], [{ ...row, rowid: 6, guid: "paused", text: "https://example.com/paused" }]);
  assert.equal(ana("sync").capture.delivered, 0);
  assert.equal(ana("space", "route", "resume", "garden", route.id).state, "on");
  assert.equal(ana("sync").capture.delivered, 0);
  assert.doesNotMatch(JSON.stringify(ana("search", "paused", "--space", "garden")), /example.com\/paused/);
  let status = ana("status");
  for (let i = 0; i < 40 && status.semantic === "warming"; i++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    status = ana("status");
  }
  assert.equal(status.health, "ok");
  assert.equal(status.semantic, model || embeddingPort ? "ready" : "off");
  assert.deepEqual(status.workersAiSpaces, embeddingPort ? ["garden"] : undefined);
  assert.equal(status.routes[0].id, route.id);
  assert.equal(status.routes[0].pending, 0);
  assert.ok(status.routes[0].lastDeliveryAt);
  assert.doesNotMatch(JSON.stringify(status), /Private aside|planning|hierarchy|sec_/);
  assert.deepEqual(agents[0]("status").routes, []);
  const search = agent => JSON.stringify(agent("search", "from:ben hierarchical", "--space", "garden"));
  const source = agents[0].tool("search", { query: "from:ben hierarchical" }).sources[0];
  const directory = ana("browse");
  assert.equal(directory.person, "ana");
  assert.ok(directory.spaces.includes("garden"));
  assert.deepEqual(Object.keys(directory).sort(), ["person", "spaces"]);
  const ui = ana("browse", "--space", "garden", "--limit", "1");
  assert.deepEqual(ui.browse.members.toSorted(), ["ana", "ben"]);
  assert.equal(ui.sources.length, 1);
  const ids = [ui.sources[0].id];
  let cursor = ui.next;
  while (cursor) {
    const page = ana("browse", "--space", "garden", "--cursor", cursor);
    ids.push(...page.sources.map(row => row.id));
    cursor = page.next;
  }
  assert.ok(ids.includes(source.id));
  assert.equal(new Set(ids).size, ids.length);
  console.log("Built CLI: JSON space list, access and source browsing agree with MCP.");
  assert.equal(source.url, "https://example.com/hierarchy");
  assert.equal(source.project, "Navigation");
  assert.deepEqual(source.exchange.map(m => [m.author, m.submittedBy]), [["ben", "ana"], ["ben", "ana"], ["ana", "ana"]]);
  assert.equal(source.exchange[1].replyTo, source.exchange[0].id);
  const meaning = () => ana("search", "autonomous vehicles", "--space", "garden").sources.some(item => item.id === source.id);
  assert.equal(meaning(), Boolean(model || embeddingPort));
  if (model || embeddingPort) {
    for (const agent of agents) {
      assert.equal(agent.tool("search", { query: "autonomous vehicles" }).sources[0]?.id, source.id);
      assert.ok(agent.tool("get_context", { task: "autonomous vehicles", budget: 1800 }).included.some(item => item.ref === source.id));
    }
    console.log("Built CLI: both agents found self-driving cars by meaning.");
  }
  for (const agent of agents) {
    assert.match(search(agent), /example.com\/hierarchy/);
    const context = JSON.stringify(agent("context", "hierarchical", "--space", "garden"));
    assert.match(context, /Helps with planning/);
    assert.match(context, /Useful for our project/);
    assert.doesNotMatch(context, /Private aside|confidential/);
    const cited = JSON.stringify(agent.tool("get_context", { task: "hierarchical", budget: 1800 }));
    assert.ok(cited.includes(source.id) && cited.includes(source.exchange[1].id));
    assert.doesNotMatch(cited, /Private aside|confidential/);
  }
  // Follow one captured exchange through both people's terminals and their independent MCP logins.
  const team = (action, ...args) => ana("space", action, "garden", ...args);
  const explore = (type, extra = {}) => agents[1].tool("explore", { type, ...extra });
  const question = team("ask", "Which paper covers hierarchical learning?");
  assert.ok(explore("questions").rows.some(r => r.question === question.id && r.ref === source.id));
  ben("space", "answer", "garden", question.id, source.id);
  assert.equal(team("questions").rows.length, 0);
  const note = team("note", source.id, "Compare the two trials", "--private");
  assert.equal(ben("space", "private", "garden", source.id).rows.length, 0);
  assert.doesNotMatch(team("export", "--directory", "Navigation"), /Compare the two trials/);
  team("promote", source.id, note.id);
  const handoff = agents[0].tool("contribute", { item: { type: "handoff", text: "Next step for hierarchical learning is the second trial." } });
  assert.ok(explore("handoffs").rows.some(r => r.ref === handoff.id && r.by === "ana-agent for ana"));
  assert.ok(explore("people", { query: "hierarchical" }).rows.some(r => r.by === "ben" && r.message === source.exchange[0].id));
  assert.ok(explore("recall", { query: "planning" }).rows.some(r => r.message === source.exchange[1].id));
  const decision = ana("space", "decide", "garden", "Use flat planning", "--cite", source.id);
  assert.equal(ana("space", "correct", "garden", decision.entryId, "Use nested planning", "--base", "1", "--cite", source.id).version, 2);
  const changes = team("catchup");
  assert.ok(changes.rows.some(r => r.label === "annotated" && r.ref === source.id));
  assert.equal(team("catchup").rows.length, 0);
  assert.ok(explore("related", { source: source.id }).rows.some(r => r.ref === decision.entryId + "@2"));
  assert.ok(team("freshness").rows.some(r => r.ref === decision.entryId + "@2" && r.label === "superseded"));
  const markdown = team("export", "--directory", "Navigation");
  for (const text of [source.exchange[1].id, "Compare the two trials", "Use nested planning", handoff.id]) assert.ok(markdown.includes(text));
  assert.doesNotMatch(markdown, /Private aside|confidential|Use flat planning/);
  const idea = agents[1].tool("propose", { kind: "lesson", text: "Separate subgoals during evaluation", cites: [{ source: source.id }] });
  assert.equal(idea.status, "proposed");
  assert.ok(ana("search", "subgoals", "--space", "garden").entries.some(entry => entry.id === idea.entryId && entry.inference?.for === "ben"));
  await stop();
  await start();
  if (embeddingPort) assert.ok(meaning());
  for (const agent of agents) {
    const updated = JSON.stringify(agent.tool("get_context", { task: "planning", budget: 1800 }));
    assert.match(updated, /Use nested planning/);
    assert.doesNotMatch(updated, /Use flat planning/);
    const task = agent.tool("get_context", { task: "subgoals", budget: 1800 });
    assert.ok(task.included.some(item => !item.required && item.text.includes("unconfirmed inference by ben-agent for ben")));
    assert.match(search(agent), /example.com\/hierarchy/);
  }
  assert.equal(ana("sync").capture.delivered, 0);
  assert.equal(ben("space", "withdraw", "garden", source.id).status, "withdrawn");
  assert.ok(explore("questions").rows.some(r => r.ref === question.id && r.label === "answer withdrawn"));
  assert.doesNotMatch(team("export"), /Compare the two trials|example.com\/hierarchy|Helps with planning/);
  console.log("Built CLI: catch-up, answers, notes, two-agent handoff, recall, contributors, related decisions, freshness and cited export passed.");
  for (const agent of agents) {
    assert.doesNotMatch(search(agent), /example.com\/hierarchy/);
    assert.doesNotMatch(JSON.stringify(agent.tool("get_context", { task: "hierarchical", budget: 1800 })), /example.com\/hierarchy|Helps with planning/);
    assert.ok(agent.tool("search", { query: "subgoals" }).entries.every(entry => entry.id !== idea.entryId));
  }
  assert.equal(meaning(), false);
  assert.equal(ana("settings", "--context", "off").enabled, false);
  console.log(`Release flow on ${hosted ? "local Worker" : "Node"}: two MCP citations, isolation, correction, restart, sender withdrawal and context opt-out passed. Semantic search ${model || embeddingPort ? "verified" : "off"}.`);
  const thread = ana("space", "route", "create", "garden", "--with", "ben", "--channel", "fieldlog",
    "--account", "ana", "--conversation", "reports", "--handle", "b=ben");
  ben("space", "route", "consent", "garden", thread.id);
  const manual = ["sync", "--route", thread.id];
  assert.equal(ana(...manual, "--schedule", "off").everySeconds, 0);
  assert.throws(() => ben(...manual, "--schedule", "on"));
  const event = JSON.stringify({ v: 1, channel: "fieldlog", account: "ana", conversation: "reports", id: "one",
    sender: { handle: "b" }, at: new Date().toISOString(), links: ["https://example.com/fieldlog"], text: "fieldlog",
    thread: "private-topic", attachments: [{ kind: "image", bytes: 300 }] });
  const unsafe = JSON.stringify({ ...JSON.parse(event), attachments: [{ kind: "image", path: "private-photo" }] });
  assert.throws(() => ana("space", "ingest", "fieldlog", unsafe));
  assert.throws(() => ana("space", "ingest", "messages", event), /reserved/);
  assert.equal(ana("space", "ingest", "fieldlog", event).messages.shared, 1);
  assert.equal(ana("space", "ingest", "fieldlog", event).messages.shared, 0);
  assert.equal(ana("sync").capture.delivered, 0);
  assert.equal(ana(...manual).capture.delivered, 1);
  const timer = ana(...manual, "--schedule", "on", "--every", "30m");
  assert.equal(timer.everySeconds, 1800);
  assert.equal(Date.parse(timer.nextEligibleAt) - Date.parse(timer.lastSuccessAt), 1_800_000);
  const edited = JSON.stringify({ ...JSON.parse(event), text: "grafting", revision: 2 });
  assert.equal(ana("space", "ingest", "fieldlog", edited).messages.shared, 1);
  assert.equal(ana("sync").capture.delivered, 0);
  assert.equal(ana("status").routes.find(r => r.id === thread.id).pending, 1);
  assert.equal(ana(...manual, "--schedule", "on", "--every", "default").everySeconds, null);
  assert.equal(ana("sync").capture.delivered, 1);
  console.log("Built CLI: manual delivery, interval, pending status and return to the default schedule passed.");
  assert.equal(ana("space", "ingest", "fieldlog", event).messages.shared, 0);
  assert.match(JSON.stringify(agents[1].tool("search", { query: "grafting" })), /example.com\/fieldlog/);
  const exchange = agents[1].tool("search", { query: "grafting" }).sources.find(s => s.url === "https://example.com/fieldlog").exchange;
  assert.match(exchange[0].thread, /^e-[0-9a-f]{24}$/);
  assert.equal(exchange[0].revision, 2);
  assert.deepEqual(exchange[0].attachments, [{ kind: "image", bytes: 300 }]);
  assert.doesNotMatch(JSON.stringify(exchange), /private-topic|private-photo/);
  const report = { channel: "fieldlog", words: "Ana recorded the first bloom." };
  const captured = agents[0].tool("capture", report);
  assert.equal(agents[0].tool("capture", report).status, "unchanged");
  const savedReport = ben("space", "sources", "garden").sources.find(s => s.id === captured.source.id);
  assert.deepEqual(savedReport.notes, [{ by: { kind: "agent", name: "ana-agent", for: "ana" }, text: report.words, reportedVia: report.channel }]);
  if (embeddingPort || model) {
    await stop();
    embeddingPort = undefined;
    model = undefined;
    await start();
    assert.equal(ana("status").semantic, "off");
    assert.equal(meaning(), false);
    assert.match(JSON.stringify(agents[1].tool("search", { query: "grafting" })), /example.com\/fieldlog/);
    console.log("Built CLI: disabled semantic search independently and retained keyword retrieval.");
  }
  const removed = JSON.stringify({ ...JSON.parse(event), deleted: true, revision: 3, text: "", links: [], attachments: undefined });
  assert.equal(ana("space", "ingest", "fieldlog", removed).messages.shared, 1);
  assert.equal(ana("sync").capture.delivered, 1);
  assert.equal(ana("space", "ingest", "fieldlog", edited).messages.shared, 0);
  for (const agent of agents) assert.doesNotMatch(JSON.stringify(agent.tool("search", { query: "grafting" })), /example.com\/fieldlog/);
  console.log("Built CLI: thread privacy, attachment metadata, edit and upstream message deletion passed.");
  ana("space", "route", "withdraw", "garden", route.id);
  for (const agent of agents) assert.doesNotMatch(search(agent), /example.com\/hierarchy/);
  console.log("Built CLI: two-person consent, attributed exchange, duplicate sync, two agents and withdrawal passed.");
  if (process.platform === "darwin" || process.platform === "linux") {
    const extension = "a".repeat(32);
    const origin = "chrome-extension://" + extension + "/";
    const { manifest } = ana("space", "browser", extension);
    assert.ok(manifest.startsWith(home + "/"));
    const host = JSON.parse(readFileSync(manifest, "utf8"));
    assert.deepEqual(host.allowed_origins, [origin]);
    assert.ok(!readFileSync(host.path, "utf8").includes(ownerToken));
    const native = request => {
      const body = Buffer.from(JSON.stringify(request));
      const header = Buffer.alloc(4);
      const le = endianness() === "LE";
      if (le) header.writeUInt32LE(body.length);
      else header.writeUInt32BE(body.length);
      const result = execFileSync(host.path, [origin], { env: { HOME: join(home, "ana") },
        input: Buffer.concat([header, body]), timeout: 15000 });
      assert.equal(le ? result.readUInt32LE() : result.readUInt32BE(), result.length - 4);
      return JSON.parse(result.subarray(4).toString());
    };
    const choices = native({ type: "list" });
    assert.equal(choices.person, "ana");
    const garden = choices.destinations.find(d => d.space === "garden");
    assert.deepEqual(garden.readers, ["ana", "ben"]);
    const save = { type: "save", space: "garden", server: choices.server, scope: garden.scope,
      url: "https://example.org/seedbank", title: "Seedbank trials", note: "Dry storage", tags: ["trial"] };
    assert.ok(native({ ...save, server: "https://example.com" }).error);
    assert.ok(native({ ...save, url: "file:///local" }).error);
    assert.equal(native(save).status, "added");
    assert.equal(native(save).status, "unchanged");
    const bookmarks = join(home, "papers.html");
    writeFileSync(bookmarks, '<DL><H3>Papers</H3><DL><A HREF="https://example.org/seedbank#methods">Methods</A></DL></DL>');
    const select = ["space", "import-bookmarks", "garden", bookmarks, "--folder", "Papers", "--folder-tags"];
    const preview = ben(...select);
    assert.equal(preview.links, 1);
    assert.equal(agents[0].tool("search", { query: "saved:ben seedbank" }).sources.length, 0);
    assert.equal(ben(...select, "--apply", preview.preview).noted, 1);
    assert.equal(ben(...select, "--apply", preview.preview).unchanged, 1);
    for (const agent of agents) {
      const { sources } = agent.tool("search", { query: "saved:ben seedbank" });
      assert.equal(sources.length, 1);
      assert.deepEqual(sources[0].saves.map(s => [s.by.id, s.via]), [["ana", "browser"], ["ben", "bookmarks"]]);
      assert.deepEqual(sources[0].tags, ["trial", "papers"]);
      assert.equal(sources[0].notes[0].text, "Dry storage");
      assert.equal(agent.tool("search", { query: "from:ben seedbank" }).sources.length, 0);
    }
    ana("space", "browser", extension, "--remove");
    console.log("Built CLI: browser host, import preview, two save credits and both MCP readers passed.");
  }
  for (const [channel, account, conversation, peer, credential] of [
    ["gmail", "ana@example.com", "abc123", "ben@example.com", "SECONDARY_GMAIL_ACCESS_TOKEN"],
    ["slack", "T1:U1", "D1", "U2", "SECONDARY_SLACK_USER_TOKEN"],
  ]) {
    const mapping = ["--channel", channel, "--account", account, "--conversation", conversation, "--handle", peer + "=ben"];
    const { id } = ana("space", "route", "create", "garden", "--with", "ben", ...mapping);
    const pull = ["space", "route", "pull", "garden", id];
    assert.throws(() => ana(...pull, "--apply"), /active consent/);
    ben("space", "route", "consent", "garden", id);
    assert.equal(ana(...pull).preview, true);
    assert.throws(() => ana(...pull, "--apply"), new RegExp(credential));
    ben("space", "route", "stop", "garden", id);
    assert.throws(() => ana(...pull, "--apply"), /active consent/);
    const wide = ["space", "pull", channel, "--account", account, ...(channel === "slack" ? ["--channel", "C1"] : [])];
    assert.throws(() => ana(...wide, "--private", "garden", "--apply"), /cannot be converted/);
    assert.equal(ana(...wide, "--private", "incoming").preview, true);
    assert.throws(() => ana(...wide, "--private", "incoming", "--apply"), new RegExp(credential));
  }
  console.log("Built CLI: Slack and Gmail consent, preview, missing credentials and shared-space refusal passed.");
  writeChatDb(messages, [{ guid: "group", handles: ["ben", "cy"] }], [
    { ...row, chat: "group", rowid: 7, guid: "one", text: "private words https://example.org/incoming" },
    { ...row, chat: "group", rowid: 8, guid: "two", from: "me", text: "https://example.org/outgoing" },
    { ...row, chat: "group", rowid: 9, guid: "three", reaction: 1, text: "https://example.org/reaction" },
    { ...row, chat: "private", rowid: 10, guid: "four", from: "cy", text: "https://example.org/secondchat" },
  ]);
  const incoming = ["space", "pull", "messages", "--private", "incoming", "--domain", "example.org"];
  assert.equal(ana(...incoming, "--chat", "group").create, true);
  assert.equal(ana(...incoming, "--chat", "group", "--apply").saved, 1);
  assert.equal(ana(...incoming, "--chat", "group", "--apply").processed, 0);
  assert.equal(ana(...incoming, "--all", "--apply").saved, 1);
  await stop();
  await start();
  assert.equal(ana(...incoming, "--all", "--apply").processed, 0);
  const collected = ana("space", "sources", "incoming").sources;
  assert.deepEqual(collected.map(s => s.url).sort(), ["https://example.org/incoming", "https://example.org/secondchat"]);
  assert.doesNotMatch(JSON.stringify(collected), /private words/);
  assert.throws(() => ben("space", "sources", "incoming"));
  assert.throws(() => agents[0]("space", "sources", "incoming"));
  assert.throws(() => setup("token", "ben", "--spaces", "incoming"), /private capture/i);
  const grant = body => fetch(env.SECONDARY_SPACE_URL + "/v1/tokens", {
    method: "POST", headers: { authorization: "Bearer " + ownerToken, "content-type": "application/json" }, body: JSON.stringify(body),
  }).then(response => response.json());
  const general = await grant({ agent: "cy" });
  assert.ok(general.token);
  assert.throws(() => run("ana", general.token, "space", "sources", "incoming"));
  const automatic = await grant({ agent: "cy", spaces: ["garden", "incoming"], excludePrivate: true });
  assert.ok(automatic.token);
  assert.throws(() => run("ana", automatic.token, "space", "sources", "incoming"));
  const scoped = await grant({ agent: "cy", spaces: ["incoming"] });
  assert.ok(scoped.token);
  assert.equal(run("ana", scoped.token, "space", "sources", "incoming").sources.length, 2);
  assert.throws(() => run("ana", scoped.token, ...incoming, "--all", "--apply"), /Only a person/);
  console.log("Built CLI: private Messages capture, restart, replay, isolation and explicit agent access passed.");
} finally {
  try { await stop(); }
  finally { rmSync(home, { recursive: true, force: true }); }
}
