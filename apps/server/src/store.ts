// The server's records: every space's sources and entries, what was withdrawn, and people and
// tokens, in one SQLite database, with a search index beside them (`space-index.ts`). Each change is
// one transaction, committed before the caller gets its result, so a crash keeps every acknowledged
// write and never half of one. The calls are synchronous and hold no `await`, so changes run one at a
// time without a lock of their own. The database comes from a driver: `sqlite-node.ts` opens
// `spaces.db` with node:sqlite. Nothing here imports a runtime's modules, so the same store runs
// wherever a driver does; only `readerOf` on a space built outside any store reaches for node:sqlite.
import { AttachmentsSchema, AuthorSchema, Discussion, NoteEvent, SourceId, type EntryFile, EntryFileSchema, type EntryView, EventIdSchema, fold, MAX_TAGS, type MemoryMode, MemoryModeSchema, ModeSchema, PersonIdSchema, RouteIdSchema, SharedKindSchema, TagSchema } from "@secondary/knowledge";
import { z } from "zod";
import type { Classifier } from "./projects";
import type { HostedIndex } from "./hosted";
import type { SemanticIndex } from "./semantic";
import { memoryDriver } from "./memory-driver";
import { TraceId, traceStore, Vault } from "./traces";
import { pinnedReader } from "./pin";
import { activeCount, activeEntries, type Hit, INDEXERS, indexExists, lookedUp, lookedUpMany, match, matchCount, matchHistory, mergeIndex, messagesAbout, numberField, rebuildIndex, routed, tagCounts, tagged, termRows, terms, textField, unindex, withoutCommon } from "./space-index";

export const SPACE_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const SpaceTitle = z.string().trim().min(1).max(64).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u);

/** The most characters of a page's text a source keeps. */
export const MAX_TEXT = 32_000;

export const SourceSchema = z.object({
  id: SourceId,
  discussion: Discussion.optional(),
  url: z.string().url(),
  title: z.string(),
  addedBy: AuthorSchema,
  at: z.iso.datetime(),
  /** First save per author and capture method. Conversation sends live in occurrences. */
  saves: z.array(z.object({ by: AuthorSchema, at: z.iso.datetime(), via: z.string().min(1).max(40) })).optional(),
  notes: z.array(z.object({ by: AuthorSchema, at: z.iso.datetime(), text: z.string(), event: NoteEvent.optional(), reportedVia: z.string().max(40).optional() })),
  /** The route that brought it in, when a conversation did. Either person in that route can withdraw it. */
  route: RouteIdSchema.optional(),
  /** Current, not history: a pinned read shows them as they are now. Rows from before layout 5 have none. */
  tags: z.array(TagSchema).max(MAX_TAGS).default([]),
});
export type Source = z.infer<typeof SourceSchema>;

/**
 * A source's page text, as someone gave it, once: it's never replaced. It's a record of its own, with
 * the source's id, so the many reads that need a source's link, title, notes and tags never load up to
 * 32,000 characters with it. Withdrawing the source removes it.
 */
export const SourceTextSchema = z.object({ id: SourceSchema.shape.id, text: z.string().min(1).max(MAX_TEXT), by: AuthorSchema, at: z.iso.datetime() });
export type SourceText = z.infer<typeof SourceTextSchema>;

/** What's left of a withdrawn source: its id, a hash of its link, so the link can't be added again. */
export const WithdrawnSchema = z.object({ id: SourceSchema.shape.id, by: AuthorSchema, at: z.iso.datetime() });
export type Withdrawn = z.infer<typeof WithdrawnSchema>;

/**
 * A standing agreement to share one conversation into this space. It's active only while both people
 * have consented to its current version and the space's audience is the one they saw. `activeSince`
 * is when that last became true: nothing sent before it is accepted, so turning a route on, or back on
 * after a pause, never shares what was said meanwhile.
 */
export const RouteSchema = z.object({
  id: RouteIdSchema,
  channel: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  label: z.string().max(200),
  participants: z.array(PersonIdSchema).length(2),
  publisher: PersonIdSchema,
  mode: ModeSchema,
  explainWithinSeconds: z.number().int().min(0).max(600),
  version: z.number().int().min(1),
  audience: z.array(PersonIdSchema),
  consents: z.record(z.string(), z.number().int().min(1)),
  createdAt: z.iso.datetime(),
  activeSince: z.iso.datetime().optional(),
  stopped: z.object({ by: PersonIdSchema, at: z.iso.datetime() }).optional(),
});
export type Route = z.infer<typeof RouteSchema>;

/** One shared message, kept apart from any decision a person later records. `author` sent it; `submittedBy` delivered it. */
export const OccurrenceSchema = z.object({
  id: EventIdSchema,
  route: RouteIdSchema,
  kind: SharedKindSchema,
  thread: EventIdSchema.optional(),
  attachments: AttachmentsSchema.optional(),
  author: PersonIdSchema,
  submittedBy: PersonIdSchema,
  at: z.iso.datetime({ offset: true }),
  receivedAt: z.iso.datetime(),
  text: z.string().max(4_000),
  links: z.array(z.string()),
  /** The sources it's about: its own links, or for a reply or explanation, those of the message it answers. */
  sources: z.array(SourceSchema.shape.id),
  replyTo: EventIdSchema.optional(),
  revision: z.number().int().min(0),
});
export type Occurrence = z.infer<typeof OccurrenceSchema>;

/** What's left of a withdrawn message: its id, so delivering it again is refused. */
export const ErasedSchema = z.object({ id: EventIdSchema, route: RouteIdSchema, by: AuthorSchema, at: z.iso.datetime() });
export type Erased = z.infer<typeof ErasedSchema>;

