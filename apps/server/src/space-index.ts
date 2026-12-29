// The search index and the tables derived from records, kept in the same database and written in the
// same transaction as each record, so a search never sees a write half done and a withdrawal takes its
// words out of the index when it takes out the record. None of it is the truth: `rebuildIndex` drops it
// and fills it again from the records.
//
//   search_text   FTS5 with a title, a body and a text: one row per source (title; link, notes and
//                 tags), source's page text (text), shared message (body) and active entry (its
//                 current text as the title). rowid = records.seq, so a hit joins its record by
//                 primary key, and a text's record has its source's id.
//   history_text  FTS5, one row per past text of an entry (see `pastTexts`). rowid = seq * SLOTS + n.
//   refs          which sources each shared message is about, so a message's words find its sources.
//   entry_state   each entry's kind, state and version, so binding knowledge loads without the rest.
//   source_tags   each source's tags, so a tag filter, a count or a rename reads only tagged sources.
//   search_items  what each search_text row finds: its source or entry, or for a message, each source
//                 it's about. Small rows, so ranking every match never reads a record's body.
//   lookups       what a write looks records up by (`lookupTerms` in @secondary/knowledge for entries,
//                 and the route that brought a source or message in), so a write reads only those.
//   search_vocab  fts5vocab over search_text: how many rows each term is in.
//
// The FTS tables are contentless: they keep the words' positions, not a second copy of the text.
// Deleting a row of a contentless_delete table only marks it deleted; its words leave the index's
// pages when they're merged, so a change that deletes runs `mergeIndex` before it commits (FTS5's
// secure-delete option doesn't apply to these tables). Text is
// reduced to its `terms` before FTS5 sees it, and so is every query, so both sides stem alike and a
// common word is never indexed. Porter would stem more ("filing" would find "file").
import { type EntryFile, type EntryView, fold, inferenceOf, lookupTerms, normalizeText } from "@secondary/knowledge";
import type { Occurrence, Source, SourceText, SqlDriver } from "./store";

/** Common words are left out of the index and of queries: a query made only of them finds nothing. */
const COMMON = new Set("a am an and are as at be been but by can could did do does for from has have how i if in into is it its me my of on or our should so than that the their then there these they this to was we were what when where which who why will with would you your".split(" "));

/** English endings, so "planting", "planted" and "plants" all match "plant". Both sides go through it, so an odd stem still matches itself. */
function stem(word: string): string {
  let out = word;
  if (out.length > 3 && /[^s]s$/.test(out)) out = out.replace(/ies$/, "y").replace(/s$/, "");
  const cut = /^(.*[aeiouy].*)(?:ing|ed)$/.exec(out)?.[1];
  if (cut && cut.length >= 3) out = cut.replace(/([^aeiouylsz])\1$/, "$1");
  return out.length > 4 ? out.replace(/e$/, "") : out;
}

/** Contractions are common words, but splitting one at its apostrophe would leave a stray "s" or "t" that matches every other one. */
const spelledOut = (text: string) => text.replace(/\p{L}+n['’]t\b/giu, " ").replace(/['’](?:s|re|ve|ll|d|m)\b/giu, " ");

/** The words a text is found by, stemmed, without common words. */
export function terms(text: string): string[] {
  return normalizeText(spelledOut(text))
    .split(" ")
    .filter((word) => word && !COMMON.has(word))
    .map(stem);
}

const indexed = (text: string) => terms(text).join(" ");

/** The most characters of a source's text a search result carries. */
export const SNIPPET = 300;

const escaped = (word: string) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Up to `SNIPPET` characters of `text` from a little before the first word that matches the query,
 * or from its start when none does. The index keeps no text, so this reads the record. A stem is
 * nearly always the start of the words it comes from, so a regular expression finds candidates and
 * only they are stemmed; "ies" became "y", so a stem ending in y also looks for "i".
 */
