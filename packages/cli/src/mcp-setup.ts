import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, chmodSync, constants, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { captureToolResult, toolRule, ToolOptions, ToolRule } from "./capture/tool";
import { cliArgv, configPath, shellWord } from "./config";
import { HOOK_CLIENTS, type HookClient, promptHook } from "./hooks";
import { serverBase, serverUrl, spaceRequest } from "./space-client";
import { changeAgentToken, checkSavedServer, readSpaceConfig, spaceConfigPath } from "./space-config";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const Snapshot = z.object({ text: z.string().nullable(), mode: z.number().int().min(0).max(0o777) });
const Backup = z.object({
  path: z.string(), before: Snapshot, cli: z.array(z.string()).min(1),
  registration: z.string().optional(),
  issued: z.object({ server: z.string(), id: z.string(), hash: z.string() }).optional(),
  rules: z.array(ToolRule).optional(),
});
type Backup = z.infer<typeof Backup>;
type Snapshot = z.infer<typeof Snapshot>;

function read(path: string): Snapshot {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return { text: null, mode: 0o600 };
  if (!stat.isFile()) throw new Error(`Expected a regular file at ${path}.`);
  return { text: readFileSync(path, "utf8"), mode: stat.mode & 0o777 };
}

function replace(path: string, before: Snapshot, text: string | null) {
  if (!isDeepStrictEqual(read(path), before)) throw new Error(`Settings changed during setup at ${path}.`);
  if (text === before.text) return;
  if (text === null) return rmSync(path);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
    chmodSync(tmp, before.mode);
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

const Settings = z.looseObject({ hooks: z.looseObject({
  UserPromptSubmit: z.array(z.unknown()).optional(), PostToolUse: z.array(z.unknown()).optional(),
}).optional() });
function settings(text: string | null) {
  try {
    return Settings.parse(JSON.parse(text ?? "{}"));
  } catch {
    throw new Error("Invalid agent settings. Expected JSON with an optional hooks.UserPromptSubmit array.");
  }
}

const encode = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
const connection = (agent: HookClient) => join(dirname(spaceConfigPath()), "connections", agent + ".json");

function toolHook(backup: Backup, agent: HookClient, rules: ToolRule[]) {
  const tools = [...new Set(rules.map(rule => rule.tool))].sort();
  return {
    matcher: "^(" + tools.join("|") + ")$",
    hooks: [{ type: "command", command: [...backup.cli, "capture-tool", agent].map(shellWord).join(" "), timeout: 10 }],
  };
}

function editToolHook(backup: Backup, agent: HookClient, current: Snapshot, rules: ToolRule[], disconnect = false) {
  const data = settings(current.text);
  const hooks = data.hooks ??= {};
  const groups = hooks.PostToolUse ??= [];
  if (backup.rules?.length) {
    const old = toolHook(backup, agent, backup.rules);
    const matches = groups.filter(group => isDeepStrictEqual(group, old));
    if (!matches.length && disconnect && !JSON.stringify(groups).includes("capture-tool")) return current.text;
    if (matches.length !== 1) throw new Error("The autosave hook changed. Check the agent settings.");
    groups.splice(groups.indexOf(matches[0]), 1);
  }
  if (JSON.stringify(groups).includes("capture-tool")) throw new Error("An autosave hook already exists. Check the agent settings.");
  if (rules.length) groups.push(toolHook(backup, agent, rules));
  else if (!groups.length && !settings(backup.before.text).hooks?.PostToolUse) delete hooks.PostToolUse;
  return encode(data);
}

export function toolRules(agent: HookClient) {
  const snapshot = read(connection(agent));
  return snapshot.text ? Backup.parse(JSON.parse(snapshot.text)).rules ?? [] : [];
}

export async function configureTool(agent: HookClient, raw: unknown) {
  const options = ToolOptions.parse(raw);
  const file = connection(agent);
  const previous = read(file);
  if (!previous.text) throw new Error(`Connect ${agent} first with secondary connect ${agent} --apply.`);
  const backup = Backup.parse(JSON.parse(previous.text));
  if (client(agent).path !== backup.path) throw new Error("Use the agent settings directory where you connected.");
  const current = read(backup.path);
  const server = serverBase(serverUrl(process.env.SECONDARY_SPACE_URL ?? (await readSpaceConfig()).url));
  const old = (backup.rules ?? []).find(r => r.server === server && r.from === options.from);
  const rule = await toolRule(agent, options, old);
  if (rule && rule.server !== server) throw new Error("The selected server changed. Try again.");
  if (!rule && !old) throw new Error("No autosave rule for that source on this server.");
  const rules = (backup.rules ?? []).filter(r => r !== old);
  if (rule) {
    if (rules.some(r => r.server === server && r.tool === rule.tool && r.from.split(":")[1] === rule.from.split(":")[1]))
      throw new Error("This tool and source already have a destination.");
    rules.push(rule);
  }
  const next = editToolHook(backup, agent, current, rules);
  const hook = rules.length ? toolHook(backup, agent, rules) : null;
  const info = { agent, server, previous: old ?? null, rule, path: backup.path, hook, applied: options.apply };
  if (options.apply) {
    const updated = encode({ ...backup, rules });
    replace(file, previous, updated);
    try { replace(backup.path, current, next); }
    catch (error) { replace(file, { ...previous, text: updated }, previous.text); throw error; }
  }
  return info;
}

export async function postTool(agent: HookClient) {
  try {
    const rules = toolRules(agent);
    if (!rules.length) return;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) throw new Error("Oversized tool result.");
      chunks.push(chunk);
    }
    await captureToolResult(agent, rules, JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch {
    process.stderr.write(`Secondary could not autosave every link. Check secondary settings --agent ${agent} and the server connection.\n`);
  }
}

function editHook(backup: Backup, hook: ReturnType<typeof promptHook>, current: Snapshot, remove: boolean) {
  const original = settings(backup.before.text);
  const data = settings(current.text);
  const groups = (data.hooks ??= {}).UserPromptSubmit ??= [];
  const hasHook = /context\s+--hook\b/.test(JSON.stringify(groups));
  if (!remove) {
    if (hasHook) throw new Error("A prompt context hook already exists. Check the agent settings.");
    groups.push(hook);
  } else {
    // Local removal may have succeeded before an offline token revocation.
    if (!hasHook) return current.text;
    const matches = groups.filter(group => isDeepStrictEqual(group, hook));
    if (matches.length !== 1) throw new Error("The Secondary hook changed. Check the agent settings before disconnecting.");
    groups.splice(groups.indexOf(matches[0]), 1);
    if (!groups.length && !original.hooks?.UserPromptSubmit) delete data.hooks.UserPromptSubmit;
    if (!Object.keys(data.hooks).length && !original.hooks) delete data.hooks;
    if (isDeepStrictEqual(data, original)) return backup.before.text;
  }
  return encode(data);
}

function executable(agent: HookClient) {
  const name = agent === "codex" ? "codex" : "claude";
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const path = join(dir, name);
    try {
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return path;
    } catch { /* keep looking */ }
  }
  return undefined;
}

