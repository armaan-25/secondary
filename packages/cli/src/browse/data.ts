// The viewer's boundary with the space server, through `spaceRequest`. Every response is parsed
// here with zod, and every string in it passes through `clean`, so nothing the server sends can
// reach the terminal as an escape code. The rest of browse uses these shapes and never sees raw JSON.
import { AttachmentsSchema, Discussion, NoteEvent } from "@secondary/knowledge";
import { z } from "zod";
import { clean } from "../render/cards";
import { SpaceError, type SpaceTarget, spaceRequest } from "../space-client";

const Text = z.string().transform((text) => clean(text));

const AuthorSchema = z.discriminatedUnion("kind", [z.object({ kind: z.literal("person"), id: Text }), z.object({ kind: z.literal("agent"), name: Text, for: Text.optional() })]);
export type SpaceAuthor = z.infer<typeof AuthorSchema>;

const ExchangeLine = z.object({
  id: Text, kind: z.enum(["link", "explanation", "reply"]), author: Text.nullish(), submittedBy: Text.nullish(),
  at: Text.nullish(), replyTo: Text.optional(), text: Text,
  route: Text.optional(), thread: Text.optional(), revision: z.number().int().optional(), attachments: AttachmentsSchema.optional(),
});
const SourceSchema = z.object({
  discussion: Discussion.optional(),
  id: Text, url: Text, title: Text, addedBy: AuthorSchema, at: Text,
  saves: z.array(z.object({ by: AuthorSchema, at: Text, via: Text })).optional(),
  project: Text.optional(), route: Text.optional(), exchange: z.array(ExchangeLine).optional(),
  notes: z.array(z.object({ by: AuthorSchema, at: Text, text: Text, reportedVia: Text.optional(), event: NoteEvent.optional() })),
  tags: z.array(Text).default([]),
});
export type SpaceSource = z.infer<typeof SourceSchema>;

const Cites = z.array(z.object({ saveId: Text }));
const VersionSchema = z.object({ version: z.number().int(), text: Text, evidence: Cites, author: AuthorSchema, adoptedBy: AuthorSchema, at: Text, via: Text, backers: z.array(AuthorSchema).default([]) });
const ProposalSchema = z.object({ proposalId: Text, text: Text, evidence: Cites, by: AuthorSchema, at: Text, inference: z.literal(true).optional() });

/** The kinds of entry a person can record, as the server's KindSchema lists them. */
export const KINDS = ["decision", "constraint", "preference", "lesson", "objection"] as const;
export type Kind = (typeof KINDS)[number];

const EntrySchema = z.object({
  id: Text,
  kind: Text,
  state: z.enum(["proposed", "active", "retired", "rejected"]),
  version: z.number().int(),
  targets: z.array(Text),
  current: VersionSchema.nullable(),
  history: z.array(VersionSchema),
  pending: z.array(ProposalSchema),
  rejected: z.array(ProposalSchema.extend({ reason: Text })),
  /** How a retired entry ended: retired, merged or resolved, by whom, with their note. */
  ended: z.object({ reason: Text, by: AuthorSchema, at: Text, note: Text.optional() }).nullable().default(null),
});
export type SpaceEntry = z.infer<typeof EntrySchema>;

const RefSchema = z.object({ entryId: Text, version: z.number().int() });
const ReviewSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("proposal"), entryId: Text, kind: Text, version: z.number().int(), proposal: ProposalSchema, newEntry: z.boolean() }),
  z.object({ type: z.literal("stale_evidence"), entryId: Text, kind: Text, version: z.number().int(), evidence: z.array(z.object({ saveId: Text, status: Text })) }),
  z.object({ type: z.literal("conflict"), entryId: Text, version: z.number().int(), targets: z.array(RefSchema) }),
  z.object({ type: z.literal("possible_duplicate"), entries: z.tuple([RefSchema, RefSchema]), overlap: z.number() }),
]);
export type SpaceReview = z.infer<typeof ReviewSchema>;

