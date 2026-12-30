import { listChats } from "../capture/messages";
import { setTimeout as sleep } from "node:timers/promises";
import { checkBatch, nativeScope, readNative, ReaderError, type Reader } from "../capture/native";
import { changeCapture, messagesRoot, openCapture, previewChat, stopLocal } from "../capture/state";
import type { Command } from "commander";
import type { JsonValue } from "../output";
import { z } from "zod";
import { deliver, deliverCapture } from "../deliver";
import { type OutputOptions, writeOutput } from "../output";
import { clean } from "../render/cards";
import { SpaceError, spaceRequest, type SpaceTarget } from "../space-client";
import { savedTarget } from "../space-config";
import { globalOptions, hostCopy, outputOptions } from "./shared";

type Run = (output: OutputOptions, options: Record<string, unknown>, ...args: unknown[]) => Promise<unknown>;

function run(program: Command, command: Command, body: Run): void {
  command.action(async (...args: unknown[]) => {
    const output = outputOptions(globalOptions(program));
    writeOutput(z.json().parse(await body(output, command.opts(), ...args.slice(0, -2))) as JsonValue, output);
  });
}

const human = (output: OutputOptions) => output.format === "human";

/** An ISO time as this machine's local date and time, to the minute. `zone` is for tests. */
export function localTime(iso: string | null, zone?: string): string {
  if (!iso) return "never";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: zone })
      .formatToParts(date)
      .map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}
const at = (space: unknown) => `v1/spaces/${encodeURIComponent(z.string().parse(space))}`;

const RouteSchema = z.object({
  id: z.string(),
  channel: z.string(),
  label: z.string(),
  participants: z.array(z.string()),
  publisher: z.string(),
  mode: z.string(),
  explainWithinSeconds: z.number(),
  version: z.number(),
  audience: z.array(z.string()),
  status: z.string(),
  activeSince: z.string().optional(),
  stopped: z.object({ by: z.string(), at: z.string() }).optional(),
});
type Route = z.infer<typeof RouteSchema>;

const STATUS: Record<string, string> = {
  active: "on",
  waiting_for_consent: "waiting for consent",
  audience_changed: "paused: who can read the space changed, so both people consent again",
  stopped: "stopped",
};
const describe = (r: Route) => `${r.id} ${r.label ? `"${clean(r.label)}" ` : ""}${r.participants.join(" and ")} over ${r.channel}, version ${r.version}: ${STATUS[r.status] ?? r.status}${r.stopped ? ` by ${r.stopped.by}` : ""}`;

const Mode = z.object({ mode: z.enum(["links-and-replies", "with-explanations"]).default("links-and-replies"), explainWithin: z.coerce.number().int().min(10).max(600).default(120) });

/** Bind provider identifiers locally. The server sees only the channel and the two people. */
function sourceOf(options: Record<string, unknown>, other: string) {
  const flags = z.object({ chat: z.string().optional(), channel: z.string().optional(), account: z.string().optional(), conversation: z.string().optional(), handle: z.array(z.string()).default([]) }).parse(options);
  if (flags.chat) return { channel: "messages", local: { kind: "messages" as const, chat: flags.chat } };
  if (!flags.channel || !flags.account || !flags.conversation || !flags.handle.length) {
    throw new SpaceError("Name a Messages chat with --chat (see `secondary space route chats`), or a conversation with --channel, --account, --conversation and --handle <handle>=<person>.", 0, "invalid");
  }
  if (flags.channel === "messages") throw new Error("Use --chat for Messages.");
  const handles = Object.fromEntries(
    flags.handle.map((pair) => {
      const [handle, person] = pair.split("=");
      if (!handle || person !== other) throw new SpaceError(`Each --handle is <handle>=${other}.`, 0, "invalid");
      return [handle, person];
    }),
  );
  return { channel: flags.channel, local: { kind: "events" as const, channel: flags.channel, account: flags.account, conversation: flags.conversation, handles } };
}