export const SpaceFileSchema = z.object({
  name: z.string().regex(SPACE_NAME),
  sources: z.array(SourceSchema),
  entries: z.array(EntryFileSchema),
  withdrawn: z.array(WithdrawnSchema),
  routes: z.array(RouteSchema).default([]),
  occurrences: z.array(OccurrenceSchema).default([]),
  erased: z.array(ErasedSchema).default([]),
  texts: z.array(SourceTextSchema).default([]),
});
export type SpaceFile = z.output<typeof SpaceFileSchema>;

export const TokenRecordSchema = z.object({
  id: z.string().regex(/^t-[0-9a-f]{12}$/),
  /** SHA-256 of the token. The token itself is shown once, when it's issued. */
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  kind: z.enum(["person", "agent"]),
  person: z.string(),
  agent: z.string().optional(),
  spaces: z.array(z.string()),
  createdAt: z.iso.datetime(),
  revokedAt: z.iso.datetime().optional(),
  /** A person token that may create spaces and invite people to the spaces it lists. */
  owner: z.boolean().optional(),
});
export type TokenRecord = z.infer<typeof TokenRecordSchema>;

const PersonSchema = z.object({
  id: z.string(), name: z.string(),
  viewerIn: z.array(z.string().regex(SPACE_NAME)).optional(),
  privateSpaces: z.array(z.string().regex(SPACE_NAME)).optional(),
});

/** A one-time invite. Only the hash of its code is kept. It's deleted when it's used, so it works once. */
export const InviteRecordSchema = z.object({
  id: z.string().regex(/^i-[0-9a-f]{12}$/),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  person: z.object({ id: PersonIdSchema, name: z.string() }),
  spaces: z.array(z.string()).min(1),
  /** The owner who made it. */
  by: PersonIdSchema,
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});
export type InviteRecord = z.infer<typeof InviteRecordSchema>;

export const AccessFileSchema = z.object({
  people: z.array(PersonSchema),
  tokens: z.array(TokenRecordSchema),
  invites: z.array(InviteRecordSchema).default([]),
});
export type AccessFile = z.infer<typeof AccessFileSchema>;

/**
 * A line of the ledger: one removal that can't be undone, by id only. A withdrawn source can't be
 * added again, a withdrawn message is refused if it's delivered again, a stopped route stays stopped
 * and a revoked token stays revoked. So replaying the ledger over an older copy of the database
 * changes only what that copy is missing, and replaying it twice changes nothing.
 */
export const LedgerLineSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("remove_trace"), person: PersonIdSchema, vault: Vault, id: TraceId, at: z.iso.datetime() }),
  z.object({ op: z.literal("withdraw_source"), space: z.string(), id: SourceSchema.shape.id, by: AuthorSchema, at: z.iso.datetime() }),
  z.object({ op: z.literal("withdraw_message"), space: z.string(), id: EventIdSchema, route: RouteIdSchema.optional(), by: AuthorSchema, at: z.iso.datetime() }),
  z.object({ op: z.literal("withdraw_route"), space: z.string(), id: RouteIdSchema, by: PersonIdSchema, at: z.iso.datetime() }),
  z.object({ op: z.literal("stop_route"), space: z.string(), id: RouteIdSchema, by: PersonIdSchema, at: z.iso.datetime() }),
  z.object({ op: z.literal("revoke"), id: TokenRecordSchema.shape.id, at: z.iso.datetime() }),
  z.object({ op: z.literal("use_invite"), id: InviteRecordSchema.shape.id, at: z.iso.datetime() }),
]);
export type LedgerLine = z.infer<typeof LedgerLineSchema>;

type Person = z.infer<typeof PersonSchema>;

/** Who made a change, as the log names them: a person, an agent and the person it acts for, or the operator. */
export const ActorSchema = z.string().regex(/^(?:admin|person:[a-z0-9][a-z0-9-]{0,39}|agent:[^@\s]{1,100}@[a-z0-9][a-z0-9-]{0,39})$/);
export type Actor = z.infer<typeof ActorSchema>;

/** One line of a space's change log: which record changed, how, when and by whom. Never what it says. */
export type Change = { seq: number; at: string; actor: Actor; op: "put" | "remove"; kind: string; id: string };

/** Who and when, for the log lines of one change. `at` defaults to the store's clock. */
export type ChangeInfo = { actor: Actor; at?: string; removal?: LedgerLine };

/** Each kind of row and what it holds. */
export type Rows = { source: Source; entry: EntryFile; withdrawn: Withdrawn; route: Route; occurrence: Occurrence; erased: Erased; text: SourceText; person: Person; token: TokenRecord; invite: InviteRecord };
type Kind = keyof Rows;
export type SpaceKind = Exclude<Kind, "person" | "token" | "invite">;
const KindSchema = z.enum(["source", "entry", "withdrawn", "route", "occurrence", "erased", "text", "person", "token", "invite"]);

/** What each row must be. Rows go through it on the way in, because one row that can't be read back would stop its whole space from loading. */
const ROW: { [K in Kind]: z.ZodType<Rows[K]> } = { source: SourceSchema, entry: EntryFileSchema, withdrawn: WithdrawnSchema, route: RouteSchema, occurrence: OccurrenceSchema, erased: ErasedSchema, text: SourceTextSchema, person: PersonSchema, token: TokenRecordSchema, invite: InviteRecordSchema };

/**
 * A row read back. Every row went through `ROW` when this store wrote it, and opening a database of
 * an older layout checks every row once (`recheck`), so reads skip the second check. Parsing a whole
 * space with zod on each cold read is what made a first search slow.
 */
const trusted = <K extends Kind>(_kind: K, body: string): Rows[K] => JSON.parse(body) as Rows[K];

/** What each searched kind adds to the index. */
const INDEXED: { [K in Kind]?: (driver: SqlDriver, space: string, seq: number, item: Rows[K]) => void } = INDEXERS;

