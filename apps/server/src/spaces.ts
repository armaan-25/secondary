// What people and agents can do in a space. Both the HTTP API and the MCP tools call these, so a
// rule checked here holds for every client. Knowledge writes go through `applyWrite` from
// @secondary/knowledge, the same rules the app will use. The writer is always the token's owner,
// never a name in the request body.
import { randomBytes } from "node:crypto";
import {
  applyWrite,
  changedReferences,
  citeTerm,
  contested,
  digest,
  type EntryFile,
  entryRefs,
  type EntryView,
  type Evidence,
  fold,
  inferenceOf,
  KindSchema,
  MAX_TAGS,
  normalizeTags,
  type ContextItem,
  type Done,
  estimateTokens,
  evidenceWarning,
  OMITTED_LISTED,
  redactSource,
  type Refusal,
  RefSchema,
  REQUIRED_KINDS,
  requiredEntries,
  reviewInbox,
  scrubText,
  scrubUrl,
  selectContext,
  type SourceState,
  sourceVersion,
  sourceState,
  typeTags,
  type Write,
  writeNeeds,
} from "@secondary/knowledge";
import { z } from "zod";
import { actorOf, type Principal } from "./access";
import { type Draft, draft } from "./draft";
import { type Hit, pastTexts, savesOf, snippet, terms } from "./space-index";
import { type ChangeReader, type Erased, MAX_TEXT, type Occurrence, readerOf, type SpaceFile, type SpaceReader, type Source, type SourceText, type Store, type Withdrawn } from "./store";

export type Failure = { ok: false; status: 400 | 401 | 403 | 404 | 409; code: string; message: string; detail?: unknown };
export const fail = (status: Failure["status"], code: string, message: string, detail?: unknown): Failure => ({ ok: false, status, code, message, ...(detail === undefined ? {} : { detail }) });

/** The space if this caller's token lists it. A space the token doesn't list looks the same as one that doesn't exist. */
export function spaceFor(store: Store, principal: Principal, name: string): { ok: true; file: SpaceFile } | Failure {
  const file = store.space(name);
  if (!file || !principal.spaces.includes(name)) return fail(403, "not_granted", `This token has no access to a space named ${name}.`);
  return { ok: true, file };
}

let lastTick = 0;
/**
 * The time a change is recorded at, never the same millisecond twice in this process, so a read
 * pinned to one change can tell it from the next by time alone.
 */
export function clock(): string {
  lastTick = Math.max(Date.now(), lastTick + 1);
  return new Date(lastTick).toISOString();
}

/** A space as it is, or as its reader at a pinned change. */
export type Readable = SpaceFile | SpaceReader;
const readerFrom = (from: Readable): SpaceReader => ("views" in from ? from : readerOf(from));

/** A change number from the log, to read the space as it was then. */
export const PinSchema = z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

/** The space's reader, as it is or as it was when change `at` was recorded. */
export function readerAt(store: Store, file: SpaceFile, at: number | undefined): { ok: true; reader: SpaceReader } | Failure {
  if (at === undefined) return { ok: true, reader: readerOf(file) };
  const reader = store.pinned(file.name, at);
  return reader ? { ok: true, reader } : fail(404, "unknown_change", `${file.name} has no change ${at}. Read its log for the numbers it has.`);
}

export const Text = z.string().trim().min(1).max(4_000);

/** Tags as typed. Each is normalized, and one that isn't a tag after that is refused as `invalid_tag`. */
export const TagsInputSchema = z.array(z.string().max(200)).max(100);

export const AddSourceSchema = z.object({
  url: z.string().trim().min(1).max(4_000),
  title: z.string().trim().max(500).optional(),
  note: z.string().trim().max(4_000).optional(),
  tags: TagsInputSchema.optional(),
  /** The page's text, which the server never fetches itself. */
  text: z.string().trim().max(MAX_TEXT).optional(),
});

/** Letters, digits and `-._~` mean the same escaped or not, so they're compared unescaped. */
const unescaped = (part: string) =>
  part.replace(/%[0-9a-f]{2}/gi, (code) => {
    const char = String.fromCharCode(Number.parseInt(code.slice(1), 16));
    return /[\w.~-]/.test(char) ? char : code.toUpperCase();
  });

/** A source's id is a hash of its link, the same for http or https, a trailing slash, an empty query or escaped letters. */
export function sourceIdOf(link: string): string {
  const url = new URL(link);
  const host = url.host.replace(/\.(?=:|$)/, "");
  const path = unescaped(url.pathname).replace(/\/+$/, "");
  return `s-${digest(`${host}${path}${unescaped(url.search)}`).slice(0, 12)}`;
}

/**
 * The link as the space keeps it: no fragment, no user name or password, and no secrets. Its id is
 * taken before secrets are blanked, or two links that differ only there would become one source.
 */
export function normalUrl(raw: string): { id: string; url: URL } | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.hash = "";
    url.username = "";
    url.password = "";
    return { id: sourceIdOf(url.href), url: new URL(scrubUrl(url.href)) };
  } catch {
    return null;
  }
}

export const withdrawnMessage = (gone: Withdrawn) => `This source was withdrawn by ${gone.by.kind === "person" ? gone.by.id : gone.by.name} on ${gone.at.slice(0, 10)}, and its content was erased.`;

/** A source as a client reads it: its record, and its page text with who gave it and when, if anyone did. */
export type SourceView = Source & { project?: string; text?: string; textBy?: SourceText["by"]; textAt?: string };

const withText = (source: Source, page: SourceText | undefined): SourceView => (page ? { ...source, text: page.text, textBy: page.by, textAt: page.at } : source);

/** A source the search index finds close to one just added, by its own words. */
export type Related = Pick<Source, "id" | "url" | "title" | "tags">;

/** The same link added twice is one source. A new credit, note, tag or first text updates it (`noted`). */
export type AddedSource = { ok: true; status: "added" | "noted" | "unchanged"; source: SourceView; related: Related[] };

const invalidTag = (message: string) => fail(400, "invalid_tag", message);

/** Tags as typed, normalized, or why one can't be a tag. */
export function tagsFrom(raw: readonly string[]): { ok: true; tags: string[] } | Failure {
  const normal = normalizeTags(raw);
  return normal.ok ? normal : invalidTag(`${JSON.stringify(normal.invalid)} isn't a tag. A tag is up to 40 lowercase letters, digits and hyphens, starting with a letter or digit.`);
}