export const detectedAgents = () => HOOK_CLIENTS.filter(agent => executable(agent));

function client(agent: HookClient) {
  const codex = agent === "codex";
  const binary = executable(agent);
  if (!binary) throw new Error(`Couldn't find ${codex ? "codex" : "claude"} on PATH.`);
  const { PATH, CODEX_HOME, CLAUDE_CONFIG_DIR, TMPDIR, XDG_CONFIG_HOME } = process.env;
  const home = homedir();
  const dir = resolve(codex ? CODEX_HOME || join(home, ".codex") : CLAUDE_CONFIG_DIR || join(home, ".claude"));
  const path = join(dir, codex ? "hooks.json" : "settings.json");
  const invoke = (args: string[]) => {
    const result = spawnSync(binary, args, {
      encoding: "utf8", cwd: home, timeout: 15_000, stdio: ["ignore", "pipe", "pipe"],
      env: { HOME: home, PATH, TMPDIR, XDG_CONFIG_HOME, NO_COLOR: "1", ...(codex ? { CODEX_HOME: dir } : { CLAUDE_CONFIG_DIR }) },
    });
    if (result.status === 0) return result.stdout;
    if (args[1] === "get" && result.status === 1 && /No MCP server named 'secondary' found\./.test(result.stderr)) return null;
    throw new Error(`${agent} mcp ${args[1]} failed. Check the agent configuration.`);
  };
  function registration(): unknown {
    try {
      if (codex) {
        const output = invoke(["mcp", "get", "secondary", "--json"]);
        if (output === null) return null;
        return z.object({ transport: z.object({}).passthrough() }).passthrough().parse(JSON.parse(output));
      }
      // Claude's mcp get can contact or start the configured server, including one we don't own.
      const file = read(join(CLAUDE_CONFIG_DIR ? dir : home, ".claude.json"));
      const state = z.object({ mcpServers: z.record(z.string(), z.unknown()).optional() }).parse(JSON.parse(file.text ?? "{}"));
      return state.mcpServers?.secondary ?? null;
    } catch {
      throw new Error(`Couldn't verify ${agent}'s MCP settings. Check its configuration.`);
    }
  }
  const args = (op: "add" | "remove", bridge: string[]) =>
    ["mcp", op, ...(codex ? [] : ["--scope", "user"]), "secondary", ...(op === "add" ? ["--", ...bridge] : [])];
  return { binary, path, invoke, registration, args };
}

