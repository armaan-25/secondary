import { type Command, Help } from "commander";
import { registerAgentSetup, registerMcpCommand } from "./commands/agents";
import { registerCoreCommands, registerSetupCommands } from "./commands/core";
import { registerInit } from "./commands/init";
import { registerBrowseCommand } from "./commands/links";
import { registerOnboarding } from "./commands/onboard";
import { registerLogCommand, registerSpaceScripts, registerSpaceVerbs } from "./commands/spaces";
import { registerSyncCommand } from "./commands/sync";
import { registerTrace } from "./commands/trace";

export const BEHIND_THE_SCENES = new Set([
  "doctor",
  "version",
  "completion",
  "space",
  "context",
  "log",
]);

function pathOf(command: Command): string {
  const names: string[] = [];
  for (let at: Command | null = command; at?.parent; at = at.parent) names.unshift(at.name());
  return names.join(" ");
}

export function registerCommands(program: Command, version: string): void {
  /** Set before registering, so every subcommand inherits it. */
  program.configureHelp({
    visibleCommands: (command) => new Help().visibleCommands(command).filter((sub) => !BEHIND_THE_SCENES.has(pathOf(sub))),
  });
  registerInit(program);
  registerAgentSetup(program);
  registerSetupCommands(program);
  registerOnboarding(program);
  registerSpaceVerbs(program);
  registerLogCommand(program);
  registerSyncCommand(program);
  registerBrowseCommand(program);
  registerMcpCommand(program);
  registerTrace(program);

  registerSpaceScripts(program);
  registerCoreCommands(program, version);
}