const where = (command: Command) =>
  command
    .requiredOption("--with <person>", "the other person, by their id in the space")
    .option("--chat <id>", "a Messages chat, from `secondary space route chats`")
    .option("--channel <name>", "slack, gmail, or the channel of an external event producer")
    .option("--account <id>", "its account")
    .option("--conversation <id>", "its conversation")
    .option("--handle <handle=person...>", "which sender is the other person")
    .option("--mode <mode>", "links-and-replies, or with-explanations to share the next message after a link as its explanation", "links-and-replies")
    .option("--explain-within <seconds>", "for with-explanations: how soon the explanation must follow", "120")
    .option("--label <text>", "a name for the route both people see", "");

/** The person's server login, or null when there isn't one, so reading still happens. */
async function maybePerson(): Promise<SpaceTarget | null> {
  try {
    return await savedTarget(process.env);
  } catch (error) {
    if (error instanceof SpaceError && (error.code === "no_server" || error.code === "no_token")) return null;
    throw error;
  }
}

function messageSource(chat: string, other: string) {
  const facts = previewChat(chat);
  return { channel: "messages", account: facts.account, conversation: chat, handles: { [facts.handles[0]!]: other },
    participants: facts.handles, cursor: String(facts.cursor) };
}

export async function previewRoute(target: SpaceTarget, space: string, options: Record<string, unknown>) {
  const other = z.string().parse(options.with);
  const { channel, local } = sourceOf(options, other);
  const mode = Mode.parse({ mode: options.mode, explainWithin: options.explainWithin });
  const shared = z.looseObject({ audience: z.array(z.string()), publisher: z.string(), fields: z.array(z.string()), warnings: z.array(z.string()), startsAt: z.string() }).parse(await spaceRequest(target, "POST", `${at(space)}/routes/preview`, { with: other, channel, mode: mode.mode, explainWithinSeconds: mode.explainWithin }));
  const here = local.kind === "messages" ? previewChat(local.chat) :
    { handles: local.handles, startsAfter: "the events sent after it's created" };
  return { server: shared, here, local, mode };
}

export async function createRoute(target: SpaceTarget, space: string, options: Record<string, unknown>, expected?: Awaited<ReturnType<typeof previewRoute>>) {
  const other = z.string().parse(options.with);
  const { channel, local } = sourceOf(options, other);
  const mode = Mode.parse({ mode: options.mode, explainWithin: options.explainWithin });
  const me = z.object({ person: z.string() }).parse(await spaceRequest(target, "GET", "v1/me"));
  const created = RouteSchema.parse(z.object({ route: z.unknown() }).parse(await spaceRequest(target, "POST", `${at(space)}/routes`, { with: other, channel, label: z.string().parse(options.label ?? ""), mode: mode.mode, explainWithinSeconds: mode.explainWithin })).route);
  try {
    const source = local.kind === "messages" ? messageSource(local.chat, other) : {
      channel, account: local.account, conversation: local.conversation, handles: local.handles, participants: null, cursor: null,
    };
    if (expected && (created.publisher !== expected.server.publisher ||
        created.audience.join() !== expected.server.audience.join() ||
        ("account" in expected.here && (source.account !== expected.here.account ||
          !Array.isArray(expected.here.handles) || source.participants?.[0] !== expected.here.handles[0])))) {
      throw new Error("The audience or chat changed during setup. Preview the conversation again.");
    }
    const store = openCapture(target.url, true)!;
    try {
      store.add({ id: created.id, space: z.string().parse(space), self: me.person, label: created.label,
        mode: mode.mode, explainWithinSeconds: mode.explainWithin, startAt: new Date().toISOString(), ...source });
    } finally {
      store.close();
    }
  } catch (error) {
    await spaceRequest(target, "POST", `${at(space)}/routes/${created.id}/stop`).catch(() => undefined);
    throw error;
  }
  return created;
}

