import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { loadModel, REVISION } from "@secondary/knowledge/model";
import { runTraceMcp } from "../capture/trace-mcp";
import { createKey, readKey, syncTraces } from "../capture/trace-sync";
import { finishSession, watchFolder } from "../capture/trace-watch";
import { SpaceError } from "../space-client";
import { savedTarget } from "../space-config";
import type { Command } from "commander";
import { z } from "zod";
import { Formats, exportTrace } from "../capture/trace-export";
import { openArchive, readFinished, type Archive } from "../capture/trace";
import { clean } from "../render/cards";
import { viewTraces } from "../browse/traces";
import { inspectCollection, selectSession } from "../capture/trace-formats";
import { human, run } from "./spaces";

const integer = z.coerce.number().int().positive();
const limit = integer.max(1000);

const db = <T>(work: (store: Archive) => T) => {
  const store = openArchive();
  try { return work(store); } finally { store.close(); }
};
const label = (id: string) => id.slice(0, 15);

function privateModel(flags: Record<string, unknown>) {
  if (!flags.semantic && !flags.modelDir) return;
  const dir = flags.modelDir ?? join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "secondary", "models", REVISION);
  try { return loadModel(String(dir), true); }
  catch { throw new Error("No verified local model. Pass --model-dir with the pinned potion-base-8M files or omit --semantic."); }
}

function withModel(command: Command) {
  return command.requiredOption("--project <name>", "restrict access to this local project")
    .option("--semantic", "include similar dialogue using the local model cache")
    .option("--model-dir <path>", "enable semantic recall with an existing verified model");
}