/**
 * The layout this code reads and writes. 1 had sources, entries and withdrawals; 2 added routes and
 * shared messages, as new kinds of rows; 3 added the search index and the tables derived from records
 * (`space-index.ts`), and checked every older row, so rows are read back without parsing them again;
 * 4 added the change log, which starts empty: changes made before it aren't in it; 5 added sources'
 * tags, and their texts as rows of their own, to the records and the index; 6 added what each search
 * row finds and what writes look records up by to the derived tables. 7 distinguishes pending
 * inferences and attributed reports. 8 protects message threads and attachment metadata on edit.
 * 9 protects save credits from older writers.
 */
export const SCHEMA_VERSION = 9;
/** The first layout with the search index and rows checked on the way in. */
const INDEXED_LAYOUT = 3;
/** The first layout whose sources always have tags. */
const TAGGED_LAYOUT = 5;
/** The first layout whose derived tables this code reads all of. */
const LOOKUP_LAYOUT = 6;

/** People and tokens belong to the server, not a space. No space can have this name. */
const SERVER = "";

export type SqlValue = string | number | Uint8Array | null;

/**
 * What the store needs from a SQLite database. `sqlite-node.ts` gives one for a file opened with
 * node:sqlite. Every call is synchronous, so a change runs from start to finish with nothing else in
 * between.
 */
export interface SqlDriver {
  /** Where the data is, for messages. */
  readonly label: string;
  /** A copy of deleted rows the host keeps that no erasing here reaches, when there is one. */
  readonly retention?: string;
  all(sql: string, ...params: SqlValue[]): unknown[];
  /** Runs a statement and says how many rows it changed. */
  run(sql: string, ...params: SqlValue[]): number;
  /** Runs `change` as one transaction, all of it or none, starting from the latest committed state. */
  transaction<T>(change: () => T): T;
  /** Moves whenever another connection commits, so cached spaces are read again. */
  dataVersion(): unknown;
  /** The layout number stored with the data. */
  layout(): number;
  setLayout(version: number): void;
  /** Called inside a change that deleted rows, so storage is cleared of them later. */
  markErasure(): void;
  /** Clears deleted text out of storage. True when none is left. */
  finishErasing(): boolean;
  backup(path: string): Promise<number>;
  integrityCheck(): string[];
  close(): void;
}

/**
 * Reads of one space that load only what they ask for, cached until the space changes. A space from
 * `Store.space` loads each kind of row the first time it's touched; these are for reads that need a
 * few rows of a large space.
 */
export interface SpaceReader {
  classify?: Classifier;
  semantic?: (query: string, tags?: readonly string[]) => Hit[];
  readonly name: string;
  /** Rows of one kind by id, in the order asked, leaving out ids that aren't there. */
  get<K extends SpaceKind>(kind: K, ids: readonly string[]): Rows[K][];
  /** Entries by id, folded. */
  views(ids: readonly string[]): EntryView[];
  /** The shared messages about each source, in no order. */
  messagesAbout(sources: readonly string[]): Map<string, Occurrence[]>;
  /** Sources with an actual link occurrence by this person, newest send first. */
  sentSources(author: string): string[];
  /** Direct saves only. Keep the default bookmark list bounded by its page size. */
  savedSources(author: string, limit?: number): string[];
  /** Sources and active entries that share a word with the query, best first. `limit` -1 is all of them. With `tags`, only sources with all of them. */
  match(query: string, kind: Hit["kind"] | null, limit: number, tags?: readonly string[]): Hit[];
  /** Past entry texts that share a word with the query, best first, as the entry and the index of its past text. */
  matchHistory(query: string, limit: number): { id: string; slot: number }[];
  /** Every source's id, oldest first, or the first `limit` of them. */
  sourceIds(limit?: number): string[];
  /** How many rows of one kind the space holds. */
  count(kind: SpaceKind): number;
  /** Every active entry's id, kind and version, by id, or those of these kinds, or the first `limit`. */
  activeEntries(only?: { kinds?: readonly string[]; limit?: number }): { id: string; kind: string; version: number }[];
  /** How many entries are active. */
  activeCount(): number;
  /** The query without words most of the index has (`withoutCommon`), for ranking many items. Counted now, even on a pinned reader, as bm25 is. */
  focus(query: string): string;
  /** How many sources and active entries `match` would find, leaving out the entries in `except`. */
  matchCount(query: string, except: readonly string[]): number;
  /** Sources with every one of these tags, newest first. Tags are current, even on a pinned reader. */
  tagged(tags: readonly string[], limit: number): string[];
  /** Each tag and how many sources have it, most used first. */
  tagCounts(): { tag: string; count: number }[];
}

/** The sources that messages added, changed or removed between two lists are about. */
function linkedSources(before: readonly Occurrence[], after: readonly Occurrence[]): Set<string> {
  const linked = new Set<string>();
  if (before === after) return linked;
  const old = new Map(before.map((message) => [message.id, message]));
  for (const message of after) {
    const was = old.get(message.id);
    if (was !== message) for (const source of [...message.sources, ...(was?.sources ?? [])]) linked.add(source);
    old.delete(message.id);
  }
  for (const message of old.values()) for (const source of message.sources) linked.add(source);
  return linked;
}

/** A space's current reader as a change gets it: it also finds the records a write can depend on. */
export interface ChangeReader extends SpaceReader {
  topicIds(kind: "question" | "handoff" | "health"): string[];
  /** Entries with any of these lookup terms (`lookupTerms`), oldest first. */
  entriesWith(terms: readonly string[]): string[];
  /** Entries with at least `atLeast` of these lookup terms, oldest first. */
  entriesSharing(terms: readonly string[], atLeast: number): string[];
  /** Sources and messages a route brought in, oldest first. */
  routed(route: string): { kind: "source" | "occurrence"; id: string }[];
}