/** What `GET /all` holds: its sources, every entry with its full history, its review inbox, and the ids of withdrawn sources. */
const SpaceSchema = z.object({
  name: Text, sources: z.array(SourceSchema), entries: z.array(EntrySchema), review: z.array(ReviewSchema),
  withdrawn: z.array(z.object({ id: Text, by: AuthorSchema, at: Text })),
  browse: z.object({
    people: z.number().int().positive(), members: z.array(Text).optional(), viewers: z.array(Text).optional(),
    owners: z.array(Text).optional(), owner: z.boolean(), projects: z.boolean(), memory: Text, title: Text.optional(),
  }).optional(),
});
const Cursor = z.string().regex(/^\d{1,16}\.\d{1,16}$/).nullable();
const FirstPage = SpaceSchema.extend({ next: Cursor.optional() });
const NextPage = SpaceSchema.pick({ name: true, sources: true }).extend({ next: Cursor });

const TagSchema = z.object({ tag: Text, count: z.number().int() });
export type SpaceTag = z.infer<typeof TagSchema>;

/** A conversation route into the space, as the people in it see it. */
const RouteSchema = z.object({
  id: Text,
  channel: Text,
  label: Text,
  participants: z.array(Text),
  publisher: Text,
  mode: z.enum(["links-and-replies", "with-explanations"]).optional(),
  explainWithinSeconds: z.number().optional(),
  version: z.number().int(),
  audience: z.array(Text),
  consents: z.record(z.string(), z.number().int()).default({}),
  status: z.enum(["active", "waiting_for_consent", "audience_changed", "stopped"]),
});
export type SpaceRoute = z.infer<typeof RouteSchema> & { local?: "on" | "paused" };

/** Who made a change, from the log's actor: a person, a person's agent, or null for the server's admin. */
const ActorSchema = Text.transform((actor): SpaceAuthor | null => {
  if (actor.startsWith("person:")) return { kind: "person", id: actor.slice("person:".length) };
  const at = actor.lastIndexOf("@");
  if (actor.startsWith("agent:") && at > "agent:".length) return { kind: "agent", name: actor.slice("agent:".length, at), for: actor.slice(at + 1) };
  return null;
});

/** One line of a space's change log: which record changed, how, when and by whom. Never what it says. */
const ChangeSchema = z
  .object({ seq: z.number().int(), at: Text, actor: ActorSchema, op: z.enum(["put", "remove"]), kind: Text, id: Text })
  .transform(({ actor, ...change }) => ({ ...change, by: actor }));
export type SpaceChange = z.infer<typeof ChangeSchema>;
const LogSchema = z.object({ changes: z.array(ChangeSchema), last: z.number().int().min(0) });
/** A space's newest changes, oldest first, and the number of its latest change. */
export type SpaceLog = z.infer<typeof LogSchema>;

/** One space as the viewer shows it: what `/all` holds, plus its tags with counts, its routes and its newest changes. */
export type SharedSpace = z.infer<typeof SpaceSchema> & {
  tags: SpaceTag[]; routes: SpaceRoute[]; log: SpaceLog;
  hidden?: Map<string, "blocked" | number>;
};

/** One of the person's own tokens, or their agents': never the secret. */
const TokenSchema = z.object({ id: Text, person: Text, agent: Text.optional(), spaces: z.array(Text), createdAt: Text.optional(), revokedAt: Text.optional() });
export type SpaceToken = z.infer<typeof TokenSchema>;

type Cite = { source: string };

/** Every write a person can send to `POST /v1/spaces/:space/writes`. Agents' `propose` is left out: the viewer is for people. */
export type WriteBody =
  | { type: "record"; kind: Kind; text: string; cites: Cite[]; targets?: string[] }
  | { type: "correct"; entryId: string; base: number; text: string; cites: Cite[] }
  | { type: "retire"; entryId: string; base: number; reason?: string }
  | { type: "resolve"; entryId: string; base: number; note?: string }
  | { type: "accept"; entryId: string; proposalId: string }
  | { type: "reject"; entryId: string; proposalId: string; reason: string };

/** What `POST /v1/spaces/:space/sources` takes. */
export type NewSource = { url: string; title?: string; note?: string; tags?: string[] };


const MeSchema = z.object({ person: Text, spaces: z.array(Text), titles: z.record(z.string(), Text).optional() });
const WrittenSchema = z.object({ status: Text, entryId: Text, version: z.number().int() });
const AddedSchema = z.object({ status: Text, source: SourceSchema });

const at = (space: string, rest = "") => `v1/spaces/${encodeURIComponent(space)}${rest}`;

