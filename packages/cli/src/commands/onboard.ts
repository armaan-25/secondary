// Onboarding: `serve` runs a space server here and makes the person who ran it its owner, `invite`
// gives the owner a one-time line to send, and `join` trades that line for a person token and agent
// tokens, saved in space.json. Tokens are never printed: each agent is connected with a line that
// reads its token from space.json. Only connect or init with --apply changes agent settings.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { userInfo } from "node:os";
import { resolve } from "node:path";
import type { Command } from "commander";
import { z } from "zod";
import { copyCommand, shellCommand } from "../config";
import { BINDING_FILE } from "../binding";
import { browse } from "../browse";
import { cloudflareDir, deployToCloudflare, findWrangler } from "../cloudflare";
import { HOOK_CLIENTS, type HookClient, hookSetup } from "../hooks";
import { clean, safeLine, wrap } from "../render/cards";
import { paint, type Span, span, widthOf } from "../render/spans";
import { screenStyle, SHARED_COLOR } from "../browse/theme";
import { localTime } from "./routes";
import { adminSecret, DEFAULT_PORT, type Owner, personId, readOwner, saveOwner, serverDataDir, setupOwner, startServer } from "../serve";
import { createInvite, SpaceError, serverBase as base, serverUrl, spaceRequest, type SpaceTarget } from "../space-client";
import { checkSavedServer, CLIENT, readSpaceConfig, savedTarget, writeSpaceConfig } from "../space-config";
import { globalOptions, outputOptions } from "./shared";
import { human, person, run, spaceFor, words } from "./spaces";

const collect = (value: string, all: string[]) => [...all, value];
const DEFAULT_AGENT = "claude-code";
const MAX_AGENTS = 5;


/** The command an agent client runs to reach the space with the token saved for it. */
export function connectLine(agent: string): string {
  const bridge = `${shellCommand()} mcp --remote --agent ${agent}`;
  if (agent === "claude-code") return `claude mcp add secondary -- ${bridge}`;
  if (agent === "codex") return `codex mcp add secondary -- ${bridge}`;
  return bridge;
}

const isHookClient = (agent: string): agent is HookClient => (HOOK_CLIENTS as readonly string[]).includes(agent);

/** What to print for one agent: how to connect it, and the prompt hook where its harness has one. */
function agentSetup(agent: string): { agent: string; connect: string; hook?: string } {
  return { agent, connect: connectLine(agent), ...(isHookClient(agent) ? { hook: hookSetup(agent) } : {}) };
}

function nextSteps(owner: Owner, url: string, where = "It listens on this machine only. Ctrl-C stops it."): string {
  return [
    "",
    `This server is ${url}. Its owner is ${owner.name} (${owner.person}), with the space "${owner.space}".`,
    "Next:",
    `  secondary invite <name> --copy       copy a one-time install and join command for ${owner.space}`,
    `  secondary add <url> "why it matters"  add a source to ${owner.space}`,
    `  ${shellCommand()} connect ${DEFAULT_AGENT}    preview MCP and prompt context for Claude Code`,
    `  MCP only, by hand instead: ${connectLine(DEFAULT_AGENT)}`,
    where,
  ].join("\n");
}

