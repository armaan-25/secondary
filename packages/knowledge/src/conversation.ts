// The one shape every conversation source hands Secondary, and the rule that decides which
// messages a route shares. A channel adapter (Messages) or a script writing JSON lines produces a
// `LocalEvent`, which never leaves the machine that read it: its account, conversation and handles
// are raw identifiers. `classify` turns the few a route allows into `SharedEvent`s, which carry only
// person ids, the scrubbed text, links and a hashed id. Everything else stays private and is counted.
import { z } from "zod";
import { digest } from "./identity";
import { PersonIdSchema } from "./schema";
import { scrubText, scrubUrl } from "./scrub";

export const AttachmentsSchema = z.array(z.strictObject({
  kind: z.enum(["image", "audio", "video", "document", "file"]),
  bytes: z.number().int().min(0).optional(),
})).max(20);

const Raw = z.string().trim().min(1).max(500);

/** A message as its channel saw it. `v` marks the contract's version, so a row without it is the older link row. */
export const LocalEventSchema = z
  .object({
    v: z.literal(1),
    channel: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
    account: Raw,
    conversation: Raw,
    id: Raw,
    sender: z.union([z.object({ self: z.literal(true) }).strict(), z.object({ handle: Raw }).strict()]),
    at: z.iso.datetime({ offset: true }),
    text: z.string().max(20_000).default(""),
    links: z.array(z.string().trim().min(1).max(8_192)).max(50).default([]),
    replyTo: Raw.optional(),
    permalink: z.string().max(2_000).optional(),
    thread: Raw.optional(),
    attachments: AttachmentsSchema.optional(),
    deleted: z.boolean().optional(),
    revision: z.number().int().min(0).default(0),
  })
  .strict()
  .refine(e => !e.deleted || (e.revision > 0 && !e.text && !e.links.length && !e.attachments && !e.permalink), "A deletion needs a positive revision and no content.");
export type LocalEvent = z.output<typeof LocalEventSchema>;

export const ROUTE_ID = /^r-[0-9a-f]{12}$/;
export const EVENT_ID = /^e-[0-9a-f]{24}$/;
export const RouteIdSchema = z.string().regex(ROUTE_ID);
export const EventIdSchema = z.string().regex(EVENT_ID);

export const MODES = ["links-and-replies", "with-explanations"] as const;
export const ModeSchema = z.enum(MODES);
export type Mode = z.infer<typeof ModeSchema>;

/** What a route shares from one message. A link may also reply to an earlier link. */
export const SharedKindSchema = z.enum(["link", "explanation", "reply"]);

/** What the server receives. The submitter isn't in it: the server takes that from the token. */
export const SharedEventSchema = z
  .object({
    v: z.literal(1),
    id: EventIdSchema,
    route: RouteIdSchema,
    kind: SharedKindSchema.or(z.literal("delete")),
    thread: EventIdSchema.optional(),
    attachments: AttachmentsSchema.optional(),
    author: PersonIdSchema,
    at: z.iso.datetime({ offset: true }),
    text: z.string().max(4_000),
    links: z.array(z.string().min(1).max(8_192)).max(50),
    replyTo: EventIdSchema.optional(),
    revision: z.number().int().min(0),
  })
  .strict()
  .refine(e => e.kind !== "delete" || (e.revision > 0 && !e.text && !e.links.length && !e.attachments && !e.replyTo && !e.thread), "A delete event needs a positive revision and no content.");
export type SharedEvent = z.infer<typeof SharedEventSchema>;

/**
 * A message's id in every space and on every machine. The channel's own message id is used because
 * Messages gives a message the same id on the sender's and the recipient's devices. The account and
 * conversation are left out: they differ between the two people, and they would leak handles.
 */
export function sharedEventId(route: string, channel: string, localId: string): string {
  return `e-${digest(["event", route, channel, localId]).slice(0, 24)}`;
}

/** What one machine knows about a route: who each sender is, and which messages it may share. */
export type RouteRule = {
  route: string;
  channel: string;
  mode: Mode;
  explainWithinSeconds: number;
  /** Messages sent before this are never shared, so turning a route on doesn't send history. */
  startAt: string;
  self: string;
  handles: Readonly<Record<string, string>>;
};

/** The message before the next one, whether it was shared or not, so a follow-up can be judged. */
export type Previous = { author: string | null; at: string; event: string | null; kind: z.infer<typeof SharedKindSchema> | null };

export type Private = "before_start" | "unknown_sender" | "not_selected" | "empty";
export type Classified = { shared: SharedEvent; previous: Previous } | { private: Private; previous: Previous };

/** A link as it may leave the machine: http or https, with no user name, password, fragment or secret. */
function sendable(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.username = "";
    url.password = "";
    url.hash = "";
    return scrubUrl(url.href);
  } catch {
    return null;
  }
}

/**
 * Whether a route shares a message. A message with a link is shared. A reply to a shared message is
 * shared, however late. With `with-explanations`, the next message from the same person within the
 * disclosed time, with no message between and no link of its own, is shared as the explanation of
 * that link. Everything else stays on this machine. `captured` maps a local id to its shared id.
 */
export function classify(rule: RouteRule, previous: Previous | null, message: LocalEvent, captured: (localId: string) => string | undefined): Classified {
  const author = "self" in message.sender ? rule.self : (Object.hasOwn(rule.handles, message.sender.handle) ? rule.handles[message.sender.handle] ?? null : null);
  const at = new Date(message.at).toISOString();
  const keep = (reason: Private): Classified => ({ private: reason, previous: { author, at, event: null, kind: null } });
  if (Date.parse(at) < Date.parse(rule.startAt)) return keep("before_start");
  if (!author) return keep("unknown_sender");
  if (message.deleted) {
    const id = captured(message.id);
    if (!id) return keep("not_selected");
    return {
      shared: { v: 1, id, route: rule.route, kind: "delete", author, at, text: "", links: [], revision: message.revision },
      previous: { author, at, event: null, kind: null },
    };
  }
  const text = scrubText(message.text.trim()).slice(0, 4_000);
  const target = message.replyTo ? captured(message.replyTo) : undefined;
  const links = [...new Set(message.links.flatMap((raw) => sendable(raw) ?? []))];
  const explains =
    !message.replyTo &&
    rule.mode === "with-explanations" &&
    previous?.kind === "link" &&
    previous.event !== null &&
    previous.author === author &&
    Date.parse(at) - Date.parse(previous.at) <= rule.explainWithinSeconds * 1_000 &&
    Date.parse(at) >= Date.parse(previous.at);
  const kind = links.length ? "link" : target ? "reply" : explains ? "explanation" : null;
  if (!kind) return keep("not_selected");
  if (kind !== "link" && !text) return keep("empty");
  const id = sharedEventId(rule.route, rule.channel, message.id);
  const replyTo = kind === "explanation" ? (previous?.event ?? undefined) : target;
  const shared: SharedEvent = { v: 1, id, route: rule.route, kind, author, at, text, links, ...(replyTo ? { replyTo } : {}), revision: message.revision,
    ...(message.thread ? { thread: sharedEventId(rule.route, rule.channel, message.thread) } : {}),
    ...(message.attachments?.length ? { attachments: message.attachments } : {}) };
  return { shared, previous: { author, at, event: id, kind } };
}
