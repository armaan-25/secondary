import { realpath, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { MemoryModeSchema } from "@secondary/knowledge";
import type { Command } from "commander";
import { z } from "zod";
import { findBinding } from "../binding";
import { openCapture } from "../capture/state";
import { checkRules, type ToolRule } from "../capture/tool";
import { HOOK_CLIENTS } from "../hooks";
import { configureTool, postTool, toolRules } from "../mcp-setup";
import { clean } from "../render/cards";
import { serverBase, SpaceError, spaceRequest } from "../space-client";
import { CLIENT, injectionSettings, readSpaceConfig, savedServers, savedTarget, spaceConfigPath } from "../space-config";
import { localTime } from "./routes";
import { action } from "./shared";
import { human, run, spaceFor } from "./spaces";

const topLevelCommands = "init connect disconnect status settings serve invite join add search context log sync browse mcp trace";

function describeRule(rule: ToolRule) {
  return `${rule.from}  →  ${rule.space}  ·  ${rule.save}  ·  ${rule.domain ?? "all public domains"}  ·  ${rule.readers} reader${rule.readers === 1 ? "" : "s"}\n  ${rule.tool}  ·  ${clean(rule.server)}`;
}

function captureStatus(url: URL, login?: { person: string; spaces: string[] }) {
  const store = openCapture(url);
  try {
    return (store?.status() ?? []).filter(route => !login || (login.person === route.self && login.spaces.includes(route.space)))
      .map(({ id, channel, space, state, pending, failed, lastScanAt, lastDeliveryAt, lastScanError, lastDeliveryError, everySeconds, lastSyncAt, lastSuccessAt, nextEligibleAt }) =>
      ({ id, channel, space, state, pending, failed, lastScanAt, lastDeliveryAt, lastScanError, lastDeliveryError, everySeconds, lastSyncAt, lastSuccessAt, nextEligibleAt }));
  } finally {
    store?.close();
  }
}

export function registerSetupCommands(program: Command): void {
  program.command("capture-tool <agent>", { hidden: true }).action(async (agent: string) => postTool(z.enum(HOOK_CLIENTS).parse(agent)));
  run(program, program.command("status").description("Show the current login, saved agents and local capture queue"), async output => {
    const own = !process.env.SECONDARY_SPACE_TOKEN?.trim();
    const servers = own ? await savedServers() : [];
    const target = await savedTarget(process.env).catch((error: unknown) => {
      if (error instanceof SpaceError && ["no_server", "no_token"].includes(error.code)) return null;
      throw error;
    });
    if (!target) return human(output) ? "No login. Run secondary serve or secondary join." : { servers, health: "no_login" };
    const server = serverBase(target.url);
    const saved = own ? await readSpaceConfig() : undefined;
    const agents = Object.keys(saved?.agents ?? {});
    const me = await spaceRequest({ ...target, timeoutMs: 5_000 }, "GET", "v1/me?index=1").then(answer =>
      z.object({ kind: z.enum(["person", "agent"]), person: z.string(), spaces: z.array(z.string()),
        workersAiSpaces: z.array(z.string()).optional(), semantic: z.enum(["off", "warming", "ready", "failed"]).optional() }).parse(answer),
    ).catch((error: unknown) => {
      if (error instanceof SpaceError) return error;
      throw error;
    });
    const health = me instanceof SpaceError ? me.code : "ok";
    const person = me instanceof SpaceError ? null : me.person;
    const spaces = me instanceof SpaceError ? saved?.spaces ?? [] : me.spaces;
    const routes = me instanceof SpaceError ? (own ? captureStatus(target.url) : []) : (me.kind === "person" ? captureStatus(target.url, me) : []);
    const semantic = me instanceof SpaceError ? null : me.semantic ?? null;
    const workersAiSpaces = me instanceof SpaceError ? undefined : me.workersAiSpaces;
    if (!human(output)) return { server, servers, health, person, spaces, agents, routes, semantic, ...(workersAiSpaces ? { workersAiSpaces } : {}) };
    return [
      `${server}  ${clean(health)}${person ? "  " + clean(person) : ""}`,
      ...servers.filter(other => other !== server).map(other => `${other}  saved`),
      `${health === "ok" ? "Spaces" : "Saved spaces"}  ${spaces.map(clean).join(", ") || "none"}`,
      `Saved agents  ${agents.join(", ") || "none"}`,
      ...(semantic ? [`Semantic index  ${semantic}${semantic === "failed" ? " (using keyword search)" : ""}`] : []),
      ...(workersAiSpaces?.length ? [`Workers AI processes text and queries  ${workersAiSpaces.map(clean).join(", ")}`] : []),
      ...routes.map(route => [
        `${clean(route.channel)}  ${clean(route.space)}  ${clean(route.id)}  ${route.state}  ${route.pending} pending  ${route.failed} failed`,
        `read ${clean(localTime(route.lastScanAt))}  delivered ${clean(localTime(route.lastDeliveryAt))}`,
        route.everySeconds === 0 ? "manual" : route.everySeconds ? `every ${route.everySeconds / 60}m` : "",
        route.lastSuccessAt ? "synced " + clean(localTime(route.lastSuccessAt)) : "",
        route.nextEligibleAt ? "eligible " + clean(localTime(route.nextEligibleAt)) : "",
        clean(route.lastScanError ?? ""), clean(route.lastDeliveryError ?? ""),
      ].filter(Boolean).join("  ")),
    ].join("\n");
  });

  run(program, program.command("settings")
    .description("Manage agent autosave, prompt context and space memory")
    .option("--space <name>", "autosave destination or space for memory settings")
    .option("--from <kind:id>", "autosave when the agent reads this source, e.g. slack:C123")
    .option("--tool <name>", "exact MCP reader name, e.g. mcp__slack__slack_read_channel")
    .option("--save <mode>", "links (default), with-notes (nearby words on the same line), or off")
    .option("--domain <host>", "limit links to a domain and its subdomains, or any")
    .option("--apply", "apply the autosave change after previewing it")
    .option("--memory <mode>", "manual, balanced or automatic for future proposals (owner)")
    .option("--context <on-or-off>", "enable or disable prompt context")
    .option("--agent <name>", "only for this agent")
    .option("--project", "only in the current bound project"), async (output, options) => {
    if (["from", "tool", "save", "domain", "apply"].some(key => options[key] !== undefined)) {
      if (!options.agent || !options.from || options.memory || options.context || options.project)
        throw new Error("Use settings --agent claude-code --from slack:C123 --space <name> separately from prompt and memory settings.");
      const agent = z.enum(HOOK_CLIENTS).parse(options.agent);
      const info = await configureTool(agent, options);
      if (!human(output)) return info;
      return [
        `${info.applied ? "Applied" : "Preview"}  ·  ${agent} autosave`,
        ...(info.previous ? ["Previous  " + describeRule(info.previous)] : []),
        info.rule ? describeRule(info.rule) : `${info.previous!.from}  →  off`,
        info.applied ? "Reload the agent to pick up hook changes." : "Repeat with --apply to confirm.",
      ].join("\n");
    }
    const flags = z.object({ context: z.enum(["on", "off"]).optional(), agent: z.string().regex(CLIENT).optional(), project: z.boolean().optional(),
      space: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional(), memory: MemoryModeSchema.optional() }).parse(options);
    if (flags.memory || flags.space) {
      if (flags.agent || flags.project || flags.context) throw new SpaceError("Change space memory and local prompt context separately.", 0, "invalid");
      const target = await savedTarget(process.env);
      const space = await spaceFor(flags.space, target);
      const path = `v1/spaces/${encodeURIComponent(space)}/memory`;
      const answer = flags.memory ? await spaceRequest(target, "POST", path, { memory: flags.memory }) : await spaceRequest(target, "GET", path);
      const { memory } = z.object({ memory: MemoryModeSchema }).parse(answer);
      return human(output) ? `${clean(space)}  memory ${memory}` : { space, memory };
    }
    if (flags.agent && flags.project) throw new SpaceError("Choose --agent or --project.", 0, "invalid");
    const binding = flags.project && await findBinding(process.cwd());
    if (flags.project && !binding) throw new SpaceError("No .secondary.json in this project.", 0, "no_space");
    const project = binding ? await realpath(dirname(binding.file)) : undefined;
    const settings = await injectionSettings(flags.context ? {
      enabled: flags.context === "on", ...(flags.agent ? { agent: flags.agent } : {}), ...(project ? { project } : {}),
    } : undefined);
    const client = z.enum(HOOK_CLIENTS).safeParse(flags.agent);
    const rules = client.success && !flags.context ? await checkRules(client.data, toolRules(client.data)) : undefined;
    if (!human(output)) return rules ? { ...settings, autosave: rules } : settings;
    return [
      `Prompt context  ${settings.enabled ? "on" : "off"}`,
      ...settings.disabledAgents.map(id => `  off for ${id}`),
      ...settings.disabledProjects.map(path => `  off in ${clean(path)}`),
      ...(rules ? [`Autosave  ${flags.agent}`, ...(rules.length ? rules.map(rule => `${rule.status}  ·  ${describeRule(rule)}`) : ["  off"])] : []),
    ].join("\n");
  });
}

export function completionScript(shell: string): string {
  if (shell === "fish") return `complete -c secondary -f -a '${topLevelCommands}'`;
  if (shell === "bash") return `complete -W '${topLevelCommands}' secondary`;
  return `#compdef secondary\n_arguments '1:command:(${topLevelCommands})'`;
}

/** Hidden helpers at the top: `doctor`, `version` and `completion`. */
export function registerCoreCommands(program: Command, version: string): void {
  action(program, program.command("doctor").description("Check the configured space server and login"), async () => {
    const target = await savedTarget(process.env);
    await spaceRequest(target, "GET", "v1/me");
    const file = spaceConfigPath();
    const mode = await stat(file).then(s => (s.mode & 0o777).toString(8), () => null);
    return { ok: true, endpoint: target.url.href, configPath: file, configMode: mode };
  });

  action(program, program.command("version").description("The CLI's version"), async () => ({ version }));
  program
    .command("completion")
    .description("Print a tab-completion script for your shell: bash, zsh or fish")
    .argument("<shell>")
    .action((shell: string) => {
      process.stdout.write(`${completionScript(shell)}\n`);
    });
}
