import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { type Command, Option } from "commander";
import type { JsonValue } from "../output";
import { z } from "zod";
import { type OutputOptions, writeOutput } from "../output";
import { clean } from "../render/cards";
import { boundSpace, findBinding, resolveSpace } from "../binding";
import { renameSpace } from "../browse/data";
import { HOOK_CLIENTS, HookInputSchema, hookContext, hookSetup, hookStatePath, hookText, unseen } from "../hooks";
import { MAX_TEXT, SpaceError, serverUrl, spaceRequest, type SpaceTarget, spaceTarget } from "../space-client";
import { checkSavedServer, CLIENT, injectionEnabled, readSpaceConfig, savedSpaces, savedTarget, writeSpaceConfig } from "../space-config";
import { registerSpaceIngest } from "./ingest";
import { registerCollaboration } from "./collaboration";
import { CHAT_CONNECTORS } from "../capture/session";
import { importLibrary, importSessions } from "../capture/import";
import { importBookmarks, ImportOptions } from "../capture/bookmarks";
import { browserHost, registerBrowser } from "../capture/browser";
import { registerRouteCommands, localTime } from "./routes";
import { globalOptions, hostCopy, outputOptions } from "./shared";

type Run = (output: OutputOptions, options: Record<string, unknown>, ...args: unknown[]) => Promise<unknown>;

/** Commander passes the arguments, then the options, then the command itself. */
export function run(program: Command, command: Command, body: Run): void {
  command.action(async (...args: unknown[]) => {
    const output = outputOptions(globalOptions(program));
    const result = await body(output, command.opts(), ...args.slice(0, -2));
    writeOutput(z.json().parse(result) as JsonValue, output);
  });
}

export const person = () => savedTarget(process.env);
const admin = () => spaceTarget(process.env, "SECONDARY_SPACE_ADMIN_TOKEN");
export const words = (value: unknown) => z.array(z.string()).parse(value ?? []).join(" ").trim();
export const name = (value: unknown) => encodeURIComponent(z.string().parse(value));
export const human = (output: OutputOptions) => output.format === "human";
/** For an option given once per value: `--tag a --tag b`. */
export const collect = (value: string, all: string[]) => [...all, value];
const seq = (value: unknown) => (value === undefined ? undefined : z.coerce.number().int().min(0).parse(value));
const tagged = (tags: readonly string[]) => (tags.length ? `  [${tags.join(", ")}]` : "");
/** How many items context left out, of each reason. Its `omitted` lists only the first few. */
const OmittedCountSchema = z.object({ over_budget: z.number().int().min(0), no_match: z.number().int().min(0) });

/** Every string in a response with control and escape codes removed, so nothing another person or agent wrote can drive the terminal. */
function tidy(value: unknown): unknown {
  if (typeof value === "string") return value.split("\n").map(clean).join("\n");
  if (Array.isArray(value)) return value.map(tidy);
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, tidy(item)]));
  return value;
}

