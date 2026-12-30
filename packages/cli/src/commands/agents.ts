import { Argument, type Command, Option } from "commander";
import { z } from "zod";
import { HOOK_CLIENTS } from "../hooks";
import { setupAgent } from "../mcp-setup";
import { runBridge } from "../space-bridge";
import { SpaceError, type SpaceTarget, serverUrl } from "../space-client";
import { CLIENT, savedTarget } from "../space-config";
import { human, run } from "./spaces";

export function registerAgentSetup(program: Command): void {
  for (const action of ["connect", "disconnect"] as const) {
    const command = program.command(action)
      .description(action === "connect" ? "Preview or install MCP and prompt context" : "Preview or undo an agent connection")
      .addArgument(new Argument("<agent>", "agent client").choices(HOOK_CLIENTS))
      .option("--apply", "make the changes shown in the preview");
    if (action === "connect") command.option("--spaces <names...>", "grant a new token only these spaces, including private ones if named");
    run(program, command, async (output, options, name) => {
      const spaces = z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/)).min(1).optional().parse(options.spaces);
      const { info, message } = await setupAgent(action, z.enum(HOOK_CLIENTS).parse(name), options.apply === true, undefined, spaces);
      return human(output) ? message : info;
    });
  }
}

async function bridgeTarget(remote: string | true, as: string | undefined): Promise<SpaceTarget> {
  if (as) {
    const saved = await savedTarget(process.env, as);
    if (remote !== true && serverUrl(remote).href.replace(/\/+$/, "") !== saved.url.href.replace(/\/+$/, "")) throw new SpaceError(`${as}'s saved token is for ${saved.url.origin}, not ${serverUrl(remote).origin}.`, 0, "other_server");
    return saved;
  }
  if (remote === true) throw new SpaceError("secondary mcp --remote needs --agent <name> for a saved token, or a URL with the agent's token in SECONDARY_SPACE_TOKEN.", 0, "no_server");
  const token = process.env.SECONDARY_SPACE_TOKEN?.trim();
  if (!token) throw new SpaceError("secondary mcp --remote <url> reads the agent's token from SECONDARY_SPACE_TOKEN.", 0, "no_token");
  return { url: serverUrl(remote), token };
}

export function registerMcpCommand(program: Command): void {
  program.command("mcp")
    .description("Connect an agent over stdio to the space server")
    .option("--remote [url]", "Use the saved server, or a URL with SECONDARY_SPACE_TOKEN")
    .option("--agent <name>", "Use this agent's saved token")
    .addOption(new Option("--as <agent>").hideHelp().conflicts("agent"))
    .action(async (options: unknown) => {
      const flags = z.object({ remote: z.union([z.string(), z.literal(true)]).optional(), agent: z.string().regex(CLIENT).optional(), as: z.string().regex(CLIENT).optional() }).parse(options);
      await runBridge(await bridgeTarget(flags.remote ?? true, flags.agent ?? flags.as));
    });
}
