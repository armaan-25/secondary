import { userInfo } from "node:os";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import type { Command } from "commander";
import { z } from "zod";
import { openCapture } from "../capture/state";
import { initMemory } from "../browse/git";
import { cliArgv, shellWord } from "../config";
import { HOOK_CLIENTS, type HookClient } from "../hooks";
import { detectedAgents, setupAgent } from "../mcp-setup";
import { safeLine } from "../render/cards";
import { adminSecret, createOwner, DEFAULT_PORT, personId, readOwner, saveOwner, serverDataDir, serverEntry, startServer } from "../serve";
import { serverBase, serverUrl, type SpaceTarget } from "../space-client";
import { checkSavedServer, injectionSettings, readSpaceConfig, spaceConfigPath, writeSpaceConfig } from "../space-config";
import { loginJob } from "./login";
import { createRoute, previewRoute } from "./routes";
import { collect, human, run } from "./spaces";
import { schedule } from "./sync";

const command = (args: string[]) => [...cliArgv(), ...args].map(shellWord).join(" ");
type Ask = (question: string) => Promise<string>;

export async function choices(options: Record<string, unknown>, detected: HookClient[], host: string, context: string, ask?: Ask) {
  const answer = async (label: string, fallback: string) => (await ask?.(`${label}  [${fallback}]  `))?.trim() || fallback;
  const hosting = options.host ?? await answer("Server  local or saved", host);
  const selected = Array.isArray(options.agent) && options.agent.length ? options.agent : (await answer(`Connect  ${detected.join(", ") || "no clients found"}`, "none")).split(/[,\s]+/);
  const memory = options.context ?? await answer("Prompt context from memory  on or off", context);
  let { chat, with: other } = options;
  if (!chat && !other && !options.capture) {
    const source = await answer("Messages  collaborator ID and chat ID, or skip", "skip");
    if (source !== "skip") {
      const parts = source.split(/\s+/);
      if (parts.length !== 2) throw new Error("Enter one collaborator ID and one Messages chat ID.");
      [other, chat] = parts;
    }
  }
  const sync = options.sync ?? await answer("Sync  keep, manual or an interval such as 1h", "keep");
  const agents = z.array(z.string()).parse(selected);
  if (agents.includes("none") && agents.length > 1) throw new Error("Choose agents or none.");
  const flags = z.object({
    host: z.enum(["local", "saved"]), service: z.enum(["on", "off"]).optional(),
    semantic: z.enum(["on", "off"]).optional(),
    name: z.string().trim().min(1).max(100).optional(), space: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional(),
    port: z.coerce.number().int().min(0).max(65535).optional(),
    agents: z.array(z.enum(HOOK_CLIENTS)), context: z.enum(["on", "off"]),
    capture: z.enum(["skip", "messages"]), chat: z.string().trim().min(1).optional(), with: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/).optional(),
    mode: z.enum(["links-and-replies", "with-explanations"]).optional(),
    sync: z.string(), apply: z.boolean().default(false),
  }).parse({ ...options, host: hosting, agents: agents.includes("none") ? [] : [...new Set(agents)], context: memory,
    chat, with: other, capture: options.capture ?? (chat || other ? "messages" : "skip"), sync });
  if (flags.host === "saved" && (flags.name || flags.port !== undefined || flags.service || flags.semantic)) throw new Error("--name, --port, --semantic and --service are for a local server.");
  if (flags.capture === "messages") {
    if (!flags.chat || !flags.with) throw new Error("Messages needs both --with <person> and --chat <id>.");
    if (flags.host !== "saved") throw new Error("Use --host saved after both people have joined a space.");
  } else if (flags.chat || flags.with || flags.mode) throw new Error("Choose a Messages chat or skip capture.");
  return flags;
}

type Choices = Awaited<ReturnType<typeof choices>>;

