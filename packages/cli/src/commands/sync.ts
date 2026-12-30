import { homedir } from "node:os";
import { dirname } from "node:path";
import type { Command } from "commander";
import { z } from "zod";
import { type Binding, findBinding } from "../binding";
import { deliverCapture } from "../deliver";
import { syncCopy } from "../folder-sync";
import { type SpaceTarget, spaceRequest } from "../space-client";
import { openCapture } from "../capture/state";
import { project, transfer } from "../browse/git";
import { RouteIdSchema } from "@secondary/knowledge";
import { readSpaceConfig, savedTarget, writeSpaceConfig } from "../space-config";
import { jobFile, jobPlist, loginJob } from "./login";
import { maybePerson } from "./routes";
import { action, outputOptions, globalOptions } from "./shared";

/** The label from when this command was `refresh`, so turning the schedule on again replaces the old agent. */
const LABEL = "so.secondary.refresh";
export const scheduleFile = (home = homedir()) => jobFile(LABEL, home);

export function schedulePlist(secondary: string, seconds: number, logs: string): string {
  return jobPlist(LABEL, [secondary, "sync"], logs, seconds);
}

/** `30m`, `1h` or `6h` as seconds, at least ten minutes. */
export function interval(every: string): number {
  const match = /^(\d+)([mh])$/.exec(every.trim());
  if (!match) throw new Error(`"${every}" isn't a span like 30m or 1h.`);
  const seconds = Number(match[1]) * (match[2] === "h" ? 3600 : 60);
  if (seconds > 2_147_483_647) throw new Error("The interval is too large for launchd.");
  return Math.max(600, seconds);
}

const SyncOptions = z.object({ schedule: z.enum(["on", "off"]).optional(), every: z.string(), route: RouteIdSchema.optional() });

/** Writes or removes the LaunchAgent. Nothing is loaded now; launchd picks it up at the next login. */
export function schedule(choice: "on" | "off", every: string, apply = true) {
  if (choice === "off") {
    const job = loginJob(LABEL, null, apply);
    return { schedule: false as const, ...job, note: "Log out and back in to stop the loaded job." };
  }
  const seconds = interval(every);
  const job = loginJob(LABEL, ["sync"], apply, seconds);
  return { schedule: true as const, everySeconds: seconds, ...job, note: "Log out and back in to load this interval. The job uses saved credentials." };
}

/** The binding in `file`, if it's still there and still sets a folder. */
async function copyBinding(file: string): Promise<Binding | null> {
  const found = await findBinding(dirname(file));
  return found?.file === file && found.folder ? found : null;
}

/**
 * Every folder copy: the bindings sync has kept before, from space.json, plus the one above this
 * folder if it sets a folder. A binding that's gone or no longer sets one is dropped from the list. A
 * copy that fails is reported, and the others still run.
 */
async function syncCopies(say: (line: string) => void): Promise<Record<string, unknown>[]> {
  const saved = await readSpaceConfig();
  let here: Binding | null = null;
  try {
    here = await findBinding(process.cwd());
  } catch (error) {
    say(`copy: ${reason(error)}`);
  }
  const files = here?.folder && !saved.copies.includes(here.file) ? [...saved.copies, here.file] : saved.copies;
  if (!files.length) return [];
  let target: SpaceTarget;
  try {
    target = await savedTarget(process.env);
  } catch (error) {
    say(`copies: ${reason(error)}`);
    return [{ error: reason(error) }];
  }
  const kept: string[] = [];
  const reports: Record<string, unknown>[] = [];
  for (const file of files) {
    try {
      const binding = await copyBinding(file);
      if (!binding) continue;
      kept.push(file);
      const done = await syncCopy(target, binding);
      say(`copy of ${done.space} in ${done.folder}: changes ${done.from} to ${done.to}, ${done.written} written, ${done.removed} removed`);
      reports.push(done);
    } catch (error) {
      if (!kept.includes(file)) kept.push(file);
      say(`copy for ${file}: ${reason(error)}`);
      reports.push({ binding: file, error: reason(error) });
    }
  }
  if (kept.join("\n") !== saved.copies.join("\n")) await writeSpaceConfig({ ...(await readSpaceConfig()), copies: kept });
  return reports;
}

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function registerSyncCommand(program: Command): void {
  action(
    program,
    program
      .command("sync")
      .description("Deliver selected conversations and refresh project folder copies")
      .option("--git <action>", "fetch, pull (fast-forward only) or push the current branch instead of syncing spaces")
      .option("--route <id>", "run only this route now, or change when it runs during sync")
      .option("--schedule <on-or-off>", "run sync on a timer in the background (on), or stop (off)")
      .option("--every <span>", "with --schedule on, how often: 30m, 1h, 6h", "1h"),
    async (options) => {
      if (options && typeof options === "object" && "git" in options) {
        const choice = z.object({ git: z.enum(["fetch", "pull", "push"]), every: z.literal("1h") }).strict().parse(options);
        return transfer(project(process.cwd()), choice.git);
      }
      const flags = SyncOptions.parse(options);
      if (flags.schedule && !flags.route) return schedule(flags.schedule, flags.every);
      const output = outputOptions(globalOptions(program));
      const say = (line: string) => {
        if (output.format === "human") process.stderr.write(`${line}\n`);
      };
      if (flags.route) {
        const target = await savedTarget(process.env);
        const me = z.object({ kind: z.literal("person"), person: z.string(), spaces: z.array(z.string()) })
          .parse(await spaceRequest(target, "GET", "v1/me"));
        const store = openCapture(target.url);
        try {
          const route = store?.get(flags.route);
          if (!store || !route || route.self !== me.person || !me.spaces.includes(route.space)) throw Error("No local route for this login.");
          if (flags.schedule) {
            const seconds = flags.schedule === "off" ? 0 : flags.every === "default" ? null : interval(flags.every);
            return { route: flags.route, ...store.setSchedule(flags.route, seconds),
              note: seconds === 0 ? "Manual delivery. Run sync --route with this id." : "Checked on each sync. The background timer is separate." };
          }
        } finally { store?.close(); }
        return z.json().parse({ capture: await deliverCapture(target, say, flags.route) });
      }
      const report: Record<string, unknown> = {};
      try {
        const target = await maybePerson();
        const capture = target && await deliverCapture(target, say);
        if (capture) report.capture = capture;
      } catch (error) {
        report.capture = { error: reason(error) };
        say(`capture: ${reason(error)}`);
      }
      return z.json().parse({ at: new Date().toString(), ...report, copies: await syncCopies(say) });
    },
  );
}