export function snippet(text: string, query: string): string {
  if (text.length <= SNIPPET) return text;
  const wanted = new Set(terms(query));
  const starts = [...wanted].flatMap((term) => (term.endsWith("y") ? [term, term.slice(0, -1) + "i"] : [term]));
  let at = 0;
  if (starts.length) {
    for (const found of text.matchAll(new RegExp(`(?<![\\p{L}\\p{N}])(?:${starts.map(escaped).join("|")})[\\p{L}\\p{N}]*`, "giu"))) {
      if (terms(found[0]).some((term) => wanted.has(term))) {
        at = found.index;
        break;
      }
    }
  }
  const from = Math.max(0, Math.min(at - 60, text.length - SNIPPET));
  const start = from === 0 ? 0 : (text.slice(from, at).search(/\s/) + 1 || 0) + from;
  const lead = start > 0 ? "…" : "";
  const room = SNIPPET - lead.length;
  const tail = start + room < text.length ? "…" : "";
  return `${lead}${text.slice(start, start + room - tail.length).trim()}${tail}`;
}

/** Below this many rows, scoring every row a query matches costs next to nothing, and in a new space every shared word is in most rows. */
const FEW_ROWS = 64;

/**
 * The query without the words whose terms are in more than half the index's rows, unless that would
 * leave none or the index is small. bm25 gives such a term almost no weight, so it changes no ranking;
 * it only makes most rows match, and every match is scored. `rows` is how many rows a term is in;
 * `total` is every row.
 */
export function withoutCommon(query: string, rows: (term: string) => number, total: number): string {
  if (total < FEW_ROWS) return query;
  const words = normalizeText(spelledOut(query))
    .split(" ")
    .filter((word) => word && !COMMON.has(word));
  const kept = words.filter((word) => rows(stem(word)) * 2 <= total);
  return kept.length && kept.length < words.length ? kept.join(" ") : query;
}

/** The query as FTS5 syntax: any of its terms, each quoted so nothing in it is read as an operator. Null when no term is left. */
export function matchExpression(query: string): string | null {
  const words = [...new Set(terms(query))];
  return words.length ? words.map((word) => `"${word}"`).join(" OR ") : null;
}

/** Past texts per entry the history index can hold. Beyond this many, an entry's newer past texts aren't searchable. */
const SLOTS = 4096;

/** A word of a source's title or an entry's text counts this many times a word in a link, a note or a message. */
const TITLE_WEIGHT = 4;
/** A source's text is long and nobody chose its words, so one of them counts for less than a word of a note. */
const TEXT_WEIGHT = 0.5;

const FTS = "content='', contentless_delete=1, tokenize='unicode61'";
const DERIVED = ["search_text", "history_text", "refs", "entry_state", "source_tags", "search_items", "lookups"];

function createIndex(driver: SqlDriver): void {
  driver.run(`CREATE VIRTUAL TABLE search_text USING fts5(title, body, text, ${FTS})`);
  driver.run(`CREATE VIRTUAL TABLE history_text USING fts5(body, ${FTS})`);
  driver.run("CREATE TABLE refs (seq INTEGER NOT NULL, space TEXT NOT NULL, source TEXT NOT NULL, PRIMARY KEY (seq, source)) WITHOUT ROWID");
  driver.run("CREATE INDEX refs_source ON refs (space, source)");
  driver.run("CREATE TABLE entry_state (seq INTEGER PRIMARY KEY, space TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL, version INTEGER NOT NULL)");
  driver.run("CREATE INDEX entry_state_space ON entry_state (space, state, kind)");
  driver.run("CREATE TABLE source_tags (seq INTEGER NOT NULL, space TEXT NOT NULL, tag TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (seq, tag)) WITHOUT ROWID");
  driver.run("CREATE INDEX source_tags_tag ON source_tags (space, tag, id)");
  driver.run("CREATE TABLE search_items (seq INTEGER NOT NULL, space TEXT NOT NULL, kind TEXT NOT NULL, item TEXT NOT NULL, PRIMARY KEY (seq, item)) WITHOUT ROWID");
  driver.run("CREATE TABLE lookups (seq INTEGER NOT NULL, space TEXT NOT NULL, term TEXT NOT NULL, PRIMARY KEY (seq, term)) WITHOUT ROWID");
  driver.run("CREATE INDEX lookups_term ON lookups (space, term)");
  /** Only an optimization: a runtime without fts5vocab searches every term. */
  try {
    driver.run("CREATE VIRTUAL TABLE search_vocab USING fts5vocab(search_text, row)");
  } catch {
    // Left out; `termRows` then counts nothing as common.
  }
}