/** A local interactive server lends its terminal to Browse until the viewer closes. */
function serveTerminal(owner: Owner, url: URL, setup: string, stop: () => void, closed: AbortSignal): void {
  const input = process.stdin;
  const style = screenStyle(!process.env.NO_COLOR);
  const say = (line: string) => process.stdout.write(`${line}\n`);
  const width = () => process.stdout.columns || 80;
  const center = (...parts: Span[]) => {
    const indent = Math.max(0, Math.floor((width() - widthOf(parts)) / 2));
    say(" ".repeat(indent) + paint(parts) + (style.base ? "\x1b[0m" : ""));
  };
  const rule = () => center(span("─".repeat(Math.min(52, width() - 1)), style.rule));
  const controls = () => center(span("⏎", style.accent), span(" browse   "), span("?", style.accent), span(" setup   "), span("ctrl-c", style.accent), span(" stop"));
  const guide = () => {
    const tip = (text: string, tone = style.dim) => {
      for (const line of wrap(safeLine(text), Math.max(1, Math.min(80, width() - 2)), Infinity)) center(span(line, tone));
    };
    say("");
    rule();
    tip("Local server  ·  " + base(url), style.bold);
    tip("In Browse, press comma (,) to open Settings.");
    tip("t  Team members     c  Connect an agent     s  Server settings", style.accent);
    say("");
    tip("In a second terminal", style.bold);
    const cli = shellCommand();
    tip(cli + " status", style.accent);
    tip(cli + " connect codex", style.accent);
    tip(cli + " connect claude-code", style.accent);
    tip("Choose one client. Review the changes before adding --apply.");
    say("");
    tip("MCP only  ·  Claude Code", style.bold);
    tip(connectLine(DEFAULT_AGENT), style.accent);
    say("");
    tip("Share " + owner.space, style.bold);
    tip(cli + ' add <url> "why it matters"', style.accent);
    tip(cli + " invite <name> --copy", style.accent);
    tip("Invites work once. Other devices need an HTTPS server.");
    if (setup) tip(setup);
    rule();
    controls();
  };
  const release = () => {
    input.off("data", key);
    input.setRawMode(false);
    input.pause();
  };
  const listen = () => {
    if (closed.aborted) return;
    input.setRawMode(true);
    input.on("data", key);
    input.resume();
  };
  const open = async () => {
    release();
    try {
      const login = await readSpaceConfig(process.env, url);
      checkSavedServer(login, url);
      if (!login.url || !login.token) throw new Error("No saved login for this server. Run secondary join in another terminal.");
      await openBrowser({ url, token: login.token }, closed);
    } catch (error) {
      if (!closed.aborted) say(clean(error instanceof Error ? error.message : String(error)));
    } finally {
      listen();
    }
  };
  function key(data: Buffer) {
    const pressed = data.toString("utf8");
    if (pressed === "\x03") stop();
    else if (pressed === "\r" || pressed === "\n") void open();
    else if (pressed === "?") guide();
  }
  if (closed.aborted) return;
  closed.addEventListener("abort", release, { once: true });
  say("");
  center(span("secondary", style.bold), span("   ● local   ", style.fg(SHARED_COLOR)), span(clean(base(url)), style.accent));
  center(span("◆ ", style.accent), span(clean(owner.space), style.bold), span("   " + clean(owner.person), style.dim));
  rule();
  controls();
  void open();
}

const ServeOptions = z.object({ data: z.string().optional(), port: z.coerce.number().int().min(0).max(65_535).optional(), name: z.string().trim().min(1).max(100).optional(), space: z.string(), cloudflare: z.boolean().default(false),
  semanticSpaces: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}(,[a-z0-9][a-z0-9-]{0,63})*$/, "Use comma-separated space names.").optional(),
});

/** `serve --cloudflare`: deploys the Worker to the person's Cloudflare account and, the first time, makes them its owner. */
async function serveOnCloudflare(flags: z.output<typeof ServeOptions>, say: (line: string) => void): Promise<URL> {
  if (flags.data) throw new SpaceError("--data is for a server on this machine. On Cloudflare the data lives in the Worker's Durable Object.", 0, "invalid");
  const deployed = await deployToCloudflare({ name: flags.name ?? userInfo().username, space: flags.space, agent: DEFAULT_AGENT, semanticSpaces: flags.semanticSpaces, say });
  if (deployed.spaceConfig) {
    const saved = await readSpaceConfig(process.env, deployed.url);
    const path = await writeSpaceConfig({ ...saved, url: deployed.url.href, token: deployed.spaceConfig.token, spaces: [deployed.owner.space], agents: { [DEFAULT_AGENT]: deployed.spaceConfig.agentToken } });
    say(`Set up ${deployed.owner.name} as the owner. Your token and Claude Code's are saved in ${path}; the admin secret is in ${cloudflareDir()}.`);
  }
  say(nextSteps(deployed.owner, base(deployed.url), "It runs on your Cloudflare account. Run this again to deploy a newer version; it keeps the owner and the data."));
  return deployed.url;
}

function registerServe(program: Command): void {
  program
    .command("serve")
    .description("Run a space server on this machine. The first run makes you its owner and saves your token")
    .option("--data <dir>", "where the server keeps its database; otherwise SECONDARY_SERVER_DATA or ~/.local/share/secondary-server")
    .option("--port <n>", `the port on 127.0.0.1 (default: the port from init or ${DEFAULT_PORT})`)
    .option("--name <owner name>", "your name, on the first run; otherwise your user name")
    .option("--space <name>", "the first space, made on the first run", "main")
    .option("--cloudflare", "deploy the server to your Cloudflare account with Wrangler")
    .option("--semantic-spaces <names>", "send text and queries in these comma-separated spaces to Workers AI (Cloudflare only, default off, charges possible)")
    .action(async (options: unknown) => {
      const flags = ServeOptions.parse(options);
      if (flags.cloudflare) {
        await serveOnCloudflare(flags, line => process.stdout.write(line + "\n"));
        return;
      }
      await serveLocal(flags, Boolean(process.stdin.isTTY && human(outputOptions(globalOptions(program))) && !globalOptions(program).quiet));
    });
}