function verifyRegistration(agent: HookClient, value: unknown, bridge: string[], hash?: string) {
  const transport = agent === "codex" ? z.object({ transport: z.unknown() }).parse(value).transport : value;
  const parsed = z.object({ command: z.string(), args: z.array(z.string()) }).safeParse(transport);
  const fingerprint = digest(JSON.stringify(value));
  if (!parsed.success || !isDeepStrictEqual([parsed.data.command, ...parsed.data.args], bridge) || (hash && hash !== fingerprint)) {
    throw new Error("The secondary MCP registration changed. Check the agent settings before disconnecting.");
  }
  return fingerprint;
}

async function revoke(agent: HookClient, issued: NonNullable<Backup["issued"]>) {
  const url = serverUrl(issued.server);
  const saved = await readSpaceConfig(process.env, url);
  if (!saved.token) throw new Error(`Sign in to ${issued.server} to revoke the agent token, then retry disconnect.`);
  await spaceRequest({ url, token: saved.token }, "DELETE", `v1/tokens/${encodeURIComponent(issued.id)}`);
  const current = saved.agents[agent];
  if (current && digest(current) === issued.hash) await changeAgentToken(url, agent, current, undefined);
}

function agentCommand(): string[] {
  const cli = cliArgv();
  if (!process.env.SECONDARY_CONFIG && !process.env.XDG_CONFIG_HOME) return cli;
  return ["/usr/bin/env", `SECONDARY_CONFIG=${resolve(configPath())}`, ...cli];
}