export function registerTrace(program: Command) {
  const trace = program.command("trace").description("Archive, search and export selected finished sessions privately");
  run(program, trace.command("inspect <file>").description("List conversation numbers in an export without saving anything"),
  async (out, _, path) => {
    const records = inspectCollection(readFinished(String(path)));
    return human(out) ? records.map(r => `${r.number}  ${clean(r.title)}`).join("\n") : records;
  });
  run(program, trace.command("import <file>").description("Store a complete local JSON or JSONL session, including tool data")
    .option("--select <number>", "keep only the numbered conversation from trace inspect")
    .option("--provider <name>", "identify the originating agent")
    .option("--project <name>", "local project label"), async (out, flags, path) => {
    const file = readFinished(String(path));
    const raw = flags.select === undefined ? file : selectSession(file, integer.parse(flags.select));
    const record = db(store => store.put(raw, String(flags.provider ?? ""), String(flags.project ?? "")));
    return human(out) ? `${record.unchanged ? "Already archived" : "Saved privately"}  ${label(record.id)}  ${record.provider}  ${record.turns} turns\nsecondary trace view ${label(record.id)}` : record;
  });

  run(program, trace.command("finish").description("Receive one SessionEnd hook on stdin for an authorized project")
    .requiredOption("--project <name>", "local project").requiredOption("--cwd <path>", "exact project directory")
    .requiredOption("--root <path>", "allowed session directory")
    .option("--sync-with <folder>", "allow encrypted delivery by this project's watch command")
    .option("--apply", "read the completed session"), async (out, flags) => {
    if (!flags.apply) return { preview: true, project: flags.project, cwd: flags.cwd, root: flags.root, syncWith: flags.syncWith ?? null };
    let input = "";
    process.stdin.setEncoding("utf8");
    for await (const part of process.stdin) {
      input += part;
      if (input.length > 65536) throw new Error("Expected a SessionEnd event under 64 KiB.");
    }
    const event: unknown = JSON.parse(input);
    const record = db(store => finishSession(store, event, String(flags.cwd), String(flags.root), String(flags.project), flags.syncWith ? String(flags.syncWith) : undefined));
    if (out.format === "json" && !program.opts().json) out.quiet = true;
    return record;
  });

  run(program, trace.command("watch <folder>").description("Archive completed *.trace.json or *.trace.jsonl files as they arrive")
    .requiredOption("--project <name>", "project to assign to every file")
    .option("--provider <name>", "provider for generic role/content messages")
    .option("--key <file>", "also upload these snapshots and pull your encrypted vault")
    .option("--interval <seconds>", "time between scans", "30")
    .option("--once", "scan once, for use from a scheduler")
    .option("--apply", "start capturing finished sessions"), async (_, flags, folder) => {
    const interval = integer.min(10).max(86400).parse(flags.interval);
    const transfer = flags.key ? { key: readKey(String(flags.key)), target: await savedTarget(process.env) } : undefined;
    const watcher = watchFolder(String(folder), String(flags.project), String(flags.provider ?? ""), transfer);
    if (!flags.apply) return watcher.preview();
    const store = openArchive();
    try {
      for (;;) {
        try {
          const result = await watcher.tick(store);
          if (flags.once) return result;
          process.stderr.write(JSON.stringify(result) + "\n");
        } catch (error) {
          if (flags.once || !(error instanceof SpaceError) || (error.status !== 0 && error.status < 500 && error.status !== 429)) throw error;
          process.stderr.write("Sync unavailable. Retrying queued transfers on the next scan.\n");
        }
        await sleep(interval * 1000);
      }
    } finally { store.close(); }
  });

  withModel(trace.command("mcp").description("Start a local, read-only stdio MCP server for one private project"))
    .action(async (flags: Record<string, unknown>) => runTraceMcp(String(flags.project), privateModel(flags)));
  run(program, withModel(trace.command("recall <query>").description("Find relevant dialogue and source turns"))
    .option("--provider <name>", "only this provider").option("--limit <n>", "maximum matches", "8"),
  async (out, flags, query) => {
    const rows = db(store => store.recall.search(String(flags.project), String(query),
      String(flags.provider ?? ""), limit.parse(flags.limit), privateModel(flags)));
    return human(out) ? rows.map(row => `${label(row.id)}  #${row.ordinal}  ${row.provider} · ${row.role} · ${row.match}\n${clean(row.text)}`).join("\n\n") || "No matches." : rows;
  });
  run(program, trace.command("resume [id]").description("Get a cited handoff from a finished session")
    .requiredOption("--project <name>", "local project").option("--provider <name>", "only this provider"),
  async (out, flags, key) => {
    const handoff = db(store => store.recall.resume(String(flags.project), String(flags.provider ?? ""), key ? store.info(String(key)).id : ""));
    if (!human(out)) return handoff;
    return [`${handoff.provider}  ·  ${label(handoff.id)}  ·  ${handoff.turns} turns`,
      ...(handoff.task ? [`Task   ${clean(handoff.task.text)}`] : []),
      ...handoff.accepted.map(t => `Accepted #${t.ordinal}   ${clean(t.text)}`),
      ...handoff.recent.filter(t => t.ordinal !== handoff.task?.ordinal).map(t => `#${t.ordinal}  ${t.role}   ${clean(t.text)}`),
      ...(handoff.attemptedEdits.length ? ["Attempted edits   " + handoff.attemptedEdits.join(", ")] : []),
      ...(handoff.possibleFailureTurns.length ? ["Check turns   " + handoff.possibleFailureTurns.join(", ")] : []),
      handoff.note].join("\n");
  });
  run(program, trace.command("decisions").description("Review possible decisions from user messages")
    .requiredOption("--project <name>", "local project").option("--status <state>", "candidate, accepted or dismissed"),
  async (out, flags) => {
    const status = z.enum(["candidate", "accepted", "dismissed"]).optional().parse(flags.status);
    const rows = db(store => store.recall.decisions(String(flags.project), "", status));
    return human(out) ? rows.map(r => `${label(r.id)}  #${r.ordinal}  ${r.status}   ${clean(r.text)}`).join("\n") || "No decisions here." : rows;
  });
  run(program, trace.command("review <id> <turn> <status>").description("Mark a local decision accepted, dismissed or candidate"),
    async (_, _flags, id, turn, status) => db(store => store.recall.review(store.info(String(id)).id,
      integer.parse(turn), z.enum(["accepted", "dismissed", "candidate"]).parse(status))));

  for (const search of [false, true]) {
    run(program, trace.command(search ? "search <query>" : "list")
      .description(search ? "Find words in private messages and tool activity" : "List local snapshots")
      .option("--provider <name>", "filter by agent").option("--project <name>", "filter by project")
      .option("--limit <count>", "results per page", "30").option("--offset <count>", "skip results", "0"),
    async (out, flags, query) => {
      const found = db(store => store.list(String(query ?? ""), String(flags.provider ?? ""), String(flags.project ?? ""),
        limit.parse(flags.limit), z.coerce.number().int().nonnegative().parse(flags.offset)));
      if (!human(out)) return found;
      return found.map(row => {
        const match = "ordinal" in row ? `  #${row.ordinal}  ${"excerpt" in row ? clean(String(row.excerpt)) : ""}` : "";
        return `${label(row.id)}  ${row.provider}  ${clean(row.project)}  ${clean(row.title)}${match}`;
      }).join("\n") || "No matches in the local archive.";
    });
  }
  run(program, trace.command("view [id]").description("Browse private sessions or print a page with --json")
    .option("--from <turn>", "first turn", "1").option("--limit <count>", "turns per page in printed output", "30"),
  async (out, flags, key) => {
    const start = integer.parse(flags.from);
    const count = limit.parse(flags.limit);
    const store = openArchive();
    try {
      if (human(out) && process.stdin.isTTY && process.stdout.isTTY && !out.quiet) {
        await viewTraces(store, typeof key === "string" ? key : undefined, start);
        out.quiet = true;
        return null;
      }
      if (key === undefined) return store.list("", "", "", count);
      const info = store.info(String(key));
      return { ...info, items: store.turns(info.id, start, count) };
    } finally { store.close(); }
  });

  run(program, trace.command("export <id>").description("Write a new private export or filtered, standalone HTML file")
    .requiredOption("--out <file>", "new file to write").option("--format <format>", "markdown, original, sts, usf, atif, html or interactive viewer", "markdown")
    .option("--from <turn>", "first turn to include").option("--to <turn>", "final turn to include"),
  async (_, flags, key) => db(store => {
    const kind = Formats.parse(flags.format);
    const data = exportTrace(store, String(key), kind, integer.optional().parse(flags.from), integer.optional().parse(flags.to));
    const path = String(flags.out);
    writeFileSync(path, data, { flag: "wx", mode: 0o600 });
    return { path, format: kind, bytes: data.length, note: kind === "html" || kind === "viewer"
      ? "Review before sharing. Automatic filtering can miss sensitive details."
      : "Private export. This file may contain sensitive information." };
  }));
  run(program, trace.command("forget <id>").description("Preview removal of a local snapshot, leaving the source and other devices alone")
    .option("--apply", "remove this snapshot and its local search entries"), async (_, flags, key) => db(store =>
      flags.apply ? store.forget(String(key)) : { wouldRemove: store.info(String(key)).id }));

  run(program, trace.command("key <file>").description("Create a private device sync key outside the repository"), async (_, _flags, file) => createKey(String(file)));
  run(program, trace.command("sync").description("Preview encrypted pull or an explicitly selected upload or removal")
    .requiredOption("--key <file>", "your shared device key")
    .option("--push <id>", "upload this one local snapshot")
    .option("--remove <id>", "remove a full snapshot ID from the server only")
    .option("--rescan", "pull from the beginning after a restore, including forgotten local copies")
    .option("--watch <seconds>", "keep pulling new snapshots every 10 seconds or longer")
    .option("--apply", "perform this transfer"), async (_, flags) => {
    const options = z.object({ key: z.string(), push: z.string().optional(), remove: z.string().optional(),
      watch: integer.min(10).max(86400).optional(), rescan: z.boolean().optional(), apply: z.boolean().optional() }).parse(flags);
    if (options.watch && (options.push || options.remove)) throw new Error("Watch only pulls new snapshots.");
    const target = await savedTarget(process.env);
    const key = readKey(options.key);
    const store = openArchive();
    try {
      for (;;) {
        const report = await syncTraces(store, target, key, options);
        if (!options.watch || !options.apply) return report;
        options.rescan = false;
        process.stderr.write(JSON.stringify(report) + "\n");
        await sleep(options.watch * 1000);
      }
    } finally { store.close(); }
  });
}