async function serveLocal(flags: z.output<typeof ServeOptions>, interactive: boolean, fromMenu = false) {
  const say = (line: string) => process.stdout.write(`${line}\n`);
  if (flags.semanticSpaces) throw new SpaceError("--semantic-spaces requires --cloudflare.", 0, "invalid");
  const dataDir = flags.data ? resolve(flags.data) : serverDataDir();
  const { secret } = await adminSecret(dataDir);
  const known = await readOwner(dataDir);
  const log = (line: string) => {
    if (!interactive || !line.startsWith("space server listening on ")) say(line);
  };
  const port = flags.port ?? known?.port ?? (fromMenu && !known ? 0 : DEFAULT_PORT);
  const { child, url } = startServer({ dataDir, secret, port, semantic: known?.semantic, say: log });
  const closed = new AbortController();
  child.once("exit", () => closed.abort());
  const exited = new Promise<number>((done) => child.once("exit", (code) => done(code ?? 0)));
  const stop = () => child.kill("SIGTERM");
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  child.once("exit", () => {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  });
  try {
    const listening = serverUrl(await url);
    let owner = known;
    let setup = "";
    if (!owner) {
      const set = await setupOwner({ url: listening, token: secret }, dataDir, { name: flags.name ?? userInfo().username, space: flags.space, agent: DEFAULT_AGENT });
      if (fromMenu) await saveOwner(dataDir, { ...set.owner, port: Number(listening.port) });
      const saved = await readSpaceConfig(process.env, listening);
      const path = await writeSpaceConfig({ ...saved, url: listening.href, token: set.token, spaces: [set.owner.space], agents: { [DEFAULT_AGENT]: set.agentToken } });
      setup = `Set up ${set.owner.name} as the owner. Your token and Claude Code's are saved in ${path}; the admin secret is in ${dataDir}.`;
      owner = set.owner;
    }
    if (interactive) serveTerminal(owner, listening, setup, stop, closed.signal);
    else {
      if (setup) say(setup);
      say(nextSteps(owner, base(listening)));
    }
  } catch (error) {
    stop();
    await exited;
    throw error;
  }
  process.exitCode = await exited;
}

/** Browse gives up raw stdin before Wrangler or an interactive server takes the terminal. */
export async function openBrowser(login: SpaceTarget | null, signal?: AbortSignal, notice?: string): Promise<void> {
  while (!signal?.aborted) {
    const request = await browse(login, signal, notice);
    if (!request || signal?.aborted) return;
    notice = undefined;
    try {
      if (request.type === "loginCloudflare") {
        const { command, args, cwd } = findWrangler();
        const child = spawn(command, [...args, "login"], {
          cwd, stdio: "inherit", env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
        });
        const [code] = await once(child, "exit");
        notice = code === 0 ? "Signed in. Choose Cloudflare to review deployment." : "Cloudflare sign-in did not finish.";
        continue;
      }
      const flags = ServeOptions.parse({ name: request.name, space: request.space, cloudflare: request.host === "cloudflare" });
      if (!flags.cloudflare) {
        if (signal) throw new Error("This window already runs a server.");
        await serveLocal(flags, true, true);
        return;
      }
      const url = await serveOnCloudflare(flags, line => process.stdout.write(line + "\n"));
      login = await savedTarget({ ...process.env, SECONDARY_SPACE_URL: url.href, SECONDARY_SPACE_TOKEN: undefined });
    } catch (error) {
      notice = clean(error instanceof Error ? error.message : String(error));
    }
  }
}

