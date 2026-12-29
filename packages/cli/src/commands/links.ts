import type { Command } from "commander";
import { z } from "zod";
import { openBrowser } from "./onboard";
import { browsePage } from "../browse/data";
import { writeOutput } from "../output";
import { serverBase, SpaceError } from "../space-client";
import { clean } from "../render/cards";
import { savedTarget } from "../space-config";
import { globalOptions, outputOptions } from "./shared";

export function registerBrowseCommand(program: Command): void {
  const launcher = Boolean(process.stdin.isTTY && process.stdout.isTTY && process.argv.length === 2);
  program
    .command("browse", { isDefault: launcher })
    .description("Open the terminal browser, or list spaces and page through their sources with --json")
    .option("--space <name>", "return one space in JSON with access, sources, entries and review")
    .option("--limit <count>", "sources per JSON page (1–1000, default 50)")
    .option("--cursor <next>", "continue a JSON page using its next value")
    .action(async (options: { space?: string; limit?: string; cursor?: string }) => {
      const flags = globalOptions(program);
      const target = await savedTarget(process.env).catch((error: unknown) => {
        if (!(error instanceof SpaceError) || !["no_server", "no_token"].includes(error.code)) throw error;
        if (launcher && !process.env.SECONDARY_SPACE_URL && !process.env.SECONDARY_SPACE_TOKEN) return null;
        throw new SpaceError("secondary browse shows shared spaces. Set SECONDARY_SPACE_URL to your space server and SECONDARY_SPACE_TOKEN to your token, or run `secondary join` with an invite.", 0, error.code);
      });
      if (flags.json && target) {
        const page = await browsePage(target, options);
        return writeOutput(z.json().parse(page), outputOptions(flags));
      }
      if (Object.keys(options).length) throw new SpaceError("Use --json with browse paging options.", 0, "invalid");
      try {
        await openBrowser(target);
      } catch (error) {
        if (!launcher || !target || !(error instanceof SpaceError) || error.code !== "connection") throw error;
        await openBrowser(null, undefined, "Cannot reach " + clean(serverBase(target.url)));
      }
    });
}
