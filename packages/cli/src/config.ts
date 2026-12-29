import { spawnSync } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/** launchd and agent clients need the installed wrapper, including its absolute Node path. */
export function installedCli(path = process.env.SECONDARY_CLI_EXECUTABLE || join(homedir(), ".local", "bin", "secondary")): string {
  if (isAbsolute(path) && !/[\r\n]/.test(path) && statSync(path, { throwIfNoEntry: false })?.isFile()) {
    accessSync(path, constants.X_OK);
    return path;
  }
  throw new Error("Install the CLI with scripts/install-cli.sh, or set SECONDARY_CLI_EXECUTABLE to its absolute executable path.");
}

export function shellCommand(): string {
  if (!process.env.SECONDARY_CLI_EXECUTABLE) return "secondary";
  return shellWord(installedCli());
}

/** Use this invocation's wrapper or its exact Node and entry point, even with an empty PATH. */
export function cliArgv(): string[] {
  return process.env.SECONDARY_CLI_EXECUTABLE ? [installedCli()] : [process.execPath, realpathSync(process.argv[1]!)];
}

export function shellWord(path: string): string {
  if (/[\x00-\x1f\x7f]/.test(path)) throw new Error("Unsupported control character in command.");
  return /^[\w./-]+$/.test(path) ? path : "'" + path.replaceAll("'", "'\\''") + "'";
}

/** An explicit copy sends the command to stdin, never to a shell. */
export function copyCommand(input: string): boolean {
  const tools = process.platform === "darwin" ? [["pbcopy"]]
    : process.platform === "win32" ? [["clip"]]
    : [["wl-copy"], ["xclip", "-selection", "clipboard"], ["xsel", "--clipboard", "--input"]];
  return tools.some(([tool, ...args]) =>
    spawnSync(tool!, args, { input, stdio: ["pipe", "ignore", "ignore"], timeout: 1500 }).status === 0);
}

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.SECONDARY_CONFIG || join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config"), "secondary", "cli.json");
}