/** `tags` with `add` after them and without `remove`, or a refusal past the limit. */
function retag(tags: readonly string[], add: readonly string[], remove: readonly string[] = []): { ok: true; tags: string[] } | Failure {
  const next = [...new Set([...tags.filter((tag) => !remove.includes(tag)), ...add])];
  return next.length > MAX_TAGS ? invalidTag(`A source has at most ${MAX_TAGS} tags; this would give it ${next.length}.`) : { ok: true, tags: next };
}

const sameTags = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((tag, n) => tag === b[n]);

export function addSource(store: Store, principal: Principal, space: string, input: z.infer<typeof AddSourceSchema>, now: string, options?: { privateImport?: true; reportedVia?: string; bookmark?: "browser" | "bookmarks"; skipRelated?: true }): AddedSource | Failure {
  const reportedVia = principal.kind === "agent" ? options?.reportedVia : undefined;
  const link = (options?.privateImport || reportedVia) && /^secondary:local\/[a-zA-Z0-9_-]{1,128}$/.test(input.url)
    ? { id: sourceIdOf(input.url), url: new URL(input.url) } : normalUrl(input.url);
  if (!link) return fail(400, "invalid", "A source is an http or https link.");
  const given = tagsFrom(input.tags ?? []);
  if (!given.ok) return given;
  const { id } = link;
  const text = input.note && scrubText(input.note);
  /** Scrubbing can make it longer, and it's kept under the same limit as what was sent. */
  const pageText = input.text ? scrubText(input.text).slice(0, MAX_TEXT) : "";
  const added = store.changeSpace<Omit<AddedSource, "related"> | Failure>(space, (reader) => {
    const [gone] = reader.get("withdrawn", [id]);
    if (gone) return { result: fail(409, "withdrawn", `${withdrawnMessage(gone)} It can't be added again.`, gone) };
    const [existing] = reader.get("source", [id]);
    const before = existing ?? newSource(link, principal.author, now, input.title);
    const tags = retag(before.tags, given.tags);
    if (!tags.ok) return { result: tags };
    const author = principal.author;
    const mine = (by: Source["addedBy"]) => by.kind === "person"
      ? author.kind === "person" && by.id === author.id
      : author.kind === "agent" && by.name === author.name && by.for === author.for;
    const via = reportedVia ?? options?.bookmark ?? (options?.privateImport ? "import" : "direct");
    const credits = existing ? savesOf(existing) : [];
    const saves = credits.some(save => mine(save.by) && save.via === via) ? credits : [...credits, { by: author, at: now, via }];
    const repeated = !text || before.notes.some((n) => n.text === text && n.reportedVia === reportedVia && mine(n.by));
    const notes = repeated ? before.notes : [...before.notes, { by: principal.author, at: now, text, ...(reportedVia ? { reportedVia } : {}) }];
    const [had] = reader.get("text", [id]);
    const page = !had && pageText ? { id, text: pageText, by: principal.author, at: now } : undefined;
    const changed = !existing || saves !== credits || notes !== before.notes || !sameTags(tags.tags, before.tags);
    if (!changed && !page) return { result: { ok: true, status: "unchanged", source: withText(before, had) } };
    const source: Source = changed ? { ...before, saves, notes, tags: tags.tags } : before;
    return { write: { put: { source: changed ? [source] : [], text: page ? [page] : [] } }, result: { ok: true, status: existing ? "noted" : "added", source: withText(source, had ?? page) } };
  }, { actor: actorOf(principal), at: now });
  if (!added.ok) return added;
  if (options?.skipRelated) return { ...added, related: [] };
  const reader = store.space(space);
  return { ...added, related: reader ? related(readerOf(reader), added.source, text || "") : [] };
}

/**
 * Distinct words of a new source the search for its neighbors uses, at most. The search's cost grows
 * with how many rows have each word, so this cap is what bounds it; see the bench.
 */
const RELATED_TERMS = 8;
const RELATED = 3;

/**
 * Up to three other sources the index ranks closest to this one, by one search for its top distinct
 * words: its title's first, then the most frequent in its note and its text, less any most of the
 * index has. It runs once, after the source is saved, so a near-duplicate already in the space shows
 * up when it's added.
 */
export function related(reader: SpaceReader, source: SourceView, note: string): Related[] {
  const counts = new Map<string, number>();
  for (const term of [...terms(note), ...terms(source.text ?? "")]) counts.set(term, (counts.get(term) ?? 0) + 1);
  const frequent = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([term]) => term);
  const chosen = [...new Set([...terms(source.title), ...frequent])].slice(0, RELATED_TERMS);
  if (!chosen.length) return [];
  const ids = reader.match(reader.focus(chosen.join(" ")), "source", RELATED + 1).flatMap((hit) => (hit.id === source.id ? [] : [hit.id])).slice(0, RELATED);
  return reader.get("source", ids).map(({ id, url, title: name, tags }) => ({ id, url, title: name, tags }));
}

/** A source with no notes yet, titled by its link unless a title is given, and tagged by what its link says it is. */
export function newSource({ id, url }: { id: string; url: URL }, by: Source["addedBy"], at: string, title?: string): Source {
  return { id, url: url.href, title: scrubText(title || `${url.host}${url.pathname === "/" ? "" : url.pathname}`), addedBy: by, at, notes: [], tags: typeTags(url) };
}

export const TagRequestSchema = z.object({ add: TagsInputSchema.optional(), remove: TagsInputSchema.optional() });
export type Tagged = { ok: true; status: "tagged" | "unchanged"; source: Source };

/** Adds and removes tags on one source. People and agents both may, without review; the log names who did. */
export function tagSource(store: Store, principal: Principal, space: string, id: string, input: z.infer<typeof TagRequestSchema>, now: string): Tagged | Failure {
  const add = tagsFrom(input.add ?? []);
  if (!add.ok) return add;
  const remove = tagsFrom(input.remove ?? []);
  if (!remove.ok) return remove;
  return store.changeSpace<Tagged | Failure>(space, (reader) => {
    const [before] = reader.get("source", [id]);
    if (!before) return { result: missingSource(reader, id) };
    const tags = retag(before.tags, add.tags.filter((tag) => !remove.tags.includes(tag)), remove.tags);
    if (!tags.ok) return { result: tags };
    if (sameTags(tags.tags, before.tags)) return { result: { ok: true, status: "unchanged", source: before } };
    const source = { ...before, tags: tags.tags };
    return { write: { put: { source: [source] } }, result: { ok: true, status: "tagged", source } };
  }, { actor: actorOf(principal), at: now });
}