export function indexExists(driver: SqlDriver): boolean {
  return driver.all("SELECT name FROM sqlite_master WHERE name IN (SELECT value FROM json_each(?))", JSON.stringify(DERIVED)).length === DERIVED.length;
}

/**
 * Text that no longer stands, from one entry: versions a correction replaced, the last version of an
 * entry that was retired, merged or resolved, and proposals a person rejected. Each carries what the
 * entry is now, so an old answer is never mistaken for the current one. The order is fixed by the
 * entry's events, so the n-th past text is the one indexed in slot n.
 */
export function pastTexts(view: EntryView) {
  const now = { state: view.state, version: view.version };
  const ending = view.state === "retired" ? (view.ended?.reason ?? "retired") : null;
  const versions = view.history
    .filter((v) => ending || v.version !== view.version)
    .map((v) => ({ entryId: view.id, kind: view.kind, past: ending && v.version === view.version ? ending : ("replaced" as const), version: v.version, text: v.text, by: v.author, at: v.at, now }));
  const rejected = view.rejected.map((r) => ({ entryId: view.id, kind: view.kind, past: "rejected" as const, proposalId: r.proposalId, text: r.text, by: r.by, at: r.rejectedAt, reason: r.reason, now }));
  return [...versions, ...rejected];
}

/** Takes a record's rows out of every derived table. Deleting a row that was never there changes nothing. */
export function unindex(driver: SqlDriver, seq: number): void {
  driver.run("DELETE FROM search_text WHERE rowid = ?", seq);
  driver.run("DELETE FROM history_text WHERE rowid BETWEEN ? AND ?", seq * SLOTS, seq * SLOTS + SLOTS - 1);
  driver.run("DELETE FROM refs WHERE seq = ?", seq);
  driver.run("DELETE FROM entry_state WHERE seq = ?", seq);
  driver.run("DELETE FROM source_tags WHERE seq = ?", seq);
  driver.run("DELETE FROM search_items WHERE seq = ?", seq);
  driver.run("DELETE FROM lookups WHERE seq = ?", seq);
}

/** A row of search_text, and what it finds. */
const indexText = (driver: SqlDriver, space: string, seq: number, found: { kind: Hit["kind"]; items: readonly string[] }, title: string, body: string, long = "") => {
  driver.run("INSERT INTO search_text (rowid, title, body, text) VALUES (?, ?, ?, ?)", seq, indexed(title), indexed(body), indexed(long));
  for (const item of new Set(found.items)) driver.run("INSERT INTO search_items (seq, space, kind, item) VALUES (?, ?, ?, ?)", seq, space, found.kind, item);
};
const lookup = (driver: SqlDriver, space: string, seq: number, terms: readonly string[]) => {
  for (const term of new Set(terms)) driver.run("INSERT INTO lookups (seq, space, term) VALUES (?, ?, ?)", seq, space, term);
};
/** The lookup term for what a route brought in. */
const routeTerm = (route: string) => `r:${route}`;

/** Layouts before 9 kept only the first contributor. A send alone isn't a bookmark. */
export function savesOf(source: Source) {
  return source.saves ?? (source.route || source.discussion ? [] : [{ by: source.addedBy, at: source.at, via: "direct" }]);
}