function applyLine(f: Choices) {
  return command(["init", "--host", f.host, ...(f.service ? ["--service", f.service] : []),
    ...(f.semantic ? ["--semantic", f.semantic] : []),
    ...(f.name ? ["--name", f.name] : []), ...(f.space ? ["--space", f.space] : []),
    ...(f.port !== undefined ? ["--port", String(f.port)] : []),
    ...(f.agents.length ? f.agents.flatMap(agent => ["--agent", agent]) : ["--agent", "none"]),
    "--context", f.context, "--capture", f.capture,
    ...(f.chat && f.with ? ["--with", f.with, "--chat", f.chat, "--mode", f.mode ?? "links-and-replies"] : []),
    "--sync", f.sync, "--apply"]);
}

async function hosting(f: Choices) {
  const saved = await readSpaceConfig();
  if (f.host === "saved") {
    if (!saved.url || !saved.token) throw new Error("No saved person login. Join a space or use --host local.");
    const url = serverUrl(process.env.SECONDARY_SPACE_URL ?? saved.url);
    checkSavedServer(saved, url);
    if (f.space && !saved.spaces.includes(f.space)) throw new Error("Choose a space available to your saved login.");
    const space = f.space ?? (saved.spaces.length === 1 ? saved.spaces[0] : undefined);
    if (f.chat && !space) throw new Error("Use --space to choose where the conversation goes.");
    return { kind: "saved" as const, url, space, token: saved.token };
  }
  serverEntry();
  const dataDir = resolve(serverDataDir());
  const owner = await readOwner(dataDir);
  const name = f.name ?? owner?.name ?? userInfo().username;
  const space = f.space ?? owner?.space ?? "main";
  personId(name);
  if (owner && (owner.name !== name || owner.space !== space)) throw new Error("An owner already exists here. Use --host saved to keep this login.");
  const port = f.port ?? owner?.port ?? DEFAULT_PORT;
  if (owner?.port && owner.port !== port) throw new Error("Use the existing local server port " + owner.port + ".");
  const url = serverUrl(`http://127.0.0.1:${port}`);
  if (process.env.SECONDARY_SPACE_URL && serverBase(serverUrl(process.env.SECONDARY_SPACE_URL)) !== serverBase(url)) {
    throw new Error("SECONDARY_SPACE_URL selects another server. Use --host saved or unset it for local setup.");
  }
  const profile = await readSpaceConfig(process.env, url);
  if (owner && (!profile.token || profile.url !== saved.url)) throw new Error("Select the existing local login and its port before running setup again.");
  if (!owner && profile.url) throw new Error("A login already exists at this address. Use --host saved or a different port.");
  if (f.service === "on" && !port) throw new Error("Use a fixed --port for a login service.");
  return { kind: "local" as const, url, space, port, name, dataDir, owner, fresh: !owner, semantic: f.semantic ?? owner?.semantic };
}

type Host = Awaited<ReturnType<typeof hosting>>;

/** The server owns every database write, including the first one. Keep it up through agent setup. */
async function bootstrap(host: Extract<Host, { kind: "local" }>, connect: () => Promise<void>) {
  const { secret } = await adminSecret(host.dataDir);
  const { child, url } = startServer({ dataDir: host.dataDir, port: host.port, secret, semantic: "off", say: () => {} });
  const closed = new Promise<void>(done => child.once("close", () => done()));
  try {
    host.url = serverUrl(await url);
    if ((await readSpaceConfig(process.env, host.url)).url) throw new Error("A login already uses this address. Choose another port.");
    const { owner, token } = await createOwner({ url: host.url, token: secret }, host);
    await writeSpaceConfig({ url: host.url.href, spaces: [host.space], token });
    await saveOwner(host.dataDir, { ...owner, port: Number(host.url.port || 80), semantic: host.semantic });
    await connect();
  } finally {
    child.kill("SIGTERM");
    await closed;
  }
}