export const RenameTagSchema = z.object({ from: z.string().max(200), to: z.string().max(200) });
export type Renamed = { ok: true; status: "renamed" | "unchanged"; sources: number };

/** Renames a tag on every source that has it, or merges it into one they may already have. Only a person can. */
export function renameTag(store: Store, principal: Principal, space: string, input: z.infer<typeof RenameTagSchema>, now: string): Renamed | Failure {
  if (principal.kind !== "person") return fail(403, "agents_propose", "An agent can add and remove tags. Renaming one across the space is for a person.");
  const names = tagsFrom([input.from, input.to]);
  if (!names.ok) return names;
  const [from = "", to = from] = names.tags;
  if (from === to) return { ok: true, status: "unchanged", sources: 0 };
  return store.changeSpace<Renamed>(space, (reader) => {
    const sources = reader.get("source", reader.tagged([from], -1)).map((source) => ({ ...source, tags: [...new Set(source.tags.map((tag) => (tag === from ? to : tag)))] }));
    return { write: { put: { source: sources } }, result: { ok: true, status: sources.length ? "renamed" : "unchanged", sources: sources.length } };
  }, { actor: actorOf(principal), at: now });
}

/** A shared message as a reader gets it: who said it and when, cited by its own id. */
export type ExchangeLine = Pick<Occurrence, "id" | "kind" | "author" | "submittedBy" | "at" | "text" | "route" | "thread" | "attachments"> & { replyTo?: string; revision?: number };

const exchangeLine = (o: Occurrence): ExchangeLine => ({ id: o.id, kind: o.kind, author: o.author, submittedBy: o.submittedBy, at: o.at, text: o.text, route: o.route,
  ...(o.thread ? { thread: o.thread } : {}), ...(o.attachments?.length ? { attachments: o.attachments } : {}),
  ...(o.revision ? { revision: o.revision } : {}), ...(o.replyTo ? { replyTo: o.replyTo } : {}) });

/** Project only the public fields, then sort the copy so the reader's cache stays untouched. */
export function exchangeLines(messages: readonly Occurrence[]): ExchangeLine[] {
  const lines = messages.map(exchangeLine);
  if (lines.length < 2) return lines;
  lines.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  // A channel may timestamp a whole exchange at once. Emit tied parents before their replies.
  const parentMayFollow = lines.some((line, i) =>
    line.replyTo && line.at === lines[i + 1]?.at && line.id.localeCompare(line.replyTo) < 0);
  if (!parentMayFollow) return lines;

  const pending = new Map(lines.map(line => [line.id, line]));
  const ordered: ExchangeLine[] = [];
  const chain: ExchangeLine[] = [];
  for (const line of pending.values()) {
    let next: ExchangeLine | undefined = line;
    while (next && next.at === line.at && pending.delete(next.id)) {
      chain.push(next);
      next = next.replyTo ? pending.get(next.replyTo) : undefined;
    }
    while (chain.length) ordered.push(chain.pop()!);
  }
  return ordered;
}

/** The messages about each of these sources, oldest first. */
function exchangeFrom(reader: SpaceReader, sources: readonly string[]): Map<string, ExchangeLine[]> {
  const bySource = new Map<string, ExchangeLine[]>();
  for (const [source, messages] of reader.messagesAbout(sources)) {
    bySource.set(source, exchangeLines(messages));
  }
  return bySource;
}

/** The messages about each of these sources, oldest first. Only their messages are read. */
export function exchangeOf(from: Readable, sources: readonly string[]): Map<string, ExchangeLine[]> {
  return exchangeFrom(readerFrom(from), sources);
}

/**
 * Removes messages and keeps their ids, so a delivery that repeats one is refused. Nothing else
 * refers to a message's words, so taking the rows out removes them from every read. Says which ids
 * it removed: the messages the draft still held.
 */
export function eraseMessages(change: Draft, ids: readonly string[], by: Erased["by"], at: string): string[] {
  const erased = [...new Set(ids)].flatMap((id) => change.get("occurrence", id) ?? []);
  for (const message of erased) {
    change.remove("occurrence", message.id);
    change.put("erased", { id: message.id, route: message.route, by, at });
  }
  return erased.map((message) => message.id);
}

/** Why there's no source by this id: it was withdrawn, or never was. */
function missingSource(reader: SpaceReader, id: string): Failure {
  const [gone] = reader.get("withdrawn", [id]);
  return gone ? fail(404, "withdrawn", withdrawnMessage(gone), gone) : fail(404, "not_found", `No source ${id} in ${reader.name}.`);
}

/** A source by id with all of its text, or why there isn't one. */
export function readSource(from: Readable, id: string): { ok: true; source: SourceView } | Failure {
  const reader = readerFrom(from);
  const [source] = reader.get("source", [id]);
  if (!source) return missingSource(reader, id);
  const project = reader.classify?.(source, exchangeFrom(reader, [id]).get(id) ?? []);
  return { ok: true, source: { ...withText(source, reader.get("text", [id])[0]), ...(project ? { project } : {}) } };
}

/** `erasing`: no one can read it any more, but its text is still in the server's files. Asking again, or a restart, finishes that. `retained`: a copy the host keeps that Secondary can't clear, and for how long. */
export type WithdrawnSource = { ok: true; status: "withdrawn" | "unchanged" | "erasing"; id: string; citedBy: string[]; messages: number; retained?: string };

/** After a withdrawal: clears the text out of storage when `erase`, says `erasing` if that isn't finished, and names what the host retains. */
export function settleErasure<T extends { status: "withdrawn" | "unchanged" | "erasing"; retained?: string }>(store: Store, result: T, erase: boolean): T {
  const settled = erase && !store.finishErasing() ? { ...result, status: "erasing" as const } : result;
  return store.retention ? { ...settled, retained: store.retention } : settled;
}