/** Asks the space server. What a person will read is tidied; JSON output keeps the server's exact text. */
export async function ask(output: OutputOptions, target: SpaceTarget, method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<unknown> {
  const answer = await spaceRequest(target, method, path, body);
  return human(output) ? tidy(answer) : answer;
}

const Author = z.record(z.string(), z.unknown());
const Source = z.object({
  project: z.string().optional(), exchange: z.array(z.object({ id: z.string(), kind: z.string(), author: z.string(), submittedBy: z.string().optional(), at: z.string(), text: z.string(), route: z.string(), replyTo: z.string().optional() })).optional(),
  id: z.string(), url: z.string(), title: z.string(), tags: z.array(z.string()).default([]), snippet: z.string().optional(),
  notes: z.array(z.object({ by: Author, text: z.string(), reportedVia: z.string().optional() })).default([]),
  addedBy: Author.optional(), at: z.string().optional(), saves: z.array(z.object({ by: Author, at: z.string(), via: z.string() })).optional(),
});
const Related = z.object({ id: z.string(), url: z.string(), title: z.string(), tags: z.array(z.string()).default([]) });
const Change = z.object({ seq: z.number().int(), at: z.string(), actor: z.string(), op: z.enum(["put", "remove"]), kind: z.string(), id: z.string() });
export const LogSchema = z.object({ changes: z.array(Change), last: z.number().int() });
const Summary = z.object({ id: z.string(), kind: z.string(), state: z.string(), version: z.number(), text: z.string().nullable(), waiting: z.number(),
  inference: z.object({ kind: z.literal("agent"), name: z.string(), for: z.string().optional() }).optional(),
  proposalId: z.string().optional(), cites: z.array(z.string()).optional() });
const entryKind = (entry: z.infer<typeof Summary>) => entry.inference ? `${entry.kind} (inference by ${who(entry.inference)})` : entry.kind;
const Past = z.object({ entryId: z.string(), kind: z.string(), past: z.string(), version: z.number().optional(), text: z.string(), reason: z.string().optional(), now: z.object({ state: z.string(), version: z.number() }) }).passthrough();
const Written = z.object({ status: z.string(), entryId: z.string(), version: z.number(), proposalId: z.string().optional() }).passthrough();

const who = (author: Record<string, unknown>) => String(author.kind === "person" ? author.id : `${String(author.name)} for ${String(author.for ?? "?")}`);
const credits = (s: z.infer<typeof Source>) => {
  if (!s.saves?.length || (s.saves.length === 1 && s.saves[0]?.via === "direct")) return [];
  return ["    Saved by " + [...new Set(s.saves.map(save => who(save.by)))].join(", ")];
};
const cites = (value: unknown) => z.array(z.string()).parse(value ?? []).map((source) => ({ source }));
const base = (value: unknown) => z.coerce.number().int().min(1).parse(value);

/** The space a top-level verb works on, for the server `target` reaches. */
export const spaceFor = async (flag: unknown, target: SpaceTarget) => resolveSpace({ flag: z.string().optional().parse(flag), cwd: process.cwd(), target, only: await savedSpaces() });

async function writeEntry(output: OutputOptions, space: unknown, body: object) {
  const result = Written.parse(await ask(output, await person(), "POST", `v1/spaces/${name(space)}/writes`, body));
  return human(output) ? `${result.status} ${result.entryId}@${result.version}${result.proposalId ? ` (proposal ${result.proposalId})` : ""}` : result;
}

/** The hidden `space` group, for scripts and tests. Each command names its space. */
export function registerSpaceScripts(program: Command): void {
  const space = program.command("space").description("Scripting a shared space: list, read, record, correct, review, withdraw, log in and administer");

  registerRouteCommands(space);
  registerCollaboration(program, space);
  registerSpaceIngest(space);
  run(program, space.command("browser <extension-id>").description("Connect the browser extension to this CLI and its saved login")
    .option("--browser <name>", "chrome or chromium", "chrome").option("--remove", "disconnect the extension"),
    async (_output, options, id) => registerBrowser(z.string().parse(id), z.enum(["chrome", "chromium"]).parse(options.browser), options.remove === true));
  space.command("browser-host <origin>", { hidden: true }).action(browserHost);
  run(program, space.command("import-bookmarks <space> <file>").description("Preview a browser HTML or Chromium JSON export")
    .option("--folder <path>", "include only this folder and its descendants, e.g. Papers/Methods")
    .option("--folder-tags", "share valid folder names as tags")
    .option("--tag <tag>", "tag every selected link", collect, [])
    .option("--apply <preview>", "save the exact selection to the reviewed audience"),
    async (_output, options, id, file) => importBookmarks(await person(), z.string().parse(id), z.string().min(1).parse(file), ImportOptions.parse(options)));
  run(program, space.command("import-library").description("Read saved links and text notes into a one-person space").argument("<space>").argument("<folder>"),
    async (_output, _options, name, folder) => importLibrary(await person(), z.string().parse(name), z.string().min(1).parse(folder)));
  run(program, space.command("import-sessions").description("Read a connector folder for links you typed in one project").argument("<space>").argument("<connector>").argument("<folder>").requiredOption("--project <path>"),
    async (_output, options, name, connector, folder) => importSessions(await person(), z.string().parse(name), z.enum(CHAT_CONNECTORS).parse(connector), z.string().min(1).parse(folder), z.string().min(1).parse(options.project)));
  run(program, space.command("list").description("The spaces your token can use"), async (output, options) => {
    const me = z.object({ person: z.string(), spaces: z.array(z.string()), titles: z.record(z.string(), z.string()).optional() }).passthrough().parse(await ask(output, await person(), "GET", "v1/me"));
    if (!human(output)) return me;
    return me.spaces.map(id => me.titles?.[id] ? `${id}  ${me.titles[id]}` : id).join("\n") || "Your token has no spaces yet.";
  });
  run(program, space.command("rename <space> <title>").description("Change a shared space's display name and keep its ID (owner)"),
    async (output, _options, id, title) => {
      const renamed = await renameSpace(await person(), z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).parse(id), z.string().parse(title));
      return human(output) ? `${renamed.title}  ·  Space ID ${renamed.name}` : renamed;
    });

  run(program, space.command("sources").description("Every source in a space").argument("<space>"), async (output, options, target) => {
    const { sources } = z.object({ sources: z.array(Source) }).parse(await ask(output, await person(), "GET", `v1/spaces/${name(target)}/sources`));
    return human(output) ? sources.map((s) => [`${s.id}  ${s.title}  <${s.url}>`, ...credits(s), ...s.notes.map((n) => `    ${who(n.by)}${n.reportedVia ? " via " + n.reportedVia : ""}: ${n.text}`)].join("\n")).join("\n") || "No sources yet." : { sources };
  });

  run(program, space.command("withdraw").description("Take back a source you or your agent added, for good: its link, title, notes and quotes are erased, and the link can't be added again").argument("<space>").argument("<source-id>"), async (output, options, target, id) => {
    const result = z.object({ status: z.string(), id: z.string(), citedBy: z.array(z.string()), retained: z.string().optional() }).parse(await ask(output, await person(), "DELETE", `v1/spaces/${name(target)}/sources/${name(id)}`));
    const unfinished = result.status === "erasing" ? "\nNo one can read it any more, but its text is still in the server's files. Run this again to finish erasing it." : "";
    return human(output) ? `${result.status} ${result.id}${unfinished}${hostCopy(result.retained)}${result.citedBy.length ? `\nStill citing it, and now in review: ${result.citedBy.join(", ")}` : ""}` : result;
  });

  run(program, space.command("entries").description("Every knowledge entry in a space").argument("<space>"), async (output, options, target) => {
    const { entries } = z.object({ entries: z.array(Summary) }).parse(await ask(output, await person(), "GET", `v1/spaces/${name(target)}/entries`));
    return human(output) ? entries.map((e) => `${e.id}@${e.version}  ${e.state}  ${entryKind(e)}  ${e.text ?? ""}${e.waiting ? `  (${e.waiting} waiting)` : ""}`).join("\n") || "No entries yet." : { entries };
  });

  run(program, space.command("show").description("An entry with every version and who wrote it").argument("<space>").argument("<entry-id>"), async (output, options, target, id) => {
    const body = z.object({ entry: z.record(z.string(), z.unknown()) }).parse(await ask(output, await person(), "GET", `v1/spaces/${name(target)}/entries/${name(id)}`));
    if (!human(output)) return body;
    const entry = z
      .object({
        id: z.string(),
        kind: z.string(),
        state: z.string(),
        history: z.array(z.object({ version: z.number(), text: z.string(), via: z.string(), author: z.record(z.string(), z.unknown()), adoptedBy: z.record(z.string(), z.unknown()), evidence: z.array(z.object({ saveId: z.string() })), backers: z.array(z.record(z.string(), z.unknown())).default([]) })),
        pending: z.array(z.object({ proposalId: z.string(), text: z.string(), by: z.record(z.string(), z.unknown()) })),
        rejected: z.array(z.object({ proposalId: z.string(), text: z.string(), reason: z.string() })),
      })
      .parse(body.entry);
    return [
      `${entry.id}  ${entry.kind}  ${entry.state}`,
      ...entry.history.map((v) => `  v${v.version} ${v.via} by ${who(v.adoptedBy)}${who(v.author) === who(v.adoptedBy) ? "" : `, written by ${who(v.author)}`}${v.backers.length ? `, backed by ${v.backers.map(who).join(", ")}` : ""}: ${v.text}${v.evidence.length ? `  [${v.evidence.map((e) => e.saveId).join(", ")}]` : ""}`),
      ...entry.pending.map((p) => `  waiting ${p.proposalId} from ${who(p.by)}: ${p.text}`),
      ...entry.rejected.map((r) => `  rejected ${r.proposalId}: ${r.text} (${r.reason})`),
    ].join("\n");
  });

  run(program, space.command("decide").description("Record a decision, or another kind with --kind").argument("<space>").argument("<text...>").option("--kind <kind>", "decision, constraint, preference, lesson or objection", "decision").option("--cite <source-id...>", "sources in the space that support it").option("--target <entry-id...>", "for an objection: the entries it disputes"), async (output, options, target, text) => {
    const decision = z.object({ kind: z.string(), cite: z.array(z.string()).optional(), target: z.array(z.string()).optional() }).parse(options);
    return writeEntry(output, target, { type: "record", kind: decision.kind, text: words(text), cites: cites(decision.cite), ...(decision.target ? { targets: decision.target } : {}) });
  });

  run(program, space.command("correct").description("Correct an entry, starting from the version you read").argument("<space>").argument("<entry-id>").argument("<text...>").requiredOption("--base <version>", "the version you're correcting").option("--cite <source-id...>"), async (output, options, target, id, text) => {
    return writeEntry(output, target, { type: "correct", entryId: id, base: base(options.base), text: words(text), cites: cites(options.cite) });
  });

  run(program, space.command("retire").description("Retire an entry that no longer holds").argument("<space>").argument("<entry-id>").requiredOption("--base <version>").option("--reason <text>"), async (output, options, target, id) => {
    return writeEntry(output, target, { type: "retire", entryId: id, base: base(options.base), ...(options.reason ? { reason: String(options.reason) } : {}) });
  });

  run(program, space.command("resolve").description("Close an objection").argument("<space>").argument("<entry-id>").requiredOption("--base <version>").option("--note <text>"), async (output, options, target, id) => {
    return writeEntry(output, target, { type: "resolve", entryId: id, base: base(options.base), ...(options.note ? { note: String(options.note) } : {}) });
  });

  run(program, space.command("review").description("What's waiting for a person: proposals, conflicts and possible duplicates").argument("<space>"), async (output, options, target) => {
    const { items } = z.object({ items: z.array(z.record(z.string(), z.unknown())) }).parse(await ask(output, await person(), "GET", `v1/spaces/${name(target)}/review`));
    if (!human(output)) return { items };
    return (
      items
        .map((item) => {
          if (item.type === "proposal") {
            const proposal = z.object({ proposalId: z.string(), text: z.string(), by: z.record(z.string(), z.unknown()) }).parse(item.proposal);
            return `proposal ${proposal.proposalId} on ${String(item.entryId)} from ${who(proposal.by)}: ${proposal.text}`;
          }
          return `${String(item.type)} ${JSON.stringify(item.entryId ?? item.entries)}`;
        })
        .join("\n") || "Nothing is waiting."
    );
  });

  run(program, space.command("accept").description("Accept an agent's proposal").argument("<space>").argument("<entry-id>").argument("<proposal-id>"), (output, _options, target, id, proposalId) => writeEntry(output, target, { type: "accept", entryId: id, proposalId }));

  run(program, space.command("reject").description("Reject an agent's proposal, with the reason").argument("<space>").argument("<entry-id>").argument("<proposal-id>").requiredOption("--reason <text>"), async (output, options, target, id, proposalId) => {
    return writeEntry(output, target, { type: "reject", entryId: id, proposalId, reason: String(options.reason) });
  });

  run(program, space.command("login").description("Save the space server and a token: yours, or with --agent, an agent client's. The token is read from stdin").option("--url <url>", "the space server").option("--agent <name>", "save an agent token for this client, such as claude-code or codex").addOption(new Option("--as <client>").hideHelp().conflicts("agent")), async (output, options) => {
    const flags = z.object({ url: z.string().optional(), as: z.string().regex(CLIENT, "A client name is lowercase letters, digits and dashes.").optional() }).parse({ ...options, as: options.agent ?? options.as });
    const url = serverUrl(flags.url ?? process.env.SECONDARY_SPACE_URL ?? (await readSpaceConfig()).url);
    const saved = await readSpaceConfig(process.env, url);
    checkSavedServer(saved, url);
    const token = await firstLine(flags.as ? `Paste ${flags.as}'s agent token, then press Enter: ` : "Paste your token, then press Enter: ");
    if (!token) throw new SpaceError("No token was given on stdin.", 0, "no_token");
    const me = z.object({ kind: z.enum(["person", "agent"]), person: z.string(), agent: z.string().optional(), spaces: z.array(z.string()) }).parse(await spaceRequest({ url, token }, "GET", "v1/me"));
    if (flags.as && me.kind !== "agent") throw new SpaceError(`That's a person's token. Issue an agent token for ${flags.as} with \`secondary space admin token ${me.person} --agent ${flags.as} --spaces ...\`.`, 0, "wrong_token");
    if (!flags.as && me.kind !== "person") throw new SpaceError("That's an agent's token. Save it with --agent <name>, and log in with your own token.", 0, "wrong_token");
    const path = await writeSpaceConfig({ ...saved, url: url.href, ...(flags.as ? { agents: { ...saved.agents, [flags.as]: token } } : { token, spaces: me.spaces }) });
    return human(output) ? `Saved ${flags.as ? `${flags.as}'s token (${me.agent ?? "agent"} for ${me.person})` : `your token (${me.person})`} for ${url.origin}, with access to ${me.spaces.join(", ") || "no spaces yet"}. In ${path}.` : { saved: flags.as ?? "person", person: me.person, spaces: me.spaces, path };
  });

  const adminCommand = space.command("admin").description("Run the server: spaces, people and tokens (SECONDARY_SPACE_ADMIN_TOKEN)");
  run(program, adminCommand.command("create").argument("<space>"), async (_output, _options, target) => spaceRequest(admin(), "POST", "admin/spaces", { name: target }));
  run(program, adminCommand.command("person").argument("<id>").argument("<name...>"), async (_output, _options, id, full) => spaceRequest(admin(), "POST", "admin/people", { id, name: words(full) }));
  run(program, adminCommand.command("token").description("Issue a token; it's shown once").argument("<person>").requiredOption("--spaces <names...>").option("--agent <name>", "issue it for this person's agent"), async (output, options, who) => {
    const grant = z.object({ spaces: z.array(z.string()), agent: z.string().optional() }).parse(options);
    const issued = z.object({ id: z.string(), token: z.string() }).parse(await ask(output, admin(), "POST", "admin/tokens", { person: who, spaces: grant.spaces, ...(grant.agent ? { agent: grant.agent } : {}) }));
    return human(output) ? `${issued.token}\n\nToken ${issued.id}. It's shown only this once.` : issued;
  });
  run(program, adminCommand.command("tokens").description("Every token, without its secret"), async () => spaceRequest(admin(), "GET", "admin/tokens"));
  run(program, adminCommand.command("revoke").argument("<token-id>"), async (_output, _options, id) => spaceRequest(admin(), "DELETE", `admin/tokens/${name(id)}`));
}