async function capturePlan(host: Host, f: Choices) {
  if (host.kind !== "saved" || !host.space || !f.chat) return null;
  const target: SpaceTarget = { url: host.url, token: host.token };
  const space = host.space;
  const preview = await previewRoute(target, space, f);
  const { server, here } = preview;
  if (!("account" in here)) throw new Error("Select a Messages conversation.");
  const info = { chat: f.chat, space, with: f.with, mode: preview.mode.mode, startsAfter: here.startsAfter,
    handles: here.handles, audience: server.audience, fields: server.fields, warnings: server.warnings };
  if (f.apply) {
    const store = openCapture(target.url);
    try {
      const existing = store?.forConversation("messages", here.account, f.chat!).find(r => r.space === space && r.self === server.publisher);
      if (existing) throw new Error(`This conversation already has route ${existing.id}. Check space route status.`);
    } finally {
      store?.close();
    }
  }
  return { info, apply: () => createRoute(target, space, f, preview) };
}

async function init(f: Choices, detected: HookClient[], isHuman: boolean) {
  const host = await hosting(f);
  const local = host.kind === "local" ? host : undefined;
  const start = () => local ? ["serve", "--data", local.dataDir, "--port", local.url.port || "80"] : [];
  const service = (apply: boolean) => f.service ? loginJob("so.secondary.local", f.service === "on" ? start() : null, apply) : null;
  const timer = (apply: boolean) => f.sync === "keep" ? null : schedule(f.sync === "manual" ? "off" : "on", f.sync, apply);
  const sync = timer(false);
  if (sync?.schedule && process.env.SECONDARY_SPACE_URL && !local?.fresh) {
    const active = await readSpaceConfig({ ...process.env, SECONDARY_SPACE_URL: undefined });
    if (!active.url || serverBase(serverUrl(active.url)) !== serverBase(host.url)) throw new Error("Scheduled sync uses the active saved server. Select this login before scheduling.");
  }
  const jobs = [service(false), sync].filter(job => job !== null);
  const agents: Awaited<ReturnType<typeof setupAgent>>["info"][] = [];
  for (const agent of f.agents) {
    const fresh = local?.fresh ? { server: local.url, space: local.space } : undefined;
    agents.push((await setupAgent("connect", agent, false, fresh)).info);
  }
  const capture = await capturePlan(host, f);
  const summary = [
    `Server   ${serverBase(host.url)}${local ? `  ${local.fresh ? "create" : "keep"} ${local.space} for ${local.name} in ${local.dataDir}` : "  saved login"}`,
    `Config   ${spaceConfigPath()}`,
    `Agents   ${f.agents.join(", ") || "no new connections"}`,
    `Context  ${f.context} in bound projects, keeping individual opt-outs`,
    ...(local?.semantic ? [local.semantic === "on" ? "Search   local model on next start (downloads 31 MB from Hugging Face if needed)" : "Search   keywords only on next start"] : []),
    ...(capture ? [`Capture  ${capture.info.mode} with ${f.with} in ${f.chat} (${capture.info.handles.join(", ")}) after ${capture.info.startsAfter}`,
      `         ${capture.info.space} visible to ${capture.info.audience.join(", ")}. Wait for both people to consent.`,
      ...[...capture.info.fields, ...capture.info.warnings].map(line => "         " + line)] : ["Capture  no new conversation"]),
    `Sync     ${sync?.schedule ? "every " + sync.everySeconds / 60 + " minutes" : sync ? "manual" : "keep current schedule"}`,
    ...jobs.map(job => `${job.command ? job.command.map(shellWord).join(" ") : "Remove"}  ${job.file}  (next login)`),
    ...agents.flatMap(a => [a.command!, `${a.path}  UserPromptSubmit  ${JSON.stringify(a.hook)}`, a.token, `Backup  ${a.backup}`]),
  ].map(safeLine).join("\n");
  const info = () => ({ applied: f.apply, host: host.kind, server: serverBase(host.url), space: host.space ?? null,
    config: spaceConfigPath(), detected, agents, context: f.context, semantic: local?.semantic ?? null, capture: capture?.info ?? null, sync: f.sync, jobs });
  if (!f.apply) return isHuman ? `${summary}\n\n${applyLine(f)}` : { ...info(), apply: applyLine(f) };
  process.stderr.write(summary + "\n");
  const connect = async () => {
    const before = (await injectionSettings()).enabled;
    const change = before !== (f.context === "on");
    const connected: HookClient[] = [];
    if (change) await injectionSettings({ enabled: !before });
    try {
      for (const [i, agent] of f.agents.entries()) {
        agents[i] = (await setupAgent("connect", agent, true)).info;
        connected.push(agent);
      }
    } catch (error) {
      const retry: string[] = [];
      for (const agent of connected.reverse()) {
        try { await setupAgent("disconnect", agent, true); }
        catch { retry.push("secondary disconnect " + agent + " --apply"); }
      }
      if (change) {
        try { await injectionSettings({ enabled: before }); }
        catch { retry.push("secondary settings --context " + (before ? "on" : "off")); }
      }
      if (retry.length) throw new Error(`${String(error)} Cleanup incomplete. Retry ${retry.join(" and ")}.`);
      throw error;
    }
  };
  if (local?.fresh) await bootstrap(local, connect);
  else await connect();
  if (local?.owner && f.semantic && f.semantic !== local.owner.semantic) {
    await saveOwner(local.dataDir, { ...local.owner, semantic: f.semantic });
  }
  const route = await capture?.apply();
  service(true);
  timer(true);
  const next = [
    ...(local ? [`${local.owner && f.semantic ? "Restart" : "Start"} the local server with ${command(start())}`] : []),
    ...(route ? [`Waiting for ${f.with} to run secondary space route consent ${host.space} ${route.id}`] : []),
    ...(f.agents.includes("codex") ? ["Review and trust the new hook in Codex with /hooks."] : []),
    ...(jobs.length ? ["Login job changes take effect at your next login."] : []),
  ];
  return isHuman ? [`Configured ${serverBase(host.url)}`, ...next].join("\n") : { ...info(), route: route ?? null, next };
}

