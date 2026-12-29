import { createInterface } from "node:readline";
import type { Command } from "commander";
import type { JsonValue } from "../output";
import { z } from "zod";
import { type OutputFormat, type OutputOptions, writeOutput } from "../output";
import { hostKeeps } from "../space-client";

export interface GlobalOptions {
  json?: boolean;
  ndjson?: boolean;
  md?: boolean;
  table?: boolean;
  compact?: boolean;
  paths?: boolean;
  noHeader?: boolean;
  null?: boolean;
  quiet?: boolean;
}

type CommandArgument = JsonValue | undefined;


export function outputOptions(options: GlobalOptions): OutputOptions {
  const requested: OutputFormat[] = [];
  if (options.json) requested.push("json");
  if (options.ndjson) requested.push("ndjson");
  if (options.md) requested.push("md");
  if (options.table) requested.push("table");
  if (requested.length > 1) throw new Error("Choose one output format.");
  return {
    format: requested[0] ?? (process.stdout.isTTY ? "human" : "json"),
    compact: options.compact,
    paths: options.paths,
    noHeader: options.noHeader,
    nullDelimited: options.null,
    quiet: options.quiet,
  };
}

export const globalOptions = (command: Command) => command.optsWithGlobals<GlobalOptions>();

/** A withdrawal on a host that keeps its own history, such as Cloudflare: what it keeps, which Secondary can't clear. */
export const hostCopy = (retained?: string) => (retained ? `\n${hostKeeps(retained)}` : "");

export function action<Result>(
  program: Command,
  command: Command,
  run: (...args: CommandArgument[]) => Promise<Result>,
): void {
  command.action(async (...args) => {
    const result = await run(...args.slice(0, -1), command.opts());
    const output = outputOptions(globalOptions(program));
    writeOutput(z.json().parse(result), output);
  });
}

export async function stdinLines(): Promise<string[]> {
  const values: string[] = [];
  const input = createInterface({ input: process.stdin });
  for await (const line of input) {
    const value = line.trim();
    if (value) values.push(value);
  }
  return values;
}