/** `add`, `search` and `context`: the verbs a person and their agents' hooks use every day. */
export function registerSpaceVerbs(program: Command): void {
  run(
    program,
    program
      .command("add")
      .description("Add a link to a shared space, with why it matters. Prints its tags and related sources already there")
      .argument("<url>")
      .argument("[note...]")
      .option("--space <name>", "the space; otherwise the project's .secondary.json, or your only space")
      .option("--title <title>")
      .option("--tag <tag>", "a tag, such as soil or field-notes; repeat for more", collect, [])
      .option("--text-file <path>", "the source's text, such as an abstract, from a file. A source keeps the first text it gets")
      .option("--text-stdin", "the source's text, from stdin"),
    async (output, options, url, note) => {
      const flags = z.object({ title: z.string().optional(), space: z.string().optional(), tag: z.array(z.string()), textFile: z.string().optional(), textStdin: z.boolean().optional() }).parse(options);
      const target = await person();
      const said = words(note);
      const text = await sourceText(flags.textFile, flags.textStdin ?? false);
      const body = { url, ...(said ? { note: said } : {}), ...(flags.title ? { title: flags.title } : {}), ...(flags.tag.length ? { tags: flags.tag } : {}), ...(text ? { text: text.slice(0, MAX_TEXT) } : {}) };
      const result = z.object({ status: z.string(), source: Source, related: z.array(Related).default([]) }).parse(await ask(output, target, "POST", `v1/spaces/${name(await spaceFor(flags.space, target))}/sources`, body));
      if (!human(output)) return result;
      return [
        `${result.status} ${result.source.id} ${result.source.url}`,
        `  ${result.source.title}${tagged(result.source.tags)}`,
        ...(text && text.length > MAX_TEXT ? [`  Its text was cut to ${MAX_TEXT} characters.`] : []),
        ...(result.related.length ? ["Related:", ...result.related.map((r) => `  ${r.id}  ${r.title}  <${r.url}>${tagged(r.tags)}`)] : []),
      ].join("\n");
    },
  );

  run(
    program,
    program
      .command("search")
      .description("Search a space. Use saved:ben for bookmarks or from:ben for links Ben sent")
      .argument("<words...>")
      .option("--space <name>", "the space; otherwise the project's .secondary.json, or your only space")
      .option("--tag <tag>", "only sources with this tag; repeat to need each", collect, [])
      .option("--at <change>", "the space as it was at this change number, from `secondary log`"),
    async (output, options, query) => {
      const flags = z.object({ space: z.string().optional(), tag: z.array(z.string()), at: z.string().optional() }).parse(options);
      const target = await person();
      const space = await spaceFor(flags.space, target);
      const params = new URLSearchParams({ q: words(query) });
      for (const tag of flags.tag) params.append("tag", tag);
      const at = seq(flags.at);
      if (at !== undefined) params.set("at", String(at));
      const found = z.object({ sources: z.array(Source), entries: z.array(Summary), history: z.array(Past).default([]) }).parse(await ask(output, target, "GET", `v1/spaces/${name(space)}/search?${params}`));
      if (!human(output)) return found;
      const past = found.history.map((p) => `${p.entryId}${p.version ? `@${p.version}` : ""}  ${p.past} (now ${p.now.state} v${p.now.version})  ${p.kind}  ${p.text}${p.reason ? `  reason: ${p.reason}` : ""}`);
      const sources = found.sources.flatMap((s) => [`${s.id}  ${s.title}  <${s.url}>${tagged(s.tags)}${s.project ? `  (inferred project: ${s.project})` : ""}`, ...(s.snippet ? [`    ${s.snippet.replace(/\s+/g, " ")}`] : []),
        ...credits(s),
        ...(s.exchange ?? []).map(m => `    ${m.kind} ${m.id}${m.replyTo ? ` to ${m.replyTo}` : ""} from ${m.author || "unknown"} at ${m.at}${m.submittedBy && m.submittedBy !== m.author ? ` (imported by ${m.submittedBy})` : ""}: ${m.text}`),
      ]);
      const lines = [...found.entries.map((e) => `${e.id}@${e.version}  ${entryKind(e)}  ${e.text ?? ""}`), ...sources, ...(past.length ? ["No longer current:", ...past] : [])];
      return lines.join("\n") || "Nothing matched.";
    },
  );

  const contextCommand = program
    .command("context")
    .description("What an agent gets for a task, within a token budget")
    .argument("[task...]")
    .option("--space <name>", "the space; otherwise the project's .secondary.json, or your only space")
    .option("--budget <tokens>", "estimated tokens", "2000")
    .option("--task <text>", "the task, instead of arguments")
    .option("--agent <name>", "use this agent's saved token")
    .addOption(new Option("--as <client>").hideHelp().conflicts("agent"))
    .option("--explain", "preview a fresh prompt hook and explain the selection")
    .option("--at <change>", "the space as it was at this change number, from `secondary log`")
    .option("--hook", "for an agent harness's prompt hook: read its JSON on stdin, print only new context, print nothing outside a project with a .secondary.json, and never fail the prompt")
    .option("--setup <client>", `print the prompt hook to paste into ${HOOK_CLIENTS.join(" or ")}'s settings. Nothing is changed`);
  contextCommand.hook("preAction", async (command) => {
    if (!command.opts().hook) return;
    await promptHook(z.object({ as: z.string().regex(CLIENT).optional(), budget: z.coerce.number().int().min(50) }).parse({ as: command.opts().agent ?? command.opts().as, budget: command.getOptionValueSource("budget") === "default" ? 1_800 : command.opts().budget }));
    process.exit(0);
  });
  run(program, contextCommand, async (output, options, task) => {
    const flags = z.object({ space: z.string().optional(), task: z.string().optional(), as: z.string().regex(CLIENT).optional(), budget: z.coerce.number().int(), setup: z.enum(HOOK_CLIENTS).optional(), explain: z.boolean().optional(), at: z.string().optional() }).parse({
      ...options, as: options.agent ?? options.as,
      budget: options.explain && contextCommand.getOptionValueSource("budget") === "default" ? 1_800 : options.budget,
    });
    if (flags.setup) return hookSetup(flags.setup);
    const asked = (flags.task ?? words(task)).trim();
    if (!asked) throw new SpaceError("Say what the task is.", 0, "invalid");
    if (flags.explain && !(await injectionEnabled(flags.as ?? "", (await findBinding(process.cwd()))?.file))) {
      return human(output) ? "Prompt context is off." : { enabled: false, preview: "", reasons: [] };
    }
    const via = flags.as ? await savedTarget(process.env, flags.as) : await person();
    const space = await spaceFor(flags.space, via);
    const result = z.record(z.string(), z.unknown()).parse(await ask(output, via, "POST", `v1/spaces/${name(space)}/context`, {
      task: asked.slice(0, 2_000), budget: flags.budget,
      ...(flags.at === undefined ? {} : { at: seq(flags.at) }), ...(flags.explain ? { partialRequired: true } : {}),
    }));
    if (flags.explain) {
      const { preview, reasons, usedTokens } = hookContext(clean(space), result, flags.budget);
      if (!human(output)) return { ...result, preview, reasons };
      return [
        preview || "No new context.", "", `About ${usedTokens} of ${flags.budget} tokens`,
        ...reasons.map(item => `${item.ref}  ${item.reason.replaceAll("_", " ")}${"tokens" in item ? `  ${item.tokens} tokens` : ""}`),
      ].join("\n");
    }
    if (!human(output)) return result;
    if (result.status !== "ok") return `The required knowledge alone needs about ${String(result.requiredTokens)} tokens, more than the budget of ${String(result.budget)}.`;
    const included = z.array(z.object({ text: z.string() })).parse(result.included);
    const left = OmittedCountSchema.parse(result.omittedCount);
    return [...included.map((i) => i.text), "", `about ${String(result.usedTokens)} of ${String(result.budget)} tokens; ${left.over_budget} didn't fit, ${left.no_match} didn't match`].join("\n");
  });
}

