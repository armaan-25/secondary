import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { cliArgv } from "../config";

export const xml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export const jobFile = (label: string, home = homedir()) => join(home, "Library", "LaunchAgents", label + ".plist");

export function jobPlist(label: string, args: string[], logs: string, seconds?: number): string {
  const folders = ["XDG_CONFIG_HOME", "XDG_STATE_HOME"].flatMap(key => {
    const path = process.env[key];
    return path && isAbsolute(path) ? [`<key>${key}</key><string>${xml(path)}</string>`] : [];
  });
  const timing = seconds === undefined
    ? "<key>RunAtLoad</key><true/>\n  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>"
    : `<key>StartInterval</key><integer>${seconds}</integer>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key><array>${args.map(arg => `<string>${xml(arg)}</string>`).join("")}</array>
  ${folders.length ? `<key>EnvironmentVariables</key><dict>${folders.join("")}</dict>\n  ` : ""}${timing}
  <key>StandardOutPath</key><string>${xml(logs)}</string>
  <key>StandardErrorPath</key><string>${xml(logs)}</string>
</dict>
</plist>
`;
}

/** A user job starts at login. Its arguments contain paths and choices, never a token. */
export function loginJob(label: "so.secondary.refresh" | "so.secondary.local", args: string[] | null, apply: boolean, seconds?: number) {
  const file = jobFile(label);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || !readFileSync(file, "utf8").includes(`<key>Label</key><string>${label}</string>`))) {
    throw new Error(`Unrecognized login job at ${file}. Left unchanged.`);
  }
  if (!args) {
    if (apply && stat) rmSync(file);
    return { file, command: null };
  }
  if (process.platform !== "darwin") throw new Error("LaunchAgents require macOS.");
  if (process.env.SECONDARY_CONFIG || [process.env.XDG_CONFIG_HOME, process.env.XDG_STATE_HOME].some(path => path && !isAbsolute(path))) {
    throw new Error("Login jobs need the default configuration or absolute XDG folders. Unset SECONDARY_CONFIG before setup.");
  }
  const command = [...cliArgv(), ...args];
  const logs = join(homedir(), "Library", "Logs", "Secondary", args[0] + ".log");
  if (apply) {
    mkdirSync(dirname(file), { recursive: true });
    mkdirSync(dirname(logs), { recursive: true });
    const temp = file + "." + randomUUID();
    try {
      writeFileSync(temp, jobPlist(label, command, logs, seconds), { mode: 0o600, flag: "wx" });
      renameSync(temp, file);
    } finally {
      rmSync(temp, { force: true });
    }
  }
  return { file, command };
}