export async function pullRoute(target: SpaceTarget, space: string, id: string, apply: boolean, read: Reader = readNative) {
  const store = openCapture(target.url);
  if (!store) throw Error("No local capture routes for this server.");
  try {
    const current = async () => {
      const me = z.object({ kind: z.literal("person"), person: z.string(), spaces: z.array(z.string()) })
        .parse(await spaceRequest(target, "GET", "v1/me"));
      const { routes } = z.object({ routes: z.array(RouteSchema) }).parse(await spaceRequest(target, "GET", `${at(space)}/routes`));
      const route = routes.find(row => row.id === id);
      const local = store.get(id);
      if (!local || local.space !== space || local.self !== me.person || !me.spaces.includes(space) || route?.publisher !== me.person)
        throw Error("Only the publisher of this route can pull it on the machine that set it up.");
      if (local.state !== "on") throw Error("This local route is paused or stopped.");
      if (route.status !== "active" || !route.activeSince) throw Error("Pull needs active consent from both people for the current audience.");
      const scope = nativeScope(local, route.activeSince);
      if (route.channel !== local.channel || route.mode !== local.mode || (route.mode === "with-explanations" && route.explainWithinSeconds !== local.explainWithinSeconds) ||
          route.participants.length !== 2 || !route.participants.includes(me.person) || !route.participants.includes(local.handles[scope.peer]!))
        throw Error("The local mapping does not match the consented route.");
      return { scope, version: route.version, audience: route.audience, activeSince: route.activeSince, mode: route.mode };
    };
    const before = await current();
    const { scope, audience, mode } = before;
    const summary = { route: id, space, channel: scope.channel, since: new Date(scope.since).toISOString(), mode, audience };
    if (!apply) return { ...summary, preview: true as const };
    let events;
    try {
      events = await read(scope.channel === "gmail" ? { ...scope, seen: store.recentIds(id) } : scope);
      checkBatch(scope, events);
    } catch (error) {
      const code = error instanceof ReaderError ? error.code : "reader_failed";
      if (code === "participants_changed" && store.get(id)?.state === "on") store.pause(id);
      store.scanned(id, new Date().toISOString(), code);
      throw error;
    }
    if (JSON.stringify(await current()) !== JSON.stringify(before)) throw Error("Consent or local capture changed during this pull. No messages queued.");
    const captured = store.capture(id, events, null);
    store.scanned(id, new Date().toISOString(), null);
    const { delivered, held, refused, failures } = await deliver(store, target, () => {}, id);
    return { ...summary, preview: false as const, ...captured, delivered, held, refused, failures };
  } finally { store.close(); }
}