/**
 * Takes a source back for good. Its link, title, notes, any excerpt of it and the messages about it
 * are deleted in one transaction, so no read after the reply holds them, and then cleared from the
 * files. Only ids stay, which refuse the same link or message later. Entries that cite it keep their
 * words and show up in Review as stale evidence. Only the person who added it, or whose agent did,
 * can do this, or either person in the route that brought it, because nothing brings it back.
 */
export function withdrawSource(store: Store, principal: Principal, space: string, id: string, now: string): WithdrawnSource | Failure {
  if (principal.kind !== "person") return fail(403, "agents_propose", "An agent can't withdraw a source. Its person can.");
  const result = store.changeSpace<WithdrawnSource | Failure>(space, (reader) => {
    const citedBy = reader
      .views(reader.entriesWith([citeTerm(id)]))
      .filter((view) => view.state === "active" && view.current?.evidence.some((e) => e.saveId === id))
      .map((view) => view.id);
    if (reader.get("withdrawn", [id]).length) return { result: { ok: true, status: "unchanged", id, citedBy, messages: 0 } };
    const [source] = reader.get("source", [id]);
    if (!source) return { result: fail(404, "not_found", `No source ${id} in ${space}.`) };
    const owner = source.addedBy.kind === "person" ? source.addedBy.id : source.addedBy.for;
    const [route] = source.route ? reader.get("route", [source.route]) : [];
    const viaRoute = route?.participants.includes(principal.person) ?? false;
    if (owner !== principal.person && !viaRoute) return { result: fail(403, "not_yours", `Only ${owner ?? "the person who added it"} can withdraw this source.`) };
    const change = draft(reader);
    const erased = withdrawSources(change, [id], principal.author, now);
    return { write: change.change(), result: { ok: true, status: "withdrawn", id, citedBy, messages: erased.length } };
  }, { actor: actorOf(principal), at: now, removal: { op: "withdraw_source", space, id, by: principal.author, at: now } });
  return result.ok ? settleErasure(store, result, true) : result;
}

/**
 * Removes sources, their texts, the excerpts entries quote from them and the messages about them,
 * and keeps their ids. Only the entries that cite them and the messages about them are read. Says
 * which messages it removed.
 */
export function withdrawSources(change: Draft, ids: readonly string[], by: Withdrawn["by"], at: string): string[] {
  const { reader } = change;
  for (const id of ids) {
    change.remove("source", id);
    if (reader.get("text", [id]).length) change.remove("text", id);
    change.put("withdrawn", { id, by, at });
  }
  for (const id of reader.entriesWith(ids.map(citeTerm))) {
    const entry = change.get("entry", id);
    if (entry && inferenceOf(fold(entry))?.evidence.some(item => ids.includes(item.saveId))) {
      change.remove("entry", id);
      continue;
    }
    const redacted = entry && ids.reduce(redactSource, entry);
    if (redacted && redacted !== entry) change.put("entry", redacted);
  }
  return eraseMessages(change, [...reader.messagesAbout(ids).values()].flat().map((message) => message.id), by, at);
}

export function views(file: SpaceFile): EntryView[] {
  return file.entries.map(fold);
}

/** One entry, folded, without reading the others. */
export function entryView(from: Readable, id: string): EntryView | undefined {
  return readerFrom(from).views([id])[0];
}

/** Answer references store ids only. Recheck them against the same reader as the source. */
export function sourceWarning(reader: SpaceReader, source: Source): string | undefined {
  if (!source.notes.length) return;
  return evidenceWarning(source, id => reader.get("source", [id])[0], id => reader.views([id])[0]);
}

export function entrySummary(view: EntryView) {
  const inferred = inferenceOf(view);
  return { id: view.id, kind: view.kind, state: view.state, version: view.version, text: view.current?.text ?? view.pending[0]?.text ?? null,
    cites: (view.current ?? inferred)?.evidence.map(e => e.saveId) ?? [], waiting: view.pending.length,
    ...(inferred ? { inference: inferred.by, proposalId: inferred.proposalId } : {}) };
}

/** Sources as search returns them: each with a snippet of its text around the match, never the whole text. Only these sources' texts are read. */
const listed = (reader: SpaceReader, sources: readonly Source[], query: string) => {
  const pages = new Map(reader.get("text", sources.map((source) => source.id)).map((page) => [page.id, page.text]));
  const exchange = exchangeFrom(reader, sources.map((source) => source.id));
  return sources.map((source) => {
    const page = pages.get(source.id);
    const lines = exchange.get(source.id) ?? [];
    const project = reader.classify?.(source, lines);
    return { ...source, ...(project ? { project } : {}), ...(page === undefined ? {} : { snippet: snippet(page, query) }), exchange: lines };
  });
};

// Fuse a fixed prefix so paging context never changes the order of earlier hits.
function rankedHits(reader: SpaceReader, query: string, vectors: Hit[], kind: Hit["kind"] | null, limit: number, tags: readonly string[] = []) {
  const semantic = kind ? vectors.filter(hit => hit.kind === kind) : vectors;
  if (!semantic.length) return reader.match(query, kind, limit, tags);
  const lexical = reader.match(query, kind, limit < 0 ? -1 : Math.max(100, limit), tags);
  const scores = new Map<string, { hit: Hit; score: number }>();
  for (const list of [lexical.slice(0, 100), semantic]) {
    list.forEach((hit, i) => scores.set(hit.id, { hit, score: (scores.get(hit.id)?.score ?? 0) + 1 / (61 + i) }));
  }
  const top = [...scores.values()].sort((a, b) => b.score - a.score).map(x => x.hit);
  const ranked = [...top, ...lexical.slice(100).filter(hit => !scores.has(hit.id))];
  return limit < 0 ? ranked : ranked.slice(0, limit);
}

function senderQuery(query: string) {
  const text = query.trim().replace(/[?]+$/, "").trim();
  const saved = /^(?:saved:([a-z0-9-]+)(?:\s+(.+))?|what (?:links? )?did ([a-z0-9-]+) save(?: (?:about|on) (.+))?)$/i.exec(text);
  if (saved) return { author: (saved[1] ?? saved[3]!).toLowerCase(), topic: (saved[2] ?? saved[4] ?? "").trim(), saved: true };
  const match = /^(?:what (?:links? )?did ([a-z0-9-]+) send(?: (?:about|on) (.+))?|from:([a-z0-9-]+)(?:\s+(.+))?)$/i.exec(text);
  if (!match) return undefined;
  return { author: (match[1] ?? match[3]!).toLowerCase(), topic: (match[2] ?? match[4] ?? "").trim(), saved: false };
}