export function localServer(target: SpaceTarget): boolean {
  return ["localhost", "127.0.0.1", "[::1]"].includes(target.url.hostname);
}

/** One log row at most, even if the open directory is far behind. */
export async function changedSpace(target: SpaceTarget, space: SharedSpace): Promise<SharedSpace | null> {
  const path = at(space.name, `/log?since=${space.log.last}&limit=1`);
  const { last } = LogSchema.parse(await spaceRequest(target, "GET", path));
  return last === space.log.last ? null : loadSpace(target, space.name);
}

export async function setMemberRole(target: SpaceTarget, space: string, member: string, role: "viewer" | "editor") {
  await spaceRequest(target, "POST", at(space, "/members/" + encodeURIComponent(member)), { role });
}

/** A server from before tags and tokens answers 404 to them; the viewer then shows none, and everything else works. */
async function optional<T>(read: () => Promise<T>, absent: T): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof SpaceError && error.status === 404) return absent;
    throw error;
  }
}

/** How many of a space's newest changes the Log shows, and how many change numbers it reads back to find them. */
const SHOWN = 200;
const READ = 1_000;

/**
 * A space's newest changes. The log reads forward from a change number, and the numbers count every
 * space on the server, so when the first page doesn't reach the latest change, the last READ
 * numbers are read instead. That window can hold fewer than SHOWN of this space's changes.
 */
async function recentLog(target: SpaceTarget, space: string): Promise<SpaceLog> {
  const page = async (since: number) => LogSchema.parse(await spaceRequest(target, "GET", at(space, `/log?since=${since}&limit=${READ}`)));
  const first = await page(0);
  const log = (first.changes.at(-1)?.seq ?? 0) >= first.last ? first : await page(Math.max(0, first.last - READ));
  return { changes: log.changes.slice(-SHOWN), last: log.last };
}

async function firstPage(target: SpaceTarget, name: string, limit: number) {
  const space = FirstPage.parse(await spaceRequest(target, "GET", at(name, `/all?limit=${limit}&browse=1`)));
  if (space.name !== name) throw new SpaceError("Unexpected space in browse response.", 0, "bad_response");
  return space;
}

async function nextPage(target: SpaceTarget, name: string, limit: number, cursor: string) {
  const page = NextPage.parse(await spaceRequest(target, "GET", at(name, `/all?limit=${limit}&browse=1&cursor=${cursor}`)));
  const [version, after] = cursor.split(".");
  const [newVersion, newAfter] = page.next?.split(".") ?? [];
  if (page.name !== name || !page.sources.length || (page.next && (newVersion !== version || Number(newAfter) <= Number(after)))) {
    throw new SpaceError("Invalid browse page.", 0, "bad_response");
  }
  return page;
}

/** JSON clients choose when to fetch each page. The terminal walks the same pages for local navigation. */
export async function browsePage(target: SpaceTarget, options: { space?: string; limit?: string; cursor?: string }) {
  if (options.space === undefined) {
    if (options.cursor !== undefined || options.limit !== undefined) throw new SpaceError("Choose --space before paging.", 0, "invalid");
    return MeSchema.parse(await spaceRequest(target, "GET", "v1/me"));
  }
  const name = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).parse(options.space);
  const limit = z.coerce.number().int().min(1).max(1000).parse(options.limit ?? 50);
  const cursor = Cursor.optional().parse(options.cursor);
  return cursor ? nextPage(target, name, limit, cursor) : firstPage(target, name, limit);
}

async function snapshot(target: SpaceTarget, name: string): Promise<z.infer<typeof SpaceSchema>> {
  const { next, ...space } = await firstPage(target, name, 1000);
  let cursor = next;
  while (cursor) {
    const page = await nextPage(target, name, 1000, cursor);
    space.sources.push(...page.sources);
    cursor = page.next;
  }
  return space;
}

