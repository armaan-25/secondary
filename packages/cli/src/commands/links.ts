import type { Command } from "commander";
import { dirname, resolve } from "node:path";
import { metadata, project } from "../browse/git";
import { z } from "zod";
import { openBrowser } from "./onboard";
import { browsePage } from "../browse/data";
import { browseFile } from "../browse/markdown";
import { writeOutput } from "../output";
import { serverBase, SpaceError } from "../space-client";
import { clean } from "../render/cards";
import { savedTarget } from "../space-config";
import { globalOptions, outputOptions } from "./shared";

export function registerBrowseCommand(program: Command): void {
  const launcher = Boolean(process.stdin.isTTY && process.stdout.isTTY && process.argv.length === 2);
  program
    .command("browse", { isDefault: launcher })
    .description("Browse spaces, open a local text file, or page through shared sources with --json")
    .argument("[file]", "open a UTF-8 text file, with a formatted preview for Markdown")
    .option("--edit", "start typing immediately in the selected file")
    .option("--git", "open Git status, history and sync for this project or file")
    .option("--space <name>", "return one space in JSON with access, sources, entries and review")
    .option("--limit <count>", "sources per JSON page (1–1000, default 50)")
    .option("--cursor <next>", "continue a JSON page using its next value")
    .action(async (file: string | undefined, options: { edit?: boolean; git?: boolean; space?: string; limit?: string; cursor?: string }) => {
      const flags = globalOptions(program);
      if (file !== undefined || options.edit || options.git) {
        const { edit, git, ...paging } = options;
        if (edit && (!file || git)) throw new SpaceError("Use browse --edit <file> to start editing.", 0, "invalid");
        if (git && flags.json && !paging.space && !paging.limit) {
          const repo = project(file ? dirname(resolve(file)) : process.cwd(), file ? resolve(file) : undefined);
          const offset = z.coerce.number().int().nonnegative().parse(paging.cursor ?? 0);
          return writeOutput(z.json().parse(metadata(repo, repo.focus, offset)), outputOptions(flags));
        }
        if (Object.keys(paging).length || (flags.json && !git)) throw new SpaceError("Use browse without a file for JSON space data.", 0, "invalid");
        return browseFile(file, { edit, git });
      }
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