export function registerRouteCommands(program: Command): void {
  const route = program.command("route").description("Share one conversation into a shared space, from when both people consent");

  run(program, route.command("chats").description("Messages chats a route could read, by id and participants. No message text is read"), async (output) => {
    const found = listChats(messagesRoot());
    if (!found.ok) throw new Error(`Messages could not be read (${found.reason}).`);
    return human(output) ? found.chats.map((c) => `${c.guid}  ${c.name ? `"${c.name}" ` : ""}with ${c.handles.join(", ")}${c.lastAt ? `, last message ${localTime(c.lastAt)}` : ""}`).join("\n") || "No chats." : found;
  });

  run(program, where(route.command("preview").description("Show what a route would share and with whom. Nothing is saved").argument("<space>")), async (output, options, space) => {
    const { server: shared, here, local, mode } = await previewRoute(await savedTarget(process.env), z.string().parse(space), options);
    if (!human(output)) return { server: shared, here } as JsonValue;
    const people = z.array(z.string()).parse(shared.participants);
    return [
      `A route from this conversation into ${String(space)}. Nothing is saved yet.`,
      `  between: ${people.join(" and ")}. ${String(shared.publisher)} runs the reader and delivers.`,
      `  reads: ${local.kind === "messages" ? `the Messages chat with ${(Array.isArray(here.handles) ? here.handles : Object.keys(here.handles)).join(", ")}` : `${local.channel} conversation ${local.conversation}`}, after ${here.startsAfter}`,
      `  who can read ${String(space)}: ${z.array(z.string()).parse(shared.audience).join(", ")}`,
      `  shares: ${z.array(z.string()).parse(shared.fields).join("; ")}`,
      `  which messages: links, and replies to them${mode.mode === "with-explanations" ? `, and the next message from the same person within ${mode.explainWithin} seconds of a link as its explanation` : ""}. Everything else stays on this Mac.`,
      `  starts: ${String(shared.startsAt)}`,
      ...z.array(z.string()).parse(shared.warnings).map((w) => `  note: ${w}`),
    ].join("\n");
  });

  run(program, where(route.command("create").description("Create the route and give your consent. It starts when the other person consents").argument("<space>")), async (output, options, space) => {
    const other = z.string().parse(options.with);
    const created = await createRoute(await savedTarget(process.env), z.string().parse(space), options);
    return human(output) ? `Route ${created.id} is created, and you consented. It waits for ${other}, who runs:\n  secondary space route consent ${String(space)} ${created.id}` : created;
  });

  run(program, route.command("consent").description("Consent to a route you're in, at the version you see").argument("<space>").argument("<route>"), async (output, _options, space, id) => {
    const target = await savedTarget(process.env);
    const routes = z.object({ routes: z.array(RouteSchema) }).parse(await spaceRequest(target, "GET", `${at(space)}/routes`)).routes;
    const found = routes.find((r) => r.id === id);
    if (!found) throw new SpaceError(`No route ${String(id)} in ${String(space)}.`, 404, "not_found");
    const done = RouteSchema.parse(z.object({ route: z.unknown() }).parse(await spaceRequest(target, "POST", `${at(space)}/routes/${found.id}/consent`, { version: found.version })).route);
    return human(output) ? [`You consented to version ${found.version}. Everyone who can read ${String(space)}: ${found.audience.join(", ")}.`, describe(done)].join("\n") : done;
  });

  run(program, route.command("list").description("The routes into a space").argument("<space>"), async (output, _options, space) => {
    const routes = z.object({ routes: z.array(RouteSchema) }).parse(await spaceRequest(await savedTarget(process.env), "GET", `${at(space)}/routes`)).routes;
    return human(output) ? routes.map(describe).join("\n") || "No routes." : routes;
  });

  for (const action of ["pause", "resume"] as const) {
    run(program, route.command(action).description(action === "pause" ? "Pause local reading and delivery, keeping the queue" : "Resume local capture from now, skipping the pause")
      .argument("<space>").argument("<route>"), async (output, _options, space, id) => {
      const target = await savedTarget(process.env);
      const me = z.object({ kind: z.literal("person"), person: z.string(), spaces: z.array(z.string()) }).parse(await spaceRequest(target, "GET", "v1/me"));
      const result = changeCapture(target.url, me, z.string().parse(space), z.string().parse(id), action);
      return human(output) ? `${result.id}  ${result.state}` : result;
    });
  }

  run(program, route.command("stop").description("Stop sharing from now on. What was shared stays until it's withdrawn").argument("<space>").argument("<route>"), async (output, _options, space, id) => {
    const target = await savedTarget(process.env);
    const stopped = RouteSchema.parse(z.object({ route: z.unknown() }).parse(await spaceRequest(target, "POST", `${at(space)}/routes/${encodeURIComponent(z.string().parse(id))}/stop`)).route);
    const here = stopLocal(target.url, stopped.id);
    return human(output) ? `${describe(stopped)}${here ? ". This Mac stopped reading it." : ""}` : { ...stopped, stoppedHere: here };
  });

  run(program, route.command("withdraw").description("Stop a route and take back everything it shared: its messages and the sources it brought in").argument("<space>").argument("<route>"), async (output, _options, space, id) => {
    const target = await savedTarget(process.env);
    const result = z.object({ status: z.string(), messages: z.array(z.string()), sources: z.array(z.string()), retained: z.string().optional() }).parse(await spaceRequest(target, "DELETE", `${at(space)}/routes/${encodeURIComponent(z.string().parse(id))}`));
    stopLocal(target.url, String(id));
    return human(output) ? `${result.status}: ${result.messages.length} messages and ${result.sources.length} sources taken back.${hostCopy(result.retained)}` : result;
  });

  run(program, route.command("unsend").description("Take back one shared message, by its id. Its author or the person who delivered it can").argument("<space>").argument("<message>"), async (output, _options, space, id) => {
    const result = z.object({ status: z.string(), retained: z.string().optional() }).parse(await spaceRequest(await savedTarget(process.env), "DELETE", `${at(space)}/messages/${encodeURIComponent(z.string().parse(id))}`));
    return human(output) ? `${String(id)}: ${result.status}${hostCopy(result.retained)}` : result;
  });

  run(program, route.command("status").description("Each route this Mac reads: when it last read and delivered, what's waiting, and what failed. No message text"), async (output) => {
    const store = openCapture((await savedTarget(process.env)).url);
    let routes;
    try {
      routes = store?.status() ?? [];
    } finally {
      store?.close();
    }
    if (!human(output)) return routes as JsonValue;
    return (
      routes
        .map((r) =>
          [
            `${r.id} into ${r.space}${r.label ? ` "${clean(r.label)}"` : ""}: ${r.state === "on" ? "on" : r.state.replaceAll("_", " ")}`,
            `  last read ${localTime(r.lastScanAt)}${r.lastScanError ? `, failed: ${r.lastScanError}` : ""}`,
            `  last delivered ${localTime(r.lastDeliveryAt)}${r.lastDeliveryError ? `, last problem: ${r.lastDeliveryError}` : ""}`,
            `  ${r.pending} waiting, ${r.delivered} delivered, ${r.cancelled} cancelled, ${r.failed} failed; kept private: ${Object.entries(r.kept).map(([why, n]) => `${n} ${why.replaceAll("_", " ")}`).join(", ") || "none"}`,
          ].join("\n"),
        )
        .join("\n") || "This Mac reads no routes."
    );
  });

  run(program, route.command("pull").description("Preview or read one consented Slack DM or Gmail thread")
    .argument("<space>").argument("<route>")
    .option("--apply", "read this conversation and deliver selected messages")
    .option("--watch <seconds>", "with --apply, repeat in the foreground every 60 seconds or longer"), async (output, flags, space, id) => {
    const { apply, watch } = z.object({ apply: z.boolean().default(false), watch: z.coerce.number().int().min(60).max(86400).optional() }).parse(flags);
    const target = await savedTarget(process.env);
    for (;;) {
      try {
        const r = await pullRoute(target, String(space), String(id), apply);
        const line = r.preview ? `${r.channel} → ${r.space} · ${r.mode} · readers ${r.audience.join(", ")}\nNo provider contacted. Repeat with --apply to pull after consent.` :
          `${r.channel} → ${r.space} · ${r.shared} queued · ${r.kept} kept private · ${r.delivered} delivered · ${r.held} held · ${r.refused} refused · ${r.failures.length} delivery failures`;
        if (!watch || !apply) return human(output) ? line : r;
        process.stderr.write((human(output) ? line : JSON.stringify(r)) + "\n");
      } catch (error) {
        if (!watch || !(error instanceof ReaderError) || error.code !== "rate_limited") throw error;
        process.stderr.write(error.message + "\n");
      }
      await sleep(watch * 1000);
    }
  });

  run(program, route.command("deliver").description("Scan Messages and deliver pending events (also part of `secondary sync`)"), async (output) => {
    const lines: string[] = [];
    const say = (line: string) => lines.push(line);
    const report = await deliverCapture(await savedTarget(process.env), say);
    if (!report) return human(output) ? "No routes." : { scanned: [], delivered: 0, held: 0, refused: 0, failures: [] };
    return human(output) ? lines.join("\n") : (report as unknown as JsonValue);
  });
}

export { maybePerson };