export async function setupAgent(action: "connect" | "disconnect", agent: HookClient, apply: boolean, newSpace?: { server: URL; space: string }, spaces?: string[]) {
  const remove = action === "disconnect";
  const file = connection(agent);
  const previous = read(file);
  if (remove && !previous.text) throw new Error(`No Secondary connection recorded for ${agent}.`);
  if (!remove && previous.text !== null) throw new Error(`Setup already recorded for ${agent}. Run secondary disconnect ${agent} to undo it.`);
  const host = client(agent);
  const path = host.path;
  const current = read(path);
  const backup: Backup = previous.text ? Backup.parse(JSON.parse(previous.text)) : {
    path, before: current,
    cli: agentCommand(),
  };
  if (backup.path !== path) throw new Error("The agent settings directory changed. Use the original directory to disconnect.");
  const hook = promptHook(agent, backup.cli.map(shellWord).join(" "));
  const text = remove && backup.rules?.length ? editToolHook(backup, agent, current, [], true) : current.text;
  const next = editHook(backup, hook, { ...current, text }, remove);
  const bridge = [...backup.cli, "mcp", "--remote", "--agent", agent];
  const registered = host.registration();
  if (registered !== null) {
    if (!remove) throw new Error(`${agent} already has an MCP server named secondary.`);
    verifyRegistration(agent, registered, bridge, backup.registration);
  }
  const preview = !apply && !remove ? newSpace : undefined;
  const saved = remove || preview ? undefined : await readSpaceConfig();
  const url = saved && serverUrl(process.env.SECONDARY_SPACE_URL ?? saved.url);
  if (saved && url) checkSavedServer(saved, url);
  const issue = saved && !saved.agents[agent];
  if (spaces && !issue) throw new Error("--spaces is for a new agent token. This client already has a saved token.");
  if (issue && (!saved.token || !(spaces ?? saved.spaces).length)) throw new Error("A saved person login with access to a space is required. Run secondary serve or join first.");
  const token = preview ? `Create a token on ${serverBase(preview.server)} for ${preview.space}`
    : issue ? `Create a token on ${serverBase(url!)} for ${(spaces ?? saved.spaces).join(", ")}${spaces ? "" : " excluding private capture spaces"}`
    : backup.issued ? `Revoke the token created on ${backup.issued.server}` : "Keep saved tokens";
  const args = host.args(remove ? "remove" : "add", bridge);
  const command = remove && registered === null ? null : [host.binary, ...args].map(shellWord).join(" ");
  const info = { action, agent, applied: apply, command, path, hook, token, backup: file };
  const change = next !== current.text ? `${remove ? "Remove from" : "Add to"} ${path}  hooks.UserPromptSubmit\n${encode(hook).trim()}` : null;
  const summary = [command, change, remove && backup.rules?.length ? "Remove the Secondary PostToolUse hook and autosave rules" : null,
    token, `Backup  ${file}`].filter(Boolean).join("\n");
  if (!apply) return { info, message: `${summary}\nRun secondary ${action} ${agent} --apply to make these changes.` };
  process.stderr.write(summary + "\n");

  function removeServer() {
    host.invoke(host.args("remove", bridge));
    if (host.registration() !== null) throw new Error("The MCP registration wasn't removed. Retry disconnect.");
  }
  if (remove) {
    if (registered !== null) removeServer();
    replace(path, current, next);
    if (backup.issued) await revoke(agent, backup.issued);
    rmSync(file);
    return { info, message: `Disconnected ${agent}.` };
  }

  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, encode(backup), { flag: "wx", mode: 0o600 });
  try {
    host.invoke(args);
    backup.registration = verifyRegistration(agent, host.registration(), bridge);
    replace(file, read(file), encode(backup));
    if (issue && url && saved.token) {
      const issued = z.object({ id: z.string(), token: z.string() }).parse(await spaceRequest(
        { url, token: saved.token }, "POST", "v1/tokens", { agent, spaces: spaces ?? saved.spaces, excludePrivate: !spaces },
      ));
      backup.issued = { server: serverBase(url), id: issued.id, hash: digest(issued.token) };
      replace(file, read(file), encode(backup));
      await changeAgentToken(url, agent, undefined, issued.token);
    }
    replace(path, current, next);
  } catch (error) {
    try {
      const actual = host.registration();
      if (actual !== null) {
        verifyRegistration(agent, actual, bridge, backup.registration);
        removeServer();
      }
      if (backup.issued) await revoke(agent, backup.issued);
      rmSync(file);
    } catch {
      throw new Error(`Setup incomplete. Kept the backup at ${file}. Retry secondary disconnect ${agent} --apply.`);
    }
    throw error;
  }
  const trust = agent === "codex" ? " Open /hooks in Codex to review and trust the new hook." : "";
  return { info, message: `Connected ${agent}.${trust}` };
}