/** Await inference before taking the current read. Membership and data can change during the call. */
export async function rankedRead<T>(store: Store, principal: Principal, name: string, at: number | undefined, query: string, run: (reader: SpaceReader) => T): Promise<{ ok: true; value: T } | Failure> {
  const found = spaceFor(store, principal, name);
  if (!found.ok) return found;
  const hosted = store.hosted;
  if (at !== undefined || !hosted?.enabled(name)) {
    const read = readerAt(store, found.file, at);
    return read.ok ? { ok: true, value: run(read.reader) } : read;
  }
  const granted = () => store.access().tokens.some(t => t.id === principal.tokenId && !t.revokedAt && t.person === principal.person && t.spaces.includes(name));
  const denied = () => fail(403, "not_granted", "This token no longer has access.");
  if (!granted()) return denied();
  const topic = senderQuery(query)?.topic ?? query;
  const needle = topic ? await hosted.query(name, topic) : undefined;
  const current = spaceFor(store, principal, name);
  if (!current.ok || !granted()) return denied();
  const reader = readerOf(current.file);
  if (!needle) return { ok: true, value: run(reader) };
  return { ok: true, value: run({
    ...reader,
    semantic: (_, tags) => hosted.candidates(name, needle, tags?.length ? new Set(reader.tagged(tags, -1)) : undefined),
  }) };
}

function contributorMatches(reader: SpaceReader, sender: NonNullable<ReturnType<typeof senderQuery>>, tags: readonly string[], limit = -1): Hit[] {
  const { author, topic } = sender;
  if (!topic) {
    const tagged = tags.length ? new Set(reader.tagged(tags, -1)) : undefined;
    const ids = sender.saved ? reader.savedSources(author, tagged ? -1 : limit) : reader.sentSources(author);
    const sent = tagged ? ids.filter(id => tagged.has(id)) : ids;
    return (limit < 0 ? sent : sent.slice(0, limit)).map(id => ({ kind: "source", id }));
  }
  if (sender.saved && !reader.savedSources(author, 1).length) return [];
  const vectors = reader.semantic?.(topic, tags) ?? [];
  const wanted = new Set(terms(topic));
  const relevant = (text: string) => terms(text).some(term => wanted.has(term));

  // A URL can be shared in unrelated exchanges. A different send's explanation alone is insufficient.
  const inThread = (id: string, lines: Occurrence[]) => {
    const children = new Map<string, Occurrence[]>();
    const thread = lines.filter(m => m.kind === "link" && m.author === author && m.links.length);
    for (const line of lines) {
      if (line.kind === "link" || !line.replyTo) continue;
      const replies = children.get(line.replyTo) ?? [];
      replies.push(line);
      children.set(line.replyTo, replies);
    }
    // Walk only from visible sends. An unsent parent leaves no evidence of its sender.
    for (const parent of thread) for (const reply of children.get(parent.id) ?? []) thread.push(reply);
    if (!thread.length) return false;
    if (thread.length === lines.length || thread.some(m => relevant(m.text))) return true;
    const source = reader.get("source", [id])[0];
    return source && [source.title, source.url, ...source.tags, ...source.notes.map(n => n.text), reader.get("text", [id])[0]?.text ?? ""].some(relevant);
  };

  // Check ranked candidates directly. A context request needs the complete count, a search can stop early.
  const matches: Hit[] = [];
  let allSaved: Set<string> | undefined;
  let checked = 0;
  for (let size = limit < 0 ? -1 : Math.max(64, limit * 4); ; size *= 4) {
    const hits = rankedHits(reader, topic, vectors, "source", size, tags);
    const fresh = hits.slice(checked);
    const ids = fresh.map(hit => hit.id);
    const messages = sender.saved ? undefined : reader.messagesAbout(ids);
    // Inspect short ranked pages directly. On broad queries, switch once to the index.
    if (sender.saved && (size < 0 || size > 512)) allSaved ??= new Set(reader.savedSources(author));
    const bookmarked = sender.saved ? allSaved ?? new Set(reader.get("source", ids)
      .filter(s => savesOf(s).some(({ by }) => by.kind === "person" && by.id === author)).map(s => s.id)) : undefined;
    for (const hit of fresh) {
      if (bookmarked ? bookmarked.has(hit.id) : inThread(hit.id, messages?.get(hit.id) ?? [])) matches.push(hit);
      if (matches.length === limit) return matches;
    }
    if (size < 0 || hits.length < size) return matches;
    checked = hits.length;
  }
}

/**
 * Sources and current knowledge ranked for the query, best match first. `history` holds
 * the past texts that match, labeled, so "did we ever decide this and drop it?" has an answer. The
 * index picks each list; only the records in it are read. With `tags`, only sources with every one of
 * them, and no entries, which have no tags; with tags and no words, those sources, newest first.
 */
export function search(from: Readable, query: string, limit = 20, tags: readonly string[] = []) {
  const reader = readerFrom(from);
  const sender = senderQuery(query);
  if (sender) {
    const ids = contributorMatches(reader, sender, tags, limit).map(hit => hit.id);
    return { sources: listed(reader, reader.get("source", ids), sender.topic), entries: [], history: [] };
  }
  const byTag = tags.length > 0 && !terms(query).length;
  const vectors = byTag ? [] : reader.semantic?.(query, tags) ?? [];
  const sources = listed(reader, reader.get("source", byTag ? reader.tagged(tags, limit) : rankedHits(reader, query, vectors, "source", limit, tags).map((hit) => hit.id)), query);
  if (tags.length) return { sources, entries: [], history: [] };
  const entries = reader.views(rankedHits(reader, query, vectors, "entry", limit).map((hit) => hit.id)).filter((view) => (view.state === "active" && view.current) || inferenceOf(view));
  const history = reader.matchHistory(query, limit).flatMap(({ id, slot }) => {
    const past = reader.views([id]).flatMap(pastTexts)[slot];
    return past ? [past] : [];
  });
  return { sources, entries: entries.map(entrySummary), history };
}


export const CitesSchema = z.array(z.object({ source: z.string(), quote: z.string().trim().min(1).max(2_000).optional() })).max(50).default([]);

