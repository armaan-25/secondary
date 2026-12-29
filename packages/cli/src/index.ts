import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Command, CommanderError, Option } from "commander";
import { z } from "zod";
import { registerCommands } from "./commands";
import { SpaceError } from "./space-client";

const manifest = z
  .object({ version: z.string() })
  .parse(
    JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ),
  );

/** Options for scripts and setup. They all still work; help shows only `--json`. */
const quiet = (flags: string, description: string) => new Option(flags, description).hideHelp();

export function createProgram(): Command {
  const program = new Command()
    .name("secondary")
    .description("Knowledge spaces for people and their agents")
    .version(manifest.version)
    .showHelpAfterError()
    .allowExcessArguments(false)
    .option("--json", "Print data, for scripts")
    .addOption(quiet("--ndjson", "Versioned newline-delimited JSON output"))
    .addOption(quiet("--md", "Markdown output"))
    .addOption(quiet("--table", "Tabular output"))
    .addOption(quiet("--compact", "Compact structured output"))
    .addOption(quiet("--paths", "Print paths and URLs only"))
    .addOption(quiet("--no-header", "Omit table headers"))
    .addOption(quiet("--null", "Use null delimiters"))
    .addOption(quiet("--quiet", "Suppress stdout"));
  program.exitOverride();
  registerCommands(program, manifest.version);
  return program;
}

function exitCode(error: Error): number {
  if (error instanceof CommanderError) return error.exitCode;
  if (error instanceof SpaceError) {
    if (error.status === 0 && error.code === "connection") return 2;
    if (error.status === 401 || error.status === 403) return 3;
    if (error.status === 404) return 4;
    if (error.status === 409) return 5;
    return 7;
  }
  if (
    error instanceof Error &&
    /cancel|confirmation required/i.test(error.message)
  )
    return 6;
  return 7;
}

export async function main(argv = process.argv): Promise<number> {
  try {
    await createProgram().parseAsync(argv);
    return 0;
  } catch (error) {
    if (
      error instanceof CommanderError &&
      ["commander.helpDisplayed", "commander.version"].includes(error.code)
    )
      return 0;
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    return exitCode(error instanceof Error ? error : new Error(String(error)));
  }
}

if (
  process.argv[1] &&
  realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url)
)
  process.exitCode = await main();