/** What each kind of record adds. Kinds left out aren't searched. */
export const INDEXERS = {
  source(driver: SqlDriver, space: string, seq: number, source: Source) {
    indexText(driver, space, seq, { kind: "source", items: [source.id] }, source.title, [source.url, ...source.notes.map((n) => n.text), ...source.tags].join("\n"));
    for (const tag of source.tags) driver.run("INSERT INTO source_tags (seq, space, tag, id) VALUES (?, ?, ?, ?)", seq, space, tag, source.id);
    lookup(driver, space, seq, savesOf(source).flatMap(({ by }) => by.kind === "person" ? ["saved:" + by.id] : []));
    if (source.route) lookup(driver, space, seq, [routeTerm(source.route)]);
    if (source.discussion) lookup(driver, space, seq, ["topic:" + source.discussion]);
    if (source.notes.some(note => note.event?.type === "flag")) lookup(driver, space, seq, ["topic:health"]);
  },
  text(driver: SqlDriver, space: string, seq: number, page: SourceText) {
    indexText(driver, space, seq, { kind: "source", items: [page.id] }, "", "", page.text);
  },
  occurrence(driver: SqlDriver, space: string, seq: number, message: Occurrence) {
    indexText(driver, space, seq, { kind: "source", items: message.sources }, "", message.text);
    for (const source of new Set(message.sources)) driver.run("INSERT INTO refs (seq, space, source) VALUES (?, ?, ?)", seq, space, source);
    lookup(driver, space, seq, [routeTerm(message.route)]);
  },
  entry(driver: SqlDriver, space: string, seq: number, entry: EntryFile) {
    const view = fold(entry);
    const inferred = inferenceOf(view);
    driver.run("INSERT INTO entry_state (seq, space, id, kind, state, version) VALUES (?, ?, ?, ?, ?, ?)", seq, space, view.id, view.kind, inferred ? "inferred" : view.state, view.version);
    const visible = view.state === "active" ? view.current : inferred;
    if (visible) indexText(driver, space, seq, { kind: "entry", items: [view.id] }, visible.text, "");
    lookup(driver, space, seq, lookupTerms(entry));
    pastTexts(view)
      .slice(0, SLOTS)
      .forEach((past, n) => driver.run("INSERT INTO history_text (rowid, body) VALUES (?, ?)", seq * SLOTS + n, indexed(past.text)));
  },
};

/**
 * Merges each FTS table into one segment, which leaves out every row marked deleted, so their words
 * are in no live page. The freed pages are then cleared like any other deleted row. It rewrites the
 * whole index, so it runs only when a change deleted something, as withdrawals do.
 */
export function mergeIndex(driver: SqlDriver): void {
  driver.run("INSERT INTO search_text (search_text) VALUES ('optimize')");
  driver.run("INSERT INTO history_text (history_text) VALUES ('optimize')");
}

/** Drops every derived table and creates it empty. `refill` then indexes every record. Run both in one transaction. */
export function rebuildIndex(driver: SqlDriver, refill: () => void): void {
  driver.run("DROP TABLE IF EXISTS search_vocab");
  for (const table of DERIVED) driver.run(`DROP TABLE IF EXISTS ${table}`);
  createIndex(driver);
  refill();
}

export type Hit = { kind: "source" | "entry"; id: string };

const field = (row: unknown, name: string): unknown => (typeof row === "object" && row !== null ? Reflect.get(row, name) : undefined);
export const textField = (row: unknown, name: string): string => {
  const value = field(row, name);
  if (typeof value !== "string") throw new Error(`Expected text in ${name}.`);
  return value;
};
export const numberField = (row: unknown, name: string): number => {
  const value = field(row, name);
  if (typeof value !== "number") throw new Error(`Expected a number in ${name}.`);
  return value;
};

const KINDS: Record<Hit["kind"] | "both", string> = { source: "'source'", entry: "'entry'", both: "'source', 'entry'" };

/** The ids of sources in the space with every one of `?2`'s tags (a JSON array of `?3` distinct tags), for `IN`. */
const WITH_TAGS = "SELECT id FROM source_tags WHERE space = ? AND tag IN (SELECT value FROM json_each(?)) GROUP BY id HAVING count(*) = ?";

/**
 * Sources and active entries in a space that share a word with the query, best first, at most
 * `limit` (-1 for all). A source is found by its own words, its text or any message about it, and
 * ranks by the best of them. Ties go to entries, then the lower id, so the order never changes
 * between runs. FTS5 scores every matching row in one pass; a source found by several rows takes
 * several, so a page that repeats sources is fetched again, larger. With `tags`, only sources that
 * have every one of them.
 */