/** What a client may send. Who wrote it comes from the token. */
export const WriteRequestSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("record"), kind: KindSchema, text: Text, cites: CitesSchema, targets: z.array(z.string()).optional() }),
  z.object({ type: z.literal("propose"), kind: KindSchema, text: Text, cites: CitesSchema, targets: z.array(z.string()).optional(), revise: RefSchema.optional() }),
  z.object({ type: z.literal("accept"), entryId: z.string(), proposalId: z.string() }),
  z.object({ type: z.literal("reject"), entryId: z.string(), proposalId: z.string(), reason: Text }),
  z.object({ type: z.literal("correct"), entryId: z.string(), base: z.number().int().min(1), text: Text, cites: CitesSchema }),
  z.object({ type: z.literal("retire"), entryId: z.string(), base: z.number().int().min(1), reason: Text.optional() }),
  z.object({ type: z.literal("resolve"), entryId: z.string(), base: z.number().int().min(1), note: Text.optional() }),
]);
export type WriteRequest = z.infer<typeof WriteRequestSchema>;

const versionOf = (source: Source) => sourceVersion({ url: source.url, fileHashes: [], text: null });

function evidenceFor(reader: SpaceReader, cites: z.infer<typeof CitesSchema>): Evidence[] | Failure {
  const evidence: Evidence[] = [];
  for (const cite of cites) {
    const [source] = reader.get("source", [cite.source]);
    const [gone] = reader.get("withdrawn", [cite.source]);
    if (gone) return fail(409, "withdrawn", `${withdrawnMessage(gone)} It can't be cited.`, gone);
    if (!source) return fail(400, "unknown_source", `There's no source ${cite.source} in this space. Cite sources by their id from search.`);
    evidence.push({ saveId: source.id, sourceVersion: versionOf(source), ...(cite.quote ? { quote: cite.quote } : {}) });
  }
  return evidence;
}

function toWrite(principal: Principal, space: string, reader: SpaceReader, request: WriteRequest): Write | Failure {
  if (principal.kind === "agent" && request.type !== "propose") {
    return fail(403, "agents_propose", "An agent can propose knowledge and corrections. A person records, accepts, corrects and retires.");
  }
  if (principal.kind === "person" && request.type === "propose") {
    return fail(400, "people_record", "A person records or corrects knowledge directly; proposals come from agents.");
  }
  const by = principal.author;
  switch (request.type) {
    case "record":
    case "propose": {
      const evidence = evidenceFor(reader, request.cites);
      if (!Array.isArray(evidence)) return evidence;
      const base = { space, kind: request.kind, text: request.text, evidence, ...(request.targets ? { targets: request.targets } : {}) };
      if (request.type === "record" && by.kind === "person") return { type: "record", by, ...base };
      if (request.type === "propose" && by.kind === "agent") return { type: "propose", by, ...base, ...(request.revise ? { revise: request.revise } : {}) };
      return fail(400, "invalid", "This write doesn't fit this token.");
    }
    case "correct": {
      const evidence = evidenceFor(reader, request.cites);
      if (!Array.isArray(evidence)) return evidence;
      if (by.kind !== "person") return fail(403, "agents_propose", "Only a person corrects.");
      return { type: "correct", by, entryId: request.entryId, base: request.base, text: request.text, evidence };
    }
    default:
      if (by.kind !== "person") return fail(403, "agents_propose", "Only a person can do this.");
      return { ...request, by };
  }
}

const REFUSAL_STATUS: Record<Refusal["code"], Failure["status"]> = {
  invalid: 400,
  not_found: 404,
  stale_base: 409,
  already_current: 409,
  already_rejected: 409,
  already_superseded: 409,
  already_retired: 409,
};

const newId = (prefix: "k" | "p") => `${prefix}-${randomBytes(6).toString("hex")}`;

export type Written = { ok: true } & Omit<Done, "changed">;

/**
 * The entries a write can depend on (`writeNeeds`), found through the index, and the entries they
 * name. `applyWrite` decides on these alone as it would on every entry in the space.
 */
function entriesFor(reader: ChangeReader, input: Write): EntryFile[] {
  const needs = writeNeeds(input);
  const ids = new Set([...needs.ids, ...reader.entriesWith(needs.terms), ...(needs.similar ? reader.entriesSharing(needs.similar.terms, needs.similar.atLeast) : [])]);
  const found = reader.get("entry", [...ids]);
  const named = [...new Set(found.flatMap(entryRefs))].filter((id) => !ids.has(id));
  return [...found, ...reader.get("entry", named)];
}

export function write(store: Store, principal: Principal, space: string, request: WriteRequest, now: string): Written | Failure {
  return store.changeSpace<Written | Failure>(space, (reader) => {
    const input = toWrite(principal, space, reader, request);
    if ("ok" in input) return { result: input };
    const outcome = applyWrite(entriesFor(reader, input), input, { now, newId, memory: input.type === "propose" ? store.memoryMode(space) : undefined });
    if (!outcome.ok) {
      const { ok: _ok, ...refusal } = outcome;
      const message = refusal.code === "stale_base" ? `Entry ${refusal.entryId} is at version ${refusal.current} now, not ${refusal.base}. Read it again and write from version ${refusal.current}.` : "message" in refusal ? refusal.message : refusal.code;
      return { result: fail(REFUSAL_STATUS[refusal.code], refusal.code, message, refusal) };
    }
    const { ok: _ok, changed, ...done } = outcome;
    return { write: { put: { entry: changed } }, result: { ok: true, ...done } };
  }, { actor: actorOf(principal), at: now });
}

export function review(file: SpaceFile, entries = views(file)) {
  const cited = new Set(entries.flatMap(view => view.state === "active" ? view.current?.evidence.map(e => e.saveId) ?? [] : []));
  const states = new Map<string, SourceState>();
  for (const source of readerOf(file).get("source", [...cited])) {
    states.set(source.id, { saveId: source.id, present: true, inSpace: true, sourceVersion: versionOf(source) });
  }
  return reviewInbox(entries, states);
}

export const ContextRequestSchema = z.object({ task: z.string().trim().min(1).max(2_000), budget: z.number().int().min(50).max(200_000), at: z.number().int().min(1).optional(), partialRequired: z.boolean().optional() });