/** What one change writes: whole records to put, new or replacing the one with the same id, and ids to remove, by kind. */
export type SpaceChange = { put?: { [K in SpaceKind]?: Rows[K][] }; remove?: { [K in SpaceKind]?: string[] } };

/** The order kinds are written in, so a change's log lines come in the same order however it was built. */
const CHANGE_ORDER = ["source", "entry", "withdrawn", "route", "occurrence", "erased", "text"] as const satisfies readonly SpaceKind[];

const readers = new WeakMap<SpaceFile, ChangeReader>();
/** Pinned readers of each space's current reader, so repeated reads at one change share their work. A few per space. */
const pins = new WeakMap<SpaceReader, Map<number, SpaceReader>>();
const PINS_KEPT = 8;

/** `read`'s value, read the first time it's asked for. */
function once<T>(read: () => T): () => T {
  let box: { value: T } | undefined;
  return () => {
    box ??= { value: read() };
    return box.value;
  };
}

/**
 * The reader for a space. A space a store returned has one. Any other, such as one a test builds in
 * memory, is copied into a store in memory first, so it's searched by the same index.
 */
export function readerOf(file: SpaceFile): ChangeReader {
  const known = readers.get(file);
  if (known) return known;
  const detached = makeStore(memoryDriver());
  detached.createSpace(file.name);
  detached.updateSpace(file.name, () => ({ next: file, result: null }), { actor: "admin" });
  const reader = readers.get(file);
  if (!reader) throw new Error(`Space ${file.name} couldn't be indexed.`);
  return reader;
}

export interface Store {
  readonly traces: ReturnType<typeof traceStore>;
  readonly hosted?: HostedIndex;
  readonly semanticState: SemanticIndex["state"] | "off";
  memoryMode(space: string): MemoryMode;
  spaceTitle(space: string): string;
  setSpaceTitle(space: string, title: string, info: ChangeInfo): void;
  setMemoryMode(space: string, mode: MemoryMode, info: ChangeInfo): void;
  /** The driver's `retention`: withdrawn text the host still keeps, and for how long. */
  readonly retention?: string;
  /** Clears withdrawn text out of storage, and says whether it's all gone. */
  finishErasing(): boolean;
  /** The space, or undefined when there's none by that name. Each kind of row is read the first time it's used. */
  space(name: string): SpaceFile | undefined;
  /** Source objects serialized by put, with only their current messages. */
  sourcePage(space: string, after: number, limit: number): { sources: { id: string; json: string }[]; messages: Map<string, Occurrence[]>; next: number | null };
  spaceNames(): string[];
  access(): AccessFile;
  /** `change` gets the current space and returns the next one, or a result that leaves it as it is. After one that deletes, call `finishErasing`: until then the text is out of every read but still in storage. */
  updateSpace<T>(name: string, change: (file: SpaceFile) => { next?: SpaceFile; result: T }, info: ChangeInfo): T;
  /**
   * A change that reads only what it asks the reader for, by id or through the index, and writes only
   * the records in `write`, so no request loads the whole space. A removal of an indexed record
   * clears its words out of the index's pages before it commits; call `finishErasing` after it.
   */
  changeSpace<T>(name: string, change: (reader: ChangeReader) => { write?: SpaceChange; removals?: LedgerLine[]; result: T }, info: ChangeInfo): T;
  createSpace(name: string): boolean;
  /** With `next`, `create` names a space to create in the same transaction. */
  updateAccess<T>(change: (file: AccessFile) => { next?: AccessFile; result: T; create?: string }, removal?: LedgerLine): T;
  /** A complete copy of the database at `path`, taken while requests keep being served. */
  backup(path: string): Promise<number>;
  /** SQLite's own check of every page and index. `["ok"]` when the data is sound. */
  integrityCheck(): string[];
  /** Drops the search index and the other derived tables and fills them again from the records. */
  rebuildIndex(): void;
  /** The space's change log after `since`, oldest first, and the highest number it has (0 for none). */
  log(space: string, since: number, limit: number): { changes: Change[]; last: number };
  /** The space as it was when change `seq` was recorded, or undefined when the space has no such change. */
  pinned(space: string, seq: number): SpaceReader | undefined;
  close(): void;
}

export function listedSpaces(store: Store, grants: string[]) {
  const spaces = grants.filter(id => store.space(id));
  const titles = Object.fromEntries(spaces.map(id => [id, store.spaceTitle(id)] as const).filter(([id, title]) => id !== title));
  return Object.keys(titles).length ? { spaces, titles } : { spaces };
}

/**
 * `journal` gets the ledger line of each removal inside its transaction, before it commits. If it
 * throws, the removal is rolled back, so no removal is acknowledged that the ledger doesn't hold.
 */