function registerInvite(program: Command): void {
  run(
    program,
    program
      .command("invite")
      .description("Create a private install or join command, valid once for 24 hours (owner)")
      .argument("<name...>", "their name")
      .option("--copy", "copy the install and join command to the clipboard")
      .option("--space <name>", "a space to share; repeat for more. Otherwise the project's .secondary.json, or your only space", collect, []),
    async (output, options, who) => {
      const flags = z.object({ space: z.array(z.string()), copy: z.boolean().optional() }).parse(options);
      const full = words(who);
      const target = await person();
      const spaces = flags.space.length ? [...new Set(flags.space)] : [await spaceFor(undefined, target)];
      const invite = await createInvite(target, { id: personId(full), name: full }, spaces);
      const copied = flags.copy && copyCommand(invite.install);
      if (!human(output)) return { ...invite, spaces, ...(flags.copy ? { copied } : {}) };
      const details = `${clean(full)} · ${spaces.map(clean).join(", ")} · one use until ${localTime(invite.expiresAt)}`;
      const reach = invite.local ? "This computer only. For another device, invite from an HTTPS server." : "Share privately.";
      if (copied) return `Copied install and join command. Requires Git and Node 24 with npm.\n${details}\n${reach}`;
      return [
        ...(flags.copy ? ["Clipboard unavailable. Copy one command below."] : []),
        details, reach, "", "First time · Git and Node 24 with npm", invite.install,
        "", "Already installed", invite.join,
      ].join("\n");
    },
  );
}

const Joined = z.object({
  person: z.object({ id: z.string(), name: z.string() }),
  spaces: z.array(z.string()),
  token: z.string().min(1),
  agents: z.array(z.object({ agent: z.string().regex(CLIENT), id: z.string(), token: z.string().min(1) })),
});

/** `<server>#<code>`, as `invite` prints it, with or without the `secondary join` in front. */
export function parseInvite(raw: string): { url: URL; code: string } {
  const arg = raw.trim().replace(/^secondary\s+join\s+/, "");
  const text = arg.startsWith("'") && arg.endsWith("'") ? arg.slice(1, -1).replaceAll("'\\''", "'") : arg;
  const at = text.lastIndexOf("#");
  const code = at < 0 ? "" : text.slice(at + 1);
  if (at < 0 || !/^inv_[A-Za-z0-9_-]+$/.test(code)) throw new SpaceError("An invite looks like https://server.example#inv_…, as `secondary invite` prints it.", 0, "bad_invite");
  return { url: serverUrl(text.slice(0, at)), code };
}

function registerJoin(program: Command): void {
  run(
    program,
    program
      .command("join")
      .description("Join with an invite: saves the server, your token and your agents' tokens, and prints how to connect each agent")
      .argument("<invite>", "the server#code line from `secondary invite`")
      .option("--agent <name>", `an agent client to give its own token, such as claude-code or codex; repeat for more (${DEFAULT_AGENT} unless named)`, collect, []),
    async (output, options, invite) => {
      const flags = z.object({ agent: z.array(z.string().regex(CLIENT, "An agent name is lowercase letters, digits and dashes.")) }).parse(options);
      const agents = flags.agent.length ? [...new Set(flags.agent)] : [DEFAULT_AGENT];
      if (agents.length > MAX_AGENTS) throw new SpaceError(`At most ${MAX_AGENTS} agents join at once.`, 0, "invalid");
      const { url, code } = parseInvite(z.string().parse(invite));
      /** No Authorization header: the code is the credential, and it works once. */
      const joined = Joined.parse(await spaceRequest({ url, token: "" }, "POST", "v1/join", { code, agents }));
      const saved = await readSpaceConfig(process.env, url);
      const sameServer = saved.url !== undefined && base(serverUrl(saved.url)) === base(url);
      const path = await writeSpaceConfig({
        ...saved,
        url: url.href,
        token: joined.token,
        spaces: joined.spaces,
        agents: { ...(sameServer ? saved.agents : {}), ...Object.fromEntries(joined.agents.map((a) => [a.agent, a.token])) },
      });
      const setups = joined.agents.map((a) => agentSetup(a.agent));
      if (!human(output)) return { person: joined.person, spaces: joined.spaces, server: base(url), path, agents: setups };
      const binding = JSON.stringify({ server: base(url), space: joined.spaces[0] ?? "<space>" });
      return [
        `Joined ${base(url)} as ${joined.person.name} (${joined.person.id}), with access to ${joined.spaces.join(", ") || "no spaces yet"}. Your token and your agents' are saved in ${path}.`,
        `In a project, commit a ${BINDING_FILE} so commands and hooks there use this space: ${binding}`,
        ...setups.flatMap((s) => s.hook
          ? ["", `  ${shellCommand()} connect ${s.agent}    preview MCP and prompt context`, "Or set up by hand", `  ${s.connect}`, s.hook]
          : ["", `${s.agent} MCP command`, `  ${s.connect}`]),
      ].join("\n");
    },
  );
}

export function registerOnboarding(program: Command): void {
  registerServe(program);
  registerInvite(program);
  registerJoin(program);
}