/** How many ranked matches context reads at first. A page more is read, four times larger, only when the budget hasn't been filled by then. */
const CONTEXT_PAGE = 64;

/**
 * Context for a task. Required knowledge comes first and is never dropped quietly. Other entries
 * and sources follow, best match to the task first, by the same ranking as search, less words most
 * of the index has (`focus`). Items are read in rank order only until the budget is full and
 * `OMITTED_LISTED` of them didn't fit; everything ranked after that is counted as `over_budget`
 * without being read. Anything outside both ranked lists is `no_match`. `omitted` lists at
 * most `OMITTED_LISTED` items, those that didn't fit first, in rank order; `omittedCount` has how
 * many of each there were.
 */
export function context(from: Readable, input: Omit<z.infer<typeof ContextRequestSchema>, "at">) {
  const reader = readerFrom(from);
  const space = prepared.get(reader) ?? prepare(reader);
  const sender = senderQuery(input.task);
  let task = input.task;
  const matched = new Set<string>();
  let vectors: Hit[] = [];
  let complete = false;
  function* ranked(): Generator<ContextItem> {
    if (sender) {
      const hits = contributorMatches(reader, sender, []);
      for (const hit of hits) matched.add(hit.id);
      complete = true;
      for (let i = 0; i < hits.length; i += CONTEXT_PAGE) yield* space.items(hits.slice(i, i + CONTEXT_PAGE));
      return;
    }
    task = reader.focus(input.task);
    vectors = reader.semantic?.(input.task) ?? [];
    for (let page = CONTEXT_PAGE; ; page *= 4) {
      const hits = rankedHits(reader, task, vectors, null, page);
      const fresh = hits.filter((hit) => !matched.has(hit.id));
      for (const hit of fresh) matched.add(hit.id);
      yield* space.items(fresh.filter((hit) => hit.kind === "source" || !space.isRequired.has(hit.id)));
      if (hits.length < page) {
        complete = true;
        // Follow one citation hop after direct matches. A sender-filtered query returns
        // above, so expansion never adds a link somebody else sent to that result.
        const top = hits.filter(hit => hit.kind === "entry").slice(0, 3);
        if (top.length) {
          const cited = reader.views(top.map(hit => hit.id)).flatMap(e => e.current?.evidence.map(c => c.saveId) ?? []);
          const ids = [...new Set(cited)].filter(id => !matched.has(id)).slice(0, 6);
          const sources = reader.get("source", ids).filter(source => !sourceWarning(reader, source));
          for (const s of sources) matched.add(s.id);
          yield* space.items(sources.map(s => ({ kind: "source", id: s.id })));
        }
        return;
      }
    }
  }

  const selection = selectContext({ budget: input.budget, required: space.required, optional: ranked(), listed: OMITTED_LISTED });
  if (selection.status !== "ok") {
    const partial = input.partialRequired ? fitRequired(space, selection.required, input.budget) : undefined;
    return { ...selection, estimated: true, ...(partial ? { partial } : {}) };
  }

  const required = [...space.isRequired];
  const matching = complete ? [...matched].filter((id) => !space.isRequired.has(id)).length : reader.matchCount(task, [...required, ...vectors.map(hit => hit.id)]) + vectors.filter(hit => !space.isRequired.has(hit.id)).length;
  const optional = selection.included.length - space.required.length;
  const omittedCount = { over_budget: matching - optional, no_match: reader.activeCount() - required.length + reader.count("source") - matching };
  const room = OMITTED_LISTED - selection.omitted.length;
  /** Fewer than the list holds didn't fit only when every match was read, so `matched` is all of them. */
  const noMatch = room > 0 && omittedCount.no_match > 0 ? unmatched(reader, space.isRequired, matched, room) : [];

  const cited = new Set<string>();
  for (const item of selection.included) {
    if (item.ref.startsWith("s-")) cited.add(item.ref);
    for (const found of item.text.matchAll(/\bs-[0-9a-f]{12}\b/g)) cited.add(found[0]);
  }
  const citations = reader.get("source", [...cited].sort()).map((source) => ({ id: source.id, url: source.url, title: source.title }));
  return { ...selection, estimated: true, omitted: [...selection.omitted, ...noMatch], omittedCount, citations };
}

/** The first `count` active entries (by id) and then sources (oldest first) that context didn't match. Only as many ids are read as could be needed. */
function unmatched(reader: SpaceReader, required: ReadonlySet<string>, matched: ReadonlySet<string>, count: number): { ref: string; reason: "no_match" }[] {
  const entries = reader
    .activeEntries({ limit: count + required.size + matched.size })
    .filter((entry) => !required.has(entry.id) && !matched.has(entry.id))
    .slice(0, count)
    .map((entry) => `${entry.id}@${entry.version}`);
  const sources = entries.length < count ? reader.sourceIds(count - entries.length + matched.size).filter((id) => !matched.has(id)) : [];
  return [...entries, ...sources].slice(0, count).map((ref) => ({ ref, reason: "no_match" }));
}

/**
 * What context needs that doesn't depend on the task: the binding entries, and each candidate as the
 * agent reads it, with its size. Kept with the reader, so for as long as the space doesn't change.
 */
type Prepared = { required: ContextItem[]; requiredViews: EntryView[]; isRequired: ReadonlySet<string>; items: (hits: readonly Hit[]) => ContextItem[] };
const prepared = new WeakMap<SpaceReader, Prepared>();

/** A prompt hook can't negotiate a larger budget. Keep each objection and its active targets together. */
function fitRequired(space: Prepared, sizes: { ref: string; tokens: number }[], budget: number) {
  const positions = new Map(space.requiredViews.map((view, i) => [view.id, i]));
  const related = sizes.map(() => new Set<number>());
  for (const [i, view] of space.requiredViews.entries()) {
    if (view.kind !== "objection") continue;
    for (const id of view.targets) {
      const other = positions.get(id);
      if (other === undefined) continue;
      related[i]!.add(other);
      related[other]!.add(i);
    }
  }
  const visited = new Set<number>();
  const kept = new Set<number>();
  let usedTokens = 0;
  for (const i of sizes.keys()) {
    if (visited.has(i)) continue;
    const group = new Set([i]);
    let cost = 0;
    for (const index of group) {
      visited.add(index);
      cost += sizes[index]!.tokens;
      for (const other of related[index]!) group.add(other);
    }
    if (usedTokens + cost > budget) continue;
    usedTokens += cost;
    for (const index of group) kept.add(index);
  }
  const included = sizes.flatMap((item, i) => kept.has(i) ? [{ ...item, text: space.required[i]!.text, required: true }] : []);
  const omitted = sizes.filter((_, i) => !kept.has(i)).map(item => ({ ...item, reason: "over_budget" as const }));
  return { usedTokens, included, omitted };
}