export function makeStore(driver: SqlDriver, options: { journal?: (line: LedgerLine) => void; projects?: Map<string, Classifier>; semantic?: SemanticIndex; hosted?: HostedIndex } = {}): Store {
  const found = driver.layout();
  if (found > SCHEMA_VERSION) {
    driver.close();
    throw new Error(`${driver.label} was written by a newer server (layout ${found}; this one reads up to ${SCHEMA_VERSION}). Run that version, or restore a backup.`);
  }
  driver.run("CREATE TABLE IF NOT EXISTS spaces (name TEXT PRIMARY KEY)");
  driver.run("CREATE TABLE IF NOT EXISTS space_titles (space TEXT PRIMARY KEY, title TEXT NOT NULL)");
  driver.run("CREATE TABLE IF NOT EXISTS records (seq INTEGER PRIMARY KEY, space TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, UNIQUE (space, kind, id))");
  driver.run("CREATE INDEX IF NOT EXISTS sources_by_seq ON records(space, seq) WHERE kind = 'source'");
  driver.run(`CREATE INDEX IF NOT EXISTS sent_links ON records(space, json_extract(body, '$.author'), json_extract(body, '$.at') DESC)
    WHERE kind = 'occurrence' AND json_extract(body, '$.kind') = 'link' AND json_array_length(body, '$.links') > 0`);
  /** The change log. Part of the truth, not derived: `rebuildIndex` leaves it alone, and nothing deletes from it. */
  driver.run("CREATE TABLE IF NOT EXISTS changes (seq INTEGER PRIMARY KEY, space TEXT NOT NULL, at TEXT NOT NULL, actor TEXT NOT NULL, op TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL)");
  driver.run("CREATE INDEX IF NOT EXISTS changes_space ON changes (space, seq)");
  driver.run("CREATE INDEX IF NOT EXISTS memory_choices ON changes(space, seq DESC) WHERE kind = 'memory_mode'");

  const index = <K extends Kind>(space: string, kind: K, seq: number, item: Rows[K]) => {
    const indexer = INDEXED[kind];
    if (!indexer) return;
    unindex(driver, seq);
    indexer(driver, space, seq, item);
  };
  const rebuild = () =>
    rebuildIndex(driver, () => {
      for (const row of driver.all("SELECT seq, space, kind, body FROM records WHERE kind IN ('source', 'occurrence', 'entry', 'text')")) {
        const [seq, space, body] = [numberField(row, "seq"), textField(row, "space"), textField(row, "body")];
        const kind = textField(row, "kind");
        if (kind === "source") index(space, "source", seq, trusted("source", body));
        else if (kind === "occurrence") index(space, "occurrence", seq, trusted("occurrence", body));
        else if (kind === "text") index(space, "text", seq, trusted("text", body));
        else index(space, "entry", seq, trusted("entry", body));
      }
    });
  /** Checks every row an older layout wrote, or only those of one kind, and rewrites the ones whose schema has since filled in a default. */
  const recheck = (kind?: Kind) => {
    for (const row of kind ? driver.all("SELECT seq, kind, body FROM records WHERE kind = ?", kind) : driver.all("SELECT seq, kind, body FROM records")) {
      const [seq, body] = [numberField(row, "seq"), textField(row, "body")];
      const parsed = ROW[KindSchema.parse(textField(row, "kind"))].safeParse(JSON.parse(body));
      if (!parsed.success) throw new Error(`${driver.label} has a row that can't be read (seq ${seq}): ${z.prettifyError(parsed.error)}`);
      const canonical = JSON.stringify(parsed.data);
      if (canonical !== body) driver.run("UPDATE records SET body = ? WHERE seq = ?", canonical, seq);
    }
  };
  if (found < SCHEMA_VERSION || !indexExists(driver)) {
    driver.transaction(() => {
      const layout = driver.layout();
      const older = layout < INDEXED_LAYOUT;
      if (older) recheck();
      else if (layout < TAGGED_LAYOUT) recheck("source");
      if (layout < LOOKUP_LAYOUT || !indexExists(driver)) rebuild();
      else if (layout < 9) {
        // Populate only the new lookup. Existing full-text and embedding indexes stay intact.
        driver.run(`INSERT OR IGNORE INTO lookups (seq, space, term)
          SELECT seq, space, 'saved:' || json_extract(body, '$.addedBy.id') FROM records
          WHERE kind = 'source' AND json_extract(body, '$.addedBy.kind') = 'person'
          AND json_extract(body, '$.route') IS NULL AND json_extract(body, '$.discussion') IS NULL`);
      }
      driver.setLayout(SCHEMA_VERSION);
    });
  }

  options.hosted?.start();

  /** Spaces read so far, dropped whenever another connection has committed. */
  const spaces = new Map<string, SpaceFile>();
  let access: AccessFile | null = null;
  let seen: unknown;
  const refresh = () => {
    const version = driver.dataVersion();
    if (version === seen) return;
    seen = version;
    spaces.clear();
    access = null;
  };

  const rowsOf = <K extends Kind>(space: string, kind: K): Rows[K][] =>
    driver.all("SELECT body FROM records WHERE space = ? AND kind = ? ORDER BY seq", space, kind).map((row) => trusted(kind, textField(row, "body")));

  /** A space whose rows of each kind are read the first time they're used. */
  const lazySpace = (name: string): SpaceFile => {
    const [sources, entries, withdrawn, routes, occurrences, erased, texts] = [once(() => rowsOf(name, "source")), once(() => rowsOf(name, "entry")), once(() => rowsOf(name, "withdrawn")), once(() => rowsOf(name, "route")), once(() => rowsOf(name, "occurrence")), once(() => rowsOf(name, "erased")), once(() => rowsOf(name, "text"))];
    return {
      name,
      get sources() {
        return sources();
      },
      get entries() {
        return entries();
      },
      get withdrawn() {
        return withdrawn();
      },
      get routes() {
        return routes();
      },
      get occurrences() {
        return occurrences();
      },
      get erased() {
        return erased();
      },
      get texts() {
        return texts();
      },
    };
  };

  const makeReader = (space: string): ChangeReader => {
    const rows: { [K in SpaceKind]: Map<string, Rows[K]> } = { source: new Map(), entry: new Map(), withdrawn: new Map(), route: new Map(), occurrence: new Map(), erased: new Map(), text: new Map() };
    const cached = <K extends SpaceKind>(kind: K): Map<string, Rows[K]> => rows[kind];
    const folded = new Map<string, EntryView>();
    const about = new Map<string, Occurrence[]>();
    let sourceIds: string[] | undefined;
    let active: { id: string; kind: string; version: number }[] | undefined;
    /** How many rows each term is in, as `focus` asked, and every row: the index changes only with the space. */
    const termCounts = new Map<string, number>();
    let indexRows: number | undefined;
    const counts = new Map<SpaceKind | "active", number>();
    const get = <K extends SpaceKind>(kind: K, ids: readonly string[]): Rows[K][] => {
      const known = cached(kind);
      const missing = ids.filter((id) => !known.has(id));
      if (missing.length) {
        for (const row of driver.all("SELECT id, body FROM records WHERE space = ? AND kind = ? AND id IN (SELECT value FROM json_each(?))", space, kind, JSON.stringify(missing))) {
          known.set(textField(row, "id"), trusted(kind, textField(row, "body")));
        }
      }
      return ids.flatMap((id) => {
        const item = known.get(id);
        return item ? [item] : [];
      });
    };
    return {
      name: space,
      classify: options.projects?.get(space),
      semantic: options.semantic && ((query, tags) => options.semantic!.candidates(space, query, tags?.length ? new Set(tagged(driver, space, tags, -1)) : undefined)),
      get,
      views(ids) {
        get("entry", ids.filter((id) => !folded.has(id))).forEach((entry) => folded.set(entry.id, fold(entry)));
        return ids.flatMap((id) => {
          const view = folded.get(id);
          return view ? [view] : [];
        });
      },
      savedSources(author, limit = -1) {
        return driver.all(`SELECT r.id FROM lookups l JOIN records r ON r.seq = l.seq
          WHERE l.space = ? AND l.term = ? AND r.kind = 'source'
          ORDER BY l.seq DESC LIMIT ?`, space, "saved:" + author, limit).map(row => textField(row, "id"));
      },
      sentSources(author) {
        const rows = driver.all(`SELECT x.source FROM records r JOIN refs x ON x.seq = r.seq
          WHERE r.space = ? AND r.kind = 'occurrence' AND json_extract(r.body, '$.kind') = 'link'
          AND json_array_length(r.body, '$.links') > 0 AND json_extract(r.body, '$.author') = ?
          ORDER BY json_extract(r.body, '$.at') DESC, r.id, x.source`, space, author);
        return [...new Set(rows.map(row => textField(row, "source")))];
      },
      messagesAbout(sources) {
        const wanted = [...new Set(sources)].filter((source) => !about.has(source));
        if (wanted.length) {
          const messages = cached("occurrence");
          for (const source of wanted) about.set(source, []);
          for (const row of messagesAbout(driver, space, wanted)) {
            const message = messages.get(row.id) ?? trusted("occurrence", row.body);
            messages.set(row.id, message);
            about.get(row.source)?.push(message);
          }
        }
        return new Map(sources.map((source) => [source, about.get(source) ?? []]));
      },
      match: (query, kind, limit, tags) => match(driver, space, query, kind, limit, tags),
      matchHistory: (query, limit) => matchHistory(driver, space, query, limit),
      sourceIds(limit) {
        if (limit !== undefined && !sourceIds) return driver.all("SELECT id FROM records WHERE space = ? AND kind = 'source' ORDER BY seq LIMIT ?", space, limit).map((row) => textField(row, "id"));
        sourceIds ??= driver.all("SELECT id FROM records WHERE space = ? AND kind = 'source' ORDER BY seq", space).map((row) => textField(row, "id"));
        return limit === undefined ? sourceIds : sourceIds.slice(0, limit);
      },
      activeEntries(only) {
        if (only && !active) return activeEntries(driver, space, only);
        active ??= activeEntries(driver, space);
        const kinds = only?.kinds;
        return (kinds ? active.filter((entry) => entry.version > 0 && kinds.includes(entry.kind)) : active).slice(0, only?.limit);
      },
      activeCount: () => active?.length ?? counts.get("active") ?? counts.set("active", activeCount(driver, space)).get("active") ?? 0,
      focus(query) {
        const wanted = terms(query).filter((term) => !termCounts.has(term));
        if (wanted.length || indexRows === undefined) {
          const counted = termRows(driver, wanted);
          for (const [term, n] of counted.rows) termCounts.set(term, n);
          indexRows = counted.total;
        }
        return withoutCommon(query, (term) => termCounts.get(term) ?? 0, indexRows);
      },
      matchCount: (query, except) => matchCount(driver, space, query, except),
      count: (kind) => counts.get(kind) ?? counts.set(kind, numberField(driver.all("SELECT count(*) AS n FROM records WHERE space = ? AND kind = ?", space, kind)[0], "n")).get(kind) ?? 0,
      tagged: (tags, limit) => tagged(driver, space, tags, limit),
      tagCounts: () => tagCounts(driver, space),
      entriesWith: (terms) => lookedUp(driver, space, "entry", terms),
      topicIds: kind => lookedUp(driver, space, "source", ["topic:" + kind]).reverse(),
      entriesSharing: (terms, atLeast) => lookedUpMany(driver, space, "entry", terms, atLeast),
      routed: (route) => routed(driver, space, route),
    };
  };

  /** Keeps the space for later reads, with a reader of its own. */
  const keep = (name: string, file: SpaceFile): SpaceFile => {
    readers.set(file, makeReader(name));
    spaces.set(name, file);
    return file;
  };
  const currentSpace = (name: string): SpaceFile | undefined => {
    const known = spaces.get(name);
    if (known || driver.all("SELECT 1 FROM spaces WHERE name = ?", name).length === 0) return known;
    return keep(name, lazySpace(name));
  };
  /** People and tokens are few, and decide who gets in, so they're checked on every read. */
  const currentAccess = (): AccessFile => {
    access ??= AccessFileSchema.parse({ people: rowsOf(SERVER, "person"), tokens: rowsOf(SERVER, "token"), invites: rowsOf(SERVER, "invite") });
    return access;
  };

  /** Writes one item, new or replacing the one with its id, and its rows in the index. */
  const put = <K extends Kind>(space: string, kind: K, item: Rows[K]) => {
    const checked = ROW[kind].parse(item);
    const [row] = driver.all("INSERT INTO records (space, kind, id, body) VALUES (?, ?, ?, ?) ON CONFLICT (space, kind, id) DO UPDATE SET body = excluded.body RETURNING seq", space, kind, item.id, JSON.stringify(checked));
    const seq = numberField(row, "seq");
    index(space, kind, seq, checked);
    if (INDEXED[kind]) {
      options.semantic?.invalidate(seq);
      options.hosted?.change(space, seq);
    }
  };
  /** Deletes one item and its rows in the index, and tells the driver, so the words are cleared from storage later. */
  const remove = (space: string, kind: Kind, id: string) => {
    for (const row of driver.all("DELETE FROM records WHERE space = ? AND kind = ? AND id = ? RETURNING seq", space, kind, id)) {
      if (INDEXED[kind]) {
        unindex(driver, numberField(row, "seq"));
        options.semantic?.invalidate(numberField(row, "seq"));
        options.hosted?.remove(space, numberField(row, "seq"));
      }
    }
    driver.markErasure();
  };
  /**
   * Writes only the items a change replaced, added or left out, and their rows in the index, in the
   * same transaction. `log` gets each put and removal, for a named space's change log. Says whether
   * it deleted a row the index holds.
   */
  const save = <K extends Kind>(space: string, kind: K, before: readonly Rows[K][], after: readonly Rows[K][], log?: (op: Change["op"], kind: K, id: string) => void): boolean => {
    if (before === after) return false;
    const old = new Map(before.map((item) => [item.id, item]));
    for (const item of after) {
      if (old.get(item.id) !== item) {
        put(space, kind, item);
        log?.("put", kind, item.id);
      }
      old.delete(item.id);
    }
    for (const id of old.keys()) {
      remove(space, kind, id);
      log?.("remove", kind, id);
    }
    return old.size > 0 && INDEXED[kind] !== undefined;
  };
  /** Writes one kind of a targeted change: its puts, then its removals. Says whether it deleted a row the index holds. */
  const apply = <K extends SpaceKind>(space: string, kind: K, change: SpaceChange, log: (op: Change["op"], kind: SpaceKind, id: string) => void): boolean => {
    const puts: readonly Rows[K][] = change.put?.[kind] ?? [];
    for (const item of puts) {
      put(space, kind, item);
      log("put", kind, item.id);
    }
    const ids = change.remove?.[kind] ?? [];
    for (const id of ids) {
      remove(space, kind, id);
      log("remove", kind, id);
    }
    return ids.length > 0 && INDEXED[kind] !== undefined;
  };
  /** Writes the log lines of one change: every line of it has the same time and actor. */
  const logger = (space: string, info: ChangeInfo) => {
    const actor = ActorSchema.parse(info.actor);
    const at = info.at ?? new Date().toISOString();
    const logged = new Set<string>();
    const log = (op: Change["op"], kind: SpaceKind | "memory_mode" | "space_title", id: string) => {
      driver.run("INSERT INTO changes (space, at, actor, op, kind, id) VALUES (?, ?, ?, ?, ?, ?)", space, at, actor, op, kind, id);
      if (kind === "source") logged.add(id);
    };
    /** A source is read with the messages about it, so a message that changed changes each source it's about, and a reader of the log redraws them. */
    const heard = (linked: ReadonlySet<string>) => {
      const ids = [...linked].filter((id) => !logged.has(id));
      if (!ids.length) return;
      // Sort the few matched ids. ORDER BY seq would make SQLite scan sources_by_seq instead.
      for (const row of driver.all("SELECT id FROM records WHERE space = ? AND kind = 'source' AND id IN (SELECT value FROM json_each(?)) ORDER BY +seq", space, JSON.stringify(ids))) log("put", "source", textField(row, "id"));
    };
    return { log, heard };
  };
  const transaction = <T>(change: () => T): T =>
    driver.transaction(() => {
      refresh();
      return change();
    });

  driver.finishErasing();

  const memoryMode = (space: string): MemoryMode => {
    const [row] = driver.all("SELECT id FROM changes WHERE space = ? AND kind = 'memory_mode' ORDER BY seq DESC LIMIT 1", space);
    return row ? MemoryModeSchema.parse(textField(row, "id")) : "balanced";
  };
  const spaceTitle = (space: string) => {
    const [row] = driver.all("SELECT title FROM space_titles WHERE space = ?", space);
    return row ? SpaceTitle.parse(textField(row, "title")) : space;
  };
  return {
    ...(driver.retention ? { retention: driver.retention } : {}),
    traces: traceStore(driver, options.journal),
    spaceTitle,
    setSpaceTitle: (space, value, info) => transaction(() => {
      const title = SpaceTitle.parse(value);
      if (title === spaceTitle(space)) return;
      if (title === space) driver.run("DELETE FROM space_titles WHERE space = ?", space);
      else driver.run("INSERT INTO space_titles (space, title) VALUES (?, ?) ON CONFLICT(space) DO UPDATE SET title = excluded.title", space, title);
      logger(space, info).log("put", "space_title", space);
    }),
    memoryMode,
    setMemoryMode: (space, mode, info) => transaction(() => {
      if (memoryMode(space) !== mode) logger(space, info).log("put", "memory_mode", MemoryModeSchema.parse(mode));
    }),
    hosted: options.hosted,
    get semanticState() { return options.semantic?.state ?? "off"; },
    finishErasing: () => driver.finishErasing(),
    space: (name) => {
      refresh();
      return currentSpace(name);
    },
    sourcePage(space, after, limit) {
      const rows = driver.all("SELECT seq, id, body FROM records WHERE space = ? AND kind = 'source' AND seq > ? ORDER BY seq LIMIT ?", space, after, limit + 1);
      const next = rows.length > limit ? numberField(rows[limit - 1], "seq") : null;
      const sources = rows.slice(0, limit).map(row => ({ id: textField(row, "id"), json: textField(row, "body") }));
      const ids = sources.map(source => source.id);
      const current = after === 0 && currentSpace(space);
      if (current) return { sources, messages: readerOf(current).messagesAbout(ids), next };
      // Continuations visit each source once. Only group these messages for the current page.
      const messages = new Map<string, Occurrence[]>();
      for (const row of messagesAbout(driver, space, ids)) {
        const message = trusted("occurrence", row.body);
        const group = messages.get(row.source);
        if (group) group.push(message);
        else messages.set(row.source, [message]);
      }
      return { sources, messages, next };
    },
    spaceNames: () => driver.all("SELECT name FROM spaces ORDER BY name").map((row) => textField(row, "name")),
    access: () => {
      refresh();
      return currentAccess();
    },
    updateSpace(name, change, info) {
      ActorSchema.parse(info.actor);
      const done = transaction(() => {
        const current = currentSpace(name);
        if (!current) throw new Error(`No space named ${name}.`);
        const { next, result } = change(current);
        if (!next) return { result };
        if (info.removal) options.journal?.(info.removal);
        const { log, heard } = logger(name, info);
        const deleted = [
          save(name, "source", current.sources, next.sources, log),
          save(name, "entry", current.entries, next.entries, log),
          save(name, "withdrawn", current.withdrawn, next.withdrawn, log),
          save(name, "route", current.routes, next.routes, log),
          save(name, "occurrence", current.occurrences, next.occurrences, log),
          save(name, "erased", current.erased, next.erased, log),
          save(name, "text", current.texts, next.texts, log),
        ];
        heard(linkedSources(current.occurrences, next.occurrences));
        if (deleted.includes(true)) mergeIndex(driver);
        return { next, result };
      });
      if (done.next) keep(name, done.next);
      return done.result;
    },
    changeSpace(name, change, info) {
      ActorSchema.parse(info.actor);
      const done = transaction(() => {
        const current = currentSpace(name);
        const reader = current && readers.get(current);
        if (!reader) throw new Error(`No space named ${name}.`);
        const { write, result, removals } = change(reader);
        const changed = write !== undefined && CHANGE_ORDER.some((kind) => (write.put?.[kind]?.length ?? 0) + (write.remove?.[kind]?.length ?? 0) > 0);
        if (!write || !changed) return { changed, result };
        if (info.removal) options.journal?.(info.removal);
        if (removals) for (const line of removals) options.journal?.(line);
        const touched = [...(write.put?.occurrence ?? []).map((message) => message.id), ...(write.remove?.occurrence ?? [])];
        const linked = linkedSources(reader.get("occurrence", touched), write.put?.occurrence ?? []);
        const { log, heard } = logger(name, info);
        const deleted = CHANGE_ORDER.map((kind) => apply(name, kind, write, log));
        heard(linked);
        if (deleted.includes(true)) mergeIndex(driver);
        return { changed, result };
      });
      /** The kept space and its reader hold rows from before; the next read starts again from the records. */
      if (done.changed) spaces.delete(name);
      return done.result;
    },
    createSpace: (name) => transaction(() => driver.run("INSERT INTO spaces (name) VALUES (?) ON CONFLICT DO NOTHING", name) > 0),
    updateAccess(change, removal) {
      const done = transaction(() => {
        const current = currentAccess();
        const { next, result, create } = change(current);
        if (next) {
          if (removal) options.journal?.(removal);
          if (create !== undefined) driver.run("INSERT INTO spaces (name) VALUES (?) ON CONFLICT DO NOTHING", z.string().regex(SPACE_NAME).parse(create));
          save(SERVER, "person", current.people, next.people);
          save(SERVER, "token", current.tokens, next.tokens);
          save(SERVER, "invite", current.invites, next.invites);
        }
        return { next, result };
      });
      if (done.next) access = done.next;
      return done.result;
    },
    backup: (path) => driver.backup(path),
    integrityCheck: () => driver.integrityCheck(),
    rebuildIndex() {
      driver.transaction(rebuild);
      options.semantic?.rebuild();
      spaces.clear();
    },
    log(space, since, limit) {
      const changes = driver.all("SELECT seq, at, actor, op, kind, id FROM changes WHERE space = ? AND seq > ? ORDER BY seq LIMIT ?", space, since, limit).map(
        (row): Change => ({ seq: numberField(row, "seq"), at: textField(row, "at"), actor: textField(row, "actor"), op: textField(row, "op") === "remove" ? "remove" : "put", kind: textField(row, "kind"), id: textField(row, "id") }),
      );
      return { changes, last: numberField(driver.all("SELECT coalesce(max(seq), 0) AS last FROM changes WHERE space = ?", space)[0], "last") };
    },
    pinned(space, seq) {
      refresh();
      const file = currentSpace(space);
      const base = file && readers.get(file);
      if (!base) return undefined;
      const known = pins.get(base)?.get(seq);
      if (known) return known;
      const [row] = driver.all("SELECT at FROM changes WHERE seq = ? AND space = ?", seq, space);
      if (!row) return undefined;
      const touched = (kind: SpaceKind) => new Set(driver.all("SELECT DISTINCT id FROM changes WHERE space = ? AND seq > ? AND kind = ?", space, seq, kind).map((found) => textField(found, "id")));
      const reader = pinnedReader(base, textField(row, "at"), touched);
      const kept = pins.get(base) ?? new Map<number, SpaceReader>();
      if (kept.size >= PINS_KEPT) kept.delete(kept.keys().next().value ?? seq);
      pins.set(base, kept.set(seq, reader));
      return reader;
    },
    close: () => { options.semantic?.close(); driver.close(); },
  };
}