/** `log`: what changed in a space, by number, never the content. */
export function registerLogCommand(program: Command): void {
  run(
    program,
    program
      .command("log")
      .description("What changed in a space: each change's number, time, who and which item, never the content")
      .option("--space <name>", "the space; otherwise the project's .secondary.json, or your only space")
      .option("--since <change>", "only changes after this number", "0")
      .option("--limit <n>", "at most this many, up to 1000", "200"),
    async (output, options) => {
      const flags = z.object({ space: z.string().optional(), since: z.coerce.number().int().min(0), limit: z.coerce.number().int().min(1).max(1_000) }).parse(options);
      const target = await person();
      const space = await spaceFor(flags.space, target);
      const log = LogSchema.parse(await ask(output, target, "GET", `v1/spaces/${name(space)}/log?${new URLSearchParams({ since: String(flags.since), limit: String(flags.limit) })}`));
      if (!human(output)) return log;
      if (!log.changes.length) return `Nothing in ${space} after change ${flags.since}. The latest is ${log.last}.`;
      const shown = log.changes.at(-1)?.seq ?? flags.since;
      return [
        ...log.changes.map((c) => `${String(c.seq).padStart(6)}  ${localTime(c.at)}  ${c.actor}  ${c.op} ${c.kind} ${c.id}`),
        ...(shown < log.last ? [`More: secondary log --since ${shown}`] : []),
      ].join("\n");
    },
  );
}