export function registerInit(program: Command) {
  run(program, program.command("init").description("Set up a server, agents, prompt context, capture and sync")
    .option("--git", "preview project memory files in this repository, or create missing ones with --apply")
    .option("--host <host>", "local or saved")
    .option("--name <owner>", "local owner name")
    .option("--space <space>", "first local space or capture destination")
    .option("--port <port>", "local loopback port")
    .option("--service <on-or-off>", "start the local server at macOS login")
    .option("--semantic <on-or-off>", "local meaning search on next start (31 MB model download)")
    .option("--agent <name>", "claude-code, codex or none (repeat for both)", collect, [])
    .option("--context <on-or-off>", "automatic prompt context from memory")
    .option("--capture <source>", "skip or messages")
    .option("--with <person>", "collaborator ID in the space")
    .option("--chat <id>", "Messages chat ID from space route chats")
    .option("--mode <mode>", "links-and-replies or with-explanations")
    .option("--sync <choice>", "keep, manual or an interval such as 1h on macOS")
    .option("--apply", "apply the previewed choices without prompting"), async (output, flags) => {
    if (flags.git) {
      z.object({ git: z.literal(true), apply: z.boolean().optional(), agent: z.array(z.string()).max(0) }).strict().parse(flags);
      return initMemory(process.cwd(), Boolean(flags.apply));
    }
    const saved = await readSpaceConfig();
    const detected = detectedAgents();
    const prompt = human(output) && process.stdin.isTTY && !flags.apply ? createInterface({ input: process.stdin, output: process.stderr }) : undefined;
    try {
      const selected = await choices(flags, detected, saved.url && saved.token ? "saved" : "local",
        (await injectionSettings()).enabled ? "on" : "off", prompt?.question.bind(prompt));
      return init(selected, detected, human(output));
    } finally {
      prompt?.close();
    }
  });
}