export async function loadSpace(target: SpaceTarget, name: string, retry = true): Promise<SharedSpace> {
  try {
    const changes = optional(() => recentLog(target, name), { changes: [], last: 0 });
    // Local polling resumes from this log position. A write during the snapshot must still be visible on the next poll.
    if (localServer(target)) await changes;
    const [all, tags, routes, log] = await Promise.all([
      snapshot(target, name),
      optional(async () => z.object({ tags: z.array(TagSchema) }).parse(await spaceRequest(target, "GET", at(name, "/tags"))).tags, []),
      optional(async () => z.object({ routes: z.array(RouteSchema) }).parse(await spaceRequest(target, "GET", at(name, "/routes"))).routes, []),
      changes,
    ]);
    return { ...all, tags, routes, log };
  } catch (error) {
    if (retry && error instanceof SpaceError && error.code === "space_changed") return loadSpace(target, name, false);
    throw error;
  }
}

/** Who the token belongs to, every space it lists, loaded in full, and the person's tokens, or null where the server doesn't list them. */
export async function loadShared(target: SpaceTarget): Promise<{ me: string; spaces: SharedSpace[]; tokens: SpaceToken[] | null }> {
  const me = MeSchema.parse(await spaceRequest(target, "GET", "v1/me"));
  const [spaces, tokens] = await Promise.all([
    Promise.all(me.spaces.map((name) => loadSpace(target, name))),
    optional(async (): Promise<SpaceToken[] | null> => z.object({ tokens: z.array(TokenSchema) }).parse(await spaceRequest(target, "GET", "v1/tokens")).tokens, null),
  ]);
  return { me: me.person, spaces, tokens };
}

export async function renameSpace(target: SpaceTarget, space: string, title: string) {
  return z.object({ name: z.literal(space), title: Text }).parse(await spaceRequest(target, "POST", at(space, "/rename"), { title }));
}

/** Renames a tag on every source that has it. Renaming onto a tag already in use merges the two. */
export async function renameTag(target: SpaceTarget, space: string, from: string, to: string) {
  return z.object({ status: Text, sources: z.number().int() }).parse(await spaceRequest(target, "POST", at(space, "/tags/rename"), { from, to }));
}

/** Consents to a route at the version on screen; the server refuses it if the route changed since. */
export async function consentRoute(target: SpaceTarget, space: string, route: string, version: number) {
  return z.object({ route: RouteSchema }).parse(await spaceRequest(target, "POST", at(space, `/routes/${encodeURIComponent(route)}/consent`), { version })).route;
}

/** Adds and removes tags on one source. Any person or agent in the space can; the server normalizes each tag. */
export async function tagSource(target: SpaceTarget, space: string, source: string, change: { add: string[]; remove: string[] }) {
  return AddedSchema.parse(await spaceRequest(target, "POST", at(space, `/sources/${encodeURIComponent(source)}/tags`), change));
}

/** Stops a route from now on. What it shared stays until it's withdrawn. Only a person in the conversation can. */
export async function stopRoute(target: SpaceTarget, space: string, route: string) {
  return z.object({ route: RouteSchema }).parse(await spaceRequest(target, "POST", at(space, `/routes/${encodeURIComponent(route)}/stop`))).route;
}

/** Stops a route and takes back everything it shared: its messages and the sources it brought in. */
export async function withdrawRoute(target: SpaceTarget, space: string, route: string) {
  return z.object({ status: Text, messages: z.array(Text), sources: z.array(Text), retained: Text.optional() }).parse(await spaceRequest(target, "DELETE", at(space, `/routes/${encodeURIComponent(route)}`)));
}

/** Revokes one of the person's tokens or their agent's. Its next request fails. */
export async function revokeToken(target: SpaceTarget, token: string) {
  return spaceRequest(target, "DELETE", `v1/tokens/${encodeURIComponent(token)}`);
}

export async function sendWrite(target: SpaceTarget, space: string, body: WriteBody) {
  return WrittenSchema.parse(await spaceRequest(target, "POST", at(space, "/writes"), body));
}

/** Adds a source to a space: a link typed with `a`. */
export async function addSource(target: SpaceTarget, space: string, source: NewSource) {
  return AddedSchema.parse(await spaceRequest(target, "POST", at(space, "/sources"), source));
}

/** Takes back a source for good. The server refuses it for a source someone else added. */
export async function withdraw(target: SpaceTarget, space: string, source: string) {
  return z.object({ status: Text, citedBy: z.array(Text), retained: Text.optional() }).parse(await spaceRequest(target, "DELETE", at(space, `/sources/${encodeURIComponent(source)}`)));
}