/** Text for a new source from a file or stdin, or nothing. */
async function sourceText(file: string | undefined, stdin: boolean): Promise<string | undefined> {
  if (file && stdin) throw new SpaceError("Give the text with --text-file or --text-stdin, not both.", 0, "invalid");
  if (file) return (await readFile(file, "utf8")).trim() || undefined;
  if (!stdin) return undefined;
  let raw = "";
  for await (const chunk of process.stdin) raw += String(chunk);
  return raw.trim() || undefined;
}

/** The first line on stdin, asking for it on the terminal when there is one. */
async function firstLine(question: string): Promise<string> {
  if (process.stdin.isTTY) process.stderr.write(question);
  const lines = createInterface({ input: process.stdin });
  for await (const line of lines) {
    lines.close();
    return line.trim();
  }
  return "";
}

/** Hook input that isn't JSON reads as nothing, so the hook stays silent rather than reporting a fault. */
function readJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/**
 * A harness's prompt hook. Prints context for the bound space that this session hasn't seen, or
 * nothing. Any failure becomes one line saying context is unavailable and why, never private data,
 * and the command always exits 0: a hook that fails can block the person's prompt.
 */
async function promptHook(flags: { as?: string | undefined; budget: number }): Promise<void> {
  try {
    let raw = "";
    for await (const chunk of process.stdin) raw += String(chunk);
    const parsed = HookInputSchema.safeParse(readJson(raw));
    if (!parsed.success || !parsed.data.prompt.trim()) return;
    const input = parsed.data;
    const binding = await findBinding(input.cwd ?? process.cwd());
    if (!binding) return;
    if (!flags.as) throw new SpaceError("A prompt hook requires --agent <name>.", 0, "no_agent");
    if (!(await injectionEnabled(flags.as, binding.file))) return;
    const target = { ...(await savedTarget(process.env, flags.as)), timeoutMs: 5_000 };
    const bound = { space: boundSpace(binding, target) };
    const response = await spaceRequest(target, "POST", `v1/spaces/${encodeURIComponent(bound.space)}/context`, {
      task: input.prompt.trim().slice(0, 2_000), budget: flags.budget, partialRequired: true,
    });
    const { items, left, preview, unavailable } = hookContext(clean(bound.space), response, flags.budget);
    if (unavailable) {
      process.stdout.write(preview + "\n");
      return;
    }
    const session = input.session_id ? JSON.stringify([target.url.href, bound.space, flags.as, input.session_id]) : undefined;
    const fresh = await unseen(hookStatePath(), session, items);
    if (fresh.length) process.stdout.write(`${hookText(clean(bound.space), fresh, left + items.length - fresh.length)}\n`);
  } catch (error) {
    const code = error instanceof SpaceError ? error.code : "error";
    process.stdout.write(`Secondary context unavailable (${code}).\n`);
  }
}