function prepare(reader: SpaceReader): Prepared {
  /** Binding knowledge, read on its own: active decisions, constraints and objections, and what the objections dispute. */
  const binding = reader.views(reader.activeEntries({ kinds: REQUIRED_KINDS }).map((entry) => entry.id));
  const disputes = contested(binding);
  const disputed = reader.views([...disputes.keys()].filter((id) => !binding.some((view) => view.id === id)));
  const requiredViews = requiredEntries([...binding, ...disputed]);

  const entryItems = (views: readonly EntryView[]): ContextItem[] => {
    const ids = new Set(views.flatMap(view => (view.current ?? inferenceOf(view))?.evidence.map(e => e.saveId) ?? []));
    const present = new Map(reader.get("source", [...ids]).map(source => [source.id, sourceWarning(reader, source)]));
    return views.map(view => {
      const warnings = changedReferences(view.current?.text ?? "", id => reader.views([id])[0]);
      const suffix = warnings.length ? ` [review dependencies: ${warnings.join(", ")}]` : "";
      return item(`${view.id}@${view.version}`, entryText(view, present, disputes) + suffix);
    });
  };
  const memo = new Map<string, ContextItem>();
  const key = (hit: Hit) => `${hit.kind} ${hit.id}`;
  const made: Prepared = {
    required: entryItems(requiredViews),
    requiredViews,
    isRequired: new Set(requiredViews.map((view) => view.id)),
    items(hits) {
      const missing = hits.filter((hit) => !memo.has(key(hit)));
      const views = reader.views(missing.flatMap((hit) => (hit.kind === "entry" ? [hit.id] : [])));
      entryItems(views).forEach((made, n) => memo.set(`entry ${views[n]?.id}`, made));
      const sources = reader.get("source", missing.flatMap((hit) => (hit.kind === "source" ? [hit.id] : [])));
      const exchange = exchangeFrom(reader, sources.map((source) => source.id));
      for (const source of sources) {
        const lines = exchange.get(source.id) ?? [];
        memo.set(`source ${source.id}`, item(source.id, sourceText(source, lines, reader.classify?.(source, lines), sourceWarning(reader, source))));
      }
      return hits.flatMap((hit) => memo.get(key(hit)) ?? []);
    },
  };
  prepared.set(reader, made);
  return made;
}

const item = (ref: string, text: string): ContextItem => ({ ref, text, tokens: estimateTokens(text) });

function entryText(view: EntryView, present: ReadonlyMap<string, string | undefined>, disputes: ReadonlyMap<string, string[]>): string {
  const inferred = inferenceOf(view);
  const cited = (view.current ?? inferred)?.evidence.map((e) => e.saveId) ?? [];
  const cites = cited.filter((id) => present.has(id));
  const gone = cited.filter((id) => !present.has(id));
  const disputed = disputes.get(view.id);
  const backers = view.current?.backers.flatMap((by) => (by.kind === "person" ? [by.id] : [])) ?? [];
  return [
    inferred?.by.kind === "agent" ? `[unconfirmed inference by ${inferred.by.name} for ${inferred.by.for ?? "unknown"}] ` : "",
    `${view.kind} ${view.id}@${view.version}: ${view.current?.text ?? inferred?.text ?? ""}`,
    cites.length ? ` (cites ${cites.join(", ")})` : "",
    ...cites.filter(id => present.get(id)).map(id => ` [review ${id}: ${present.get(id)}]`),
    gone.length ? ` [${gone.length === cited.length ? "its evidence was" : "some of its evidence was"} withdrawn]` : "",
    backers.length ? ` (also backed by ${backers.join(", ")})` : "",
    disputed ? ` [disputed by ${disputed.join(", ")}]` : "",
  ].join("");
}

/** A source's page text stays out of context, which never reads it; `read_source` has it. */
function sourceText(source: Source, exchange: readonly ExchangeLine[], project?: string, warning?: string): string {
  const saves = savesOf(source);
  return [
    `source ${source.id}: ${source.title} <${source.url}>`,
    ...(source.discussion ? [source.discussion === "question" ? `  question: ${sourceState(source).answer && !warning ? "answered" : "open"}` : "  handoff (unconfirmed progress report)"] : []),
    ...(warning ? [`  review: ${warning}`] : []),
    ...(source.discussion && source.addedBy.kind === "person" ? [`  by ${source.addedBy.id}`] : []),
    ...(source.discussion && source.addedBy.kind === "agent" ? [`  added by agent ${source.addedBy.name}${source.addedBy.for ? ` for ${source.addedBy.for}` : ""}`] : []),
    ...saves.flatMap(({ by, via, at }) => {
      if (saves.length === 1 && via === "direct" && by.kind === "person" && source.notes.some(n => n.by.kind === "person" && n.by.id === by.id && n.at === at)) return [];
      const author = by.kind === "person" ? by.id : `agent ${by.name}${by.for ? ` for ${by.for}` : ""}`;
      return `  ${by.kind === "agent" ? "added" : "saved"} by ${author}${via === "direct" ? "" : " via " + via}${saves.length > 1 ? " at " + at : ""}`;
    }),
    ...(project ? [`  inferred project: ${project}`] : []),
    ...(source.tags.length ? [`  tags: ${source.tags.join(", ")}`] : []),
    ...source.notes.map((n) => `  ${n.event ? "history" : n.reportedVia ? "report via " + n.reportedVia : "note"} by ${n.by.kind === "person" ? n.by.id : `agent ${n.by.name}${n.by.for ? " for " + n.by.for : ""}`}: ${n.text}`),
    ...exchange.map((m) => `  message ${m.id} (${m.kind}${m.replyTo ? ` to ${m.replyTo}` : ""}) from ${m.author || "unknown"} at ${m.at}${m.submittedBy && m.submittedBy !== m.author ? ` (imported by ${m.submittedBy})` : ""}: ${m.text}`),
  ].join("\n");
}