export function match(driver: SqlDriver, space: string, query: string, kind: Hit["kind"] | null, limit: number, tags: readonly string[] = []): Hit[] {
  const expression = matchExpression(query);
  if (!expression) return [];
  /** The unary + keeps SQLite from starting from the tagged ids, which search_items has no index for. */
  const filter = tags.length ? `AND +i.item IN (${WITH_TAGS})` : "";
  const sql = `SELECT i.kind AS kind, i.item AS id FROM search_text f JOIN search_items i ON i.seq = f.rowid
    WHERE search_text MATCH ? AND i.space = ? AND i.kind IN (${KINDS[tags.length ? "source" : (kind ?? "both")]}) ${filter}
    ORDER BY bm25(search_text, ${TITLE_WEIGHT}, 1, ${TEXT_WEIGHT}), i.kind = 'entry' DESC, i.item LIMIT ?`;
  const filterParams = tags.length ? [space, JSON.stringify(tags), new Set(tags).size] : [];
  for (let page = limit < 0 ? -1 : limit * 4; ; page *= 4) {
    const rows = driver.all(sql, expression, space, ...filterParams, page);
    const hits = new Map<string, Hit>();
    for (const row of rows) {
      const id = textField(row, "id");
      const hit: Hit = { kind: textField(row, "kind") === "entry" ? "entry" : "source", id };
      if (!hits.has(`${hit.kind} ${id}`)) hits.set(`${hit.kind} ${id}`, hit);
      if (hits.size === limit) break;
    }
    if (page < 0 || hits.size === limit || rows.length < page) return [...hits.values()];
  }
}

/** How many sources and active entries `match` finds for the query, leaving out the entries in `except`. It counts without ranking. */
export function matchCount(driver: SqlDriver, space: string, query: string, except: readonly string[]): number {
  const expression = matchExpression(query);
  if (!expression) return 0;
  const [row] = driver.all(
    "SELECT count(DISTINCT i.item) AS n FROM search_text f JOIN search_items i ON i.seq = f.rowid WHERE search_text MATCH ? AND i.space = ? AND i.item NOT IN (SELECT value FROM json_each(?))",
    expression,
    space,
    JSON.stringify(except),
  );
  return numberField(row, "n");
}

/**
 * How many rows of the whole index each term is in, and how many rows there are, for `withoutCommon`.
 * The index is shared by every space in the database, so these are counted over all of them. Without
 * fts5vocab no term is counted, so none is dropped.
 */
export function termRows(driver: SqlDriver, terms: readonly string[]): { rows: Map<string, number>; total: number } {
  try {
    const wanted = [...new Set(terms)];
    const rows = new Map(wanted.map((term) => [term, 0]));
    /** fts5vocab looks up each term of an IN list; the list is padded to a power of two, so few statements are prepared. */
    const size = wanted.length && 2 ** Math.ceil(Math.log2(wanted.length));
    const padded = [...wanted, ...Array.from({ length: size - wanted.length }, () => wanted[0] ?? "")];
    if (size) for (const row of driver.all(`SELECT term, doc FROM search_vocab WHERE term IN (${padded.map(() => "?").join(", ")})`, ...padded)) rows.set(textField(row, "term"), numberField(row, "doc"));
    return { rows, total: numberField(driver.all("SELECT count(*) AS n FROM search_text_docsize")[0], "n") };
  } catch {
    return { rows: new Map(), total: 0 };
  }
}

/** Records of one kind with any of these lookup terms, oldest first. */
export function lookedUp(driver: SqlDriver, space: string, kind: string, terms: readonly string[]): string[] {
  if (!terms.length) return [];
  return driver
    .all("SELECT DISTINCT r.id AS id, r.seq AS seq FROM lookups l JOIN records r ON r.seq = l.seq WHERE l.space = ? AND l.term IN (SELECT value FROM json_each(?)) AND r.kind = ? ORDER BY r.seq", space, JSON.stringify(terms), kind)
    .map((row) => textField(row, "id"));
}

/** Records of one kind with at least `atLeast` of these lookup terms, oldest first. */
export function lookedUpMany(driver: SqlDriver, space: string, kind: string, terms: readonly string[], atLeast: number): string[] {
  if (!terms.length) return [];
  return driver
    .all(
      "SELECT r.id AS id FROM lookups l JOIN records r ON r.seq = l.seq WHERE l.space = ? AND l.term IN (SELECT value FROM json_each(?)) AND r.kind = ? GROUP BY l.seq HAVING count(*) >= ? ORDER BY l.seq",
      space,
      JSON.stringify([...new Set(terms)]),
      kind,
      atLeast,
    )
    .map((row) => textField(row, "id"));
}

