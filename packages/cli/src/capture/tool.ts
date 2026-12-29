// A PostToolUse event is transient. Only the fields selected by the local rule can cross the network.
import { z } from "zod";
import type { HookClient } from "../hooks";
import { serverBase, spaceRequest, type SpaceTarget } from "../space-client";
import { savedTarget } from "../space-config";
import { extractLinks } from "./extract";
import { publicBookmark } from "./bookmarks";

const From = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}:[a-zA-Z0-9_#.-]{1,128}$/, "Use a source such as slack:C123.");
const Tool = z.string().regex(/^mcp__[a-zA-Z0-9_-]+__[a-zA-Z0-9_-]+$/, "Use the exact MCP reader name.");
const Domain = z.string().toLowerCase().regex(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/);
const Space = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const Scope = z.object({ agent: z.string(), scope: z.string().min(1), readers: z.number().int().positive() });
export const ToolRule = Scope.extend({
  from: From, tool: Tool, server: z.string(), space: Space, save: z.enum(["links", "with-notes"]), domain: Domain.optional(),
});
export type ToolRule = z.infer<typeof ToolRule>;
export const ToolOptions = z.object({
  from: From, tool: Tool.optional(), space: Space.optional(), domain: z.union([Domain, z.literal("any")]).optional(),
  save: z.enum(["links", "with-notes", "off"]).optional(), apply: z.boolean().default(false),
});

const endpoint = (space: string) => `v1/spaces/${encodeURIComponent(space)}/autosave`;
const scopeFor = async (target: SpaceTarget, space: string) => Scope.parse(await spaceRequest(target, "GET", endpoint(space)));

/** Check each destination once. Listing rules never contacts an inactive server. */
export async function checkRules(agent: HookClient, rules: ToolRule[]) {
  if (!rules.length) return [];
  const target = await savedTarget(process.env, agent).catch(() => null);
  const server = target && serverBase(target.url);
  const checks = new Map<string, Promise<string | null>>();
  return Promise.all(rules.map(async rule => {
    if (!target) return { ...rule, status: "no login" };
    if (rule.server !== server) return { ...rule, status: "inactive server" };
    let check = checks.get(rule.space);
    if (!check) {
      check = scopeFor({ ...target, timeoutMs: 3500 }, rule.space).then(s => s.scope, () => null);
      checks.set(rule.space, check);
    }
    const current = await check;
    return { ...rule, status: !current ? "unavailable" : current === rule.scope ? "ready" : "paused · review access" };
  }));
}

export async function toolRule(agent: HookClient, options: z.output<typeof ToolOptions>, previous?: ToolRule): Promise<ToolRule | null> {
  if (options.save === "off") return null;
  const space = options.space ?? previous?.space;
  if (!space) throw new Error("Choose a destination with --space.");
  const domain = options.domain ?? previous?.domain;
  const tool = options.tool ?? previous?.tool ?? (options.from.startsWith("slack:") ? "mcp__slack__slack_read_channel" : undefined);
  if (!tool || tool.startsWith("mcp__secondary__")) throw new Error("Choose an external MCP reader with --tool.");
  if (options.from.startsWith("bookmarks:")) {
    if (!/^bookmarks:[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+$/.test(options.from)) throw new Error("Use bookmarks:LIBRARY_ID.FOLDER_ID.");
    if ((options.save ?? previous?.save) === "with-notes") throw new Error("Bookmark readers save links only.");
  }
  const target = await savedTarget(process.env, agent);
  const scope = await scopeFor(target, space);
  if (scope.agent !== agent) throw new Error("This login belongs to a different agent.");
  return ToolRule.parse({ from: options.from, space, save: options.save ?? previous?.save ?? "links",
    ...(domain && domain !== "any" ? { domain } : {}), ...scope, server: serverBase(target.url), tool });
}

const Fields = z.record(z.string(), z.unknown());
const Event = z.object({
  hook_event_name: z.literal("PostToolUse"), tool_name: Tool, tool_input: Fields, tool_response: z.unknown(),
});
function location(item: Record<string, unknown>) {
  const ids = [item.channel_id, item.channel, item.conversation_id].filter(id => id !== undefined);
  if (ids.length) return ids.every(id => id === ids[0]) ? ids[0] : null;
  return item.label_id ?? item.label ?? item.thread_id;
}

/** Clients deliver an MCP result, its structured content or a list of text blocks containing JSON. */
function* messages(value: unknown, source: string, depth = 0): Generator<{ text: string; structured: boolean }> {
  if (depth > 7) return;
  if (typeof value === "string") {
    let parsed: unknown;
    try { parsed = JSON.parse(value); } catch { return; }
    yield* messages(parsed, source, depth + 1);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) yield* messages(item, source, depth + 1);
    return;
  }
  const row = Fields.safeParse(value);
  if (!row.success) return;
  const data = row.data;
  if (data.isError || data.is_error || data.error || data.ok === false || data.deleted || data.subtype === "message_deleted") return;
  const where = location(data);
  if (where !== undefined && where !== source) return;
  const nested = data.structuredContent ?? data.messages ?? data.content;
  if (nested !== undefined) yield* messages(nested, source, depth + 1);
  else if (typeof data.text === "string") {
    if (data.type !== "text") yield { text: data.text, structured: true };
    else if (/^\s*[[{]/.test(data.text)) yield* messages(data.text, source, depth + 1);
    else yield { text: data.text, structured: false };
  }
}

// A folder query is distinct from a chat. Ignore unstructured text, media,
// private annotations and any record outside the approved library and folder.
function bookmarkLinks(input: Record<string, unknown>, response: unknown, source: string) {
  const [library, folder] = source.split(".");
  if (!library || !folder || [input.libraryId, input.library].some(id => id !== undefined && id !== library)) return [];
  const scope = Fields.safeParse(input.scope ?? {});
  if (!scope.success || scope.data.deletedOnly || input.includeDeleted) return [];
  const ids = scope.data.folderIds;
  if (ids !== undefined && (!Array.isArray(ids) || ids.length !== 1 || ids[0] !== folder)) return [];
  if (input.folderId !== folder && (input.folderId !== undefined || ids === undefined)) return [];
  const raw = Fields.safeParse(response);
  if (raw.success && (raw.data.isError || raw.data.is_error || raw.data.error || raw.data.ok === false)) return [];
  let data = raw.success ? raw.data.structuredContent ?? raw.data.content ?? response : response;
  if (Array.isArray(data)) {
    const block = z.tuple([z.object({ type: z.literal("text"), text: z.string() })]).safeParse(data);
    if (!block.success) return [];
    data = block.data[0].text;
  }
  if (typeof data === "string") {
    try { data = JSON.parse(data); } catch { return []; }
  }
  const payload = Fields.safeParse(data);
  if (!payload.success || payload.data.error || payload.data.isError || payload.data.ok === false
    || payload.data.libraryId !== library || !Array.isArray(payload.data.saves)) return [];
  const links: string[] = [];
  for (const value of payload.data.saves) {
    const row = Fields.safeParse(value);
    if (!row.success) continue;
    const item = row.data;
    if (item.deleted || item.deletedAt != null || item.libraryId !== library) continue;
    if (!Array.isArray(item.folderIds) || !item.folderIds.includes(folder) || typeof item.url !== "string") continue;
    const bookmark = publicBookmark(item.url);
    if (bookmark) links.push(bookmark.url);
  }
  return links;
}

export async function captureToolResult(agent: HookClient, rules: ToolRule[], raw: unknown) {
  const event = Event.safeParse(raw);
  if (!event.success) return;
  const { tool_name, tool_input, tool_response } = event.data;
  const source = location(tool_input);
  const candidates = rules.filter(r => r.agent === agent && r.tool === tool_name && (r.from.startsWith("bookmarks:")
    ? source === undefined : typeof source === "string" && r.from.split(":")[1] === source));
  if (!candidates.length) return;
  const matching = candidates.map(rule => ({ rule, urls: rule.from.startsWith("bookmarks:")
    ? bookmarkLinks(tool_input, tool_response, rule.from.split(":")[1]!) : undefined })).filter(m => m.urls === undefined || m.urls.length);
  if (!matching.length) return;
  const target = { ...(await savedTarget(process.env, agent)), timeoutMs: 3500 };
  const chosen = matching.find(m => m.rule.server === serverBase(target.url));
  if (!chosen) return;
  const { rule, urls } = chosen;
  const links: { url: string; words?: string }[] = [];
  const include = (url: string, words = "") => {
    const host = new URL(url).hostname;
    if (rule.domain && host !== rule.domain && !host.endsWith("." + rule.domain)) return;
    if (url.length > 4000 || links.some(link => link.url === url && (link.words ?? "") === words)) return;
    links.push(words ? { url, words } : { url });
    if (links.length > 20) throw new Error("Too many links.");
  };
  if (urls) for (const url of urls) include(url);
  else for (const message of messages(tool_response, String(source))) {
    for (const line of message.text.split(/\r?\n/)) {
      if (!/https?:\/\//i.test(line)) continue;
      const text = line.replace(/<(https?:\/\/[^|>\s]+)(?:\|[^>]*)?>/g, "$1");
      for (const { url, yourWords } of extractLinks(text)) {
        include(url, rule.save === "with-notes" && message.structured ? yourWords : "");
      }
    }
  }
  if (!links.length) return;
  // Check before sending content. The server checks again when committing the batch.
  if ((await scopeFor(target, rule.space)).scope !== rule.scope) throw new Error("Destination changed.");
  const result = await spaceRequest(target, "POST", endpoint(rule.space), {
    scope: rule.scope, channel: rule.from.split(":")[0], links,
  });
  if (z.object({ refused: z.number() }).parse(result).refused) throw new Error("Some links were refused.");
}
