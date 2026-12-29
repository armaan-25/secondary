import type { Command } from "commander";
import { z } from "zod";
import { exportDirectory, post, report, reportLines, type Contribution, type ReportName } from "../collaboration";
import { clean } from "../render/cards";
import { human, person, run, words } from "./spaces";

const reports = {
  catchup: "Changes since your last catch-up on this machine",
  related: "Connected sources, exchanges, decisions and objections",
  questions: "Open questions and possible answers",
  handoffs: "Progress reports from people and agents",
  freshness: "Reported problems, papers due for review and affected decisions",
  people: "Contributors to matching material, with evidence",
  recall: "Find saved links and exchanges by topic",
  private: "Your local notes on a source",
} satisfies Record<ReportName, string>;

export function registerCollaboration(program: Command, space: Command) {
  for (const type of Object.keys(reports) as ReportName[]) {
    const command = space.command(type).description(reports[type]).argument("<space>");
    if (type === "related" || type === "private") command.argument("<source>");
    if (type === "people" || type === "recall") command.argument("<topic...>");
    if (type === "catchup") command.option("--since <number>", "read after a specific change without advancing your position").option("--peek", "leave your position unchanged");
    if (type === "freshness") command.option("--days <number>", "review papers after this many days", "365");
    if (type !== "private" && type !== "catchup") command.option("--offset <number>", "skip this many results");
    if (type !== "private") command.option("--limit <number>", "return up to 100 rows", "30");
    run(program, command, async (output, flags, name, arg) => {
      const options = z.object({ since: z.coerce.number().int().min(0).optional(), days: z.coerce.number().optional(),
        limit: z.coerce.number().optional(), offset: z.coerce.number().optional(), peek: z.boolean().optional() }).parse(flags);
      const result = await report(await person(), String(name), { type, ...options,
        ...(typeof arg === "string" ? { source: arg } : Array.isArray(arg) ? { query: words(arg) } : {}) });
      return human(output) ? reportLines(result).join("\n") : result;
    });
  }
  const writes: [Contribution, string, string][] = [
    ["note", "note <space> <source> <text...>", "Annotate a shared resource"],
    ["question", "ask <space> <text...>", "Ask an open question in this space"],
    ["handoff", "handoff <space> <text...>", "Share progress and next steps"],
    ["answer", "answer <space> <question> <reference>", "Confirm an answer by source id or entry id@version"],
    ["reopen", "reopen <space> <question>", "Reopen an answered question"],
    ["flag", "flag <space> <source> <status>", "Report a link as broken, outdated or verified"],
    ["promote", "promote <space> <source> <note>", "Share exactly this private note on its source"],
    ["discard", "discard <space> <source> <note>", "Delete one of your local drafts"],
  ];
  for (const [action, syntax, description] of writes) {
    const command = space.command(syntax).description(description);
    if (action === "note") command.option("--private", "only save the note on this device");
    run(program, command, async (output, flags, name, first, second) => {
      const [source, value] = Array.isArray(first) ? [undefined, words(first)] : [String(first), Array.isArray(second) ? words(second) : String(second ?? "")];
      const saved = await post(await person(), String(name), flags.private ? "private" : action, value, source);
      return human(output) ? `${saved.status}  ${saved.id}` : saved;
    });
  }

  run(program, space.command("export <space>").description("Export current shared knowledge with citations as Markdown")
    .option("--directory <name>", "only this Browse directory").option("--out <file>", "write a new file, never overwrite"),
  async (output, flags, name) => {
    const { directory, out } = z.object({ directory: z.string().optional(), out: z.string().optional() }).parse(flags);
    const markdown = await exportDirectory(await person(), String(name), directory, out);
    if (out === undefined) return markdown;
    return human(output) ? "Wrote " + clean(out) : { path: out };
  });
}