/** Sources and messages a route brought in, by kind, oldest first. */
export function routed(driver: SqlDriver, space: string, route: string): { kind: "source" | "occurrence"; id: string }[] {
  return driver
    .all("SELECT r.kind AS kind, r.id AS id FROM lookups l JOIN records r ON r.seq = l.seq WHERE l.space = ? AND l.term = ? ORDER BY r.seq", space, routeTerm(route))
    .flatMap((row) => {
      const kind = textField(row, "kind");
      return kind === "source" || kind === "occurrence" ? [{ kind, id: textField(row, "id") }] : [];
    });
}

/** Past entry texts in a space that share a word with the query, best first: the entry and which of its `pastTexts`. */
export function matchHistory(driver: SqlDriver, space: string, query: string, limit: number): { id: string; slot: number }[] {
  const expression = matchExpression(query);
  if (!expression) return [];
  return driver
    .all(
      `SELECT r.id AS id, h.rowid % ${SLOTS} AS slot FROM history_text h JOIN records r ON r.seq = h.rowid / ${SLOTS}
       WHERE history_text MATCH ? AND r.space = ? ORDER BY bm25(history_text), r.id, slot LIMIT ?`,
      expression,
      space,
      limit,
    )
    .map((row) => ({ id: textField(row, "id"), slot: numberField(row, "slot") }));
}

/** The caller supplies distinct ids. Seek into refs_source for each one; exchangeFrom orders each thread. */
export function messagesAbout(driver: SqlDriver, space: string, sources: readonly string[]): { source: string; id: string; body: string }[] {
  if (!sources.length) return [];
  return driver
    .all(`SELECT x.source, r.id, r.body FROM json_each(?) ids
      CROSS JOIN refs x ON x.source = ids.value
      JOIN records r ON r.seq = x.seq WHERE x.space = ?`, JSON.stringify(sources), space)
    .map((row) => ({ source: textField(row, "source"), id: textField(row, "id"), body: textField(row, "body") }));
}

/** Sources with every one of these tags, newest first, at most `limit` (-1 for all). */
export function tagged(driver: SqlDriver, space: string, tags: readonly string[], limit: number): string[] {
  const wanted = [...new Set(tags)];
  if (!wanted.length) return [];
  return driver
    .all(`SELECT id FROM source_tags WHERE space = ? AND tag IN (SELECT value FROM json_each(?)) GROUP BY id HAVING count(*) = ? ORDER BY max(seq) DESC, id LIMIT ?`, space, JSON.stringify(wanted), wanted.length, limit)
    .map((row) => textField(row, "id"));
}

/** Each tag in the space and how many sources have it, most used first, then by name. */
export function tagCounts(driver: SqlDriver, space: string): { tag: string; count: number }[] {
  return driver
    .all("SELECT tag, count(*) AS count FROM source_tags WHERE space = ? GROUP BY tag ORDER BY count DESC, tag", space)
    .map((row) => ({ tag: textField(row, "tag"), count: numberField(row, "count") }));
}

/** Active entries in a space, by id, of these kinds or all, the first `limit` or all: enough to tell which are binding and to name each by version. */
export function activeEntries(driver: SqlDriver, space: string, only: { kinds?: readonly string[]; limit?: number } = {}): { id: string; kind: string; version: number }[] {
  const rows = only.kinds
    ? driver.all("SELECT id, kind, version FROM entry_state WHERE space = ? AND state = 'active' AND kind IN (SELECT value FROM json_each(?)) ORDER BY id LIMIT ?", space, JSON.stringify(only.kinds), only.limit ?? -1)
    : driver.all("SELECT id, kind, version FROM entry_state WHERE space = ? AND state IN ('active','inferred') ORDER BY id LIMIT ?", space, only.limit ?? -1);
  return rows.map((row) => ({ id: textField(row, "id"), kind: textField(row, "kind"), version: numberField(row, "version") }));
}

/** How many entries in a space are active. */
export function activeCount(driver: SqlDriver, space: string): number {
  return numberField(driver.all("SELECT count(*) AS n FROM entry_state WHERE space = ? AND state IN ('active','inferred')", space)[0], "n");
}
