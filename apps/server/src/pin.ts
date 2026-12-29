// A space read as it was at one change of its log. Records keep their own times (a source's and each
// note's `at`, each entry event's `at`, a message's `receivedAt`), and each log line keeps the time of
// its change, so the space at change N is what was recorded at or before that time. Only records the
// log says changed after N can differ from now, so only those are read and cut back to the pin; every
// other answer comes from the current reader and its index. A pin shows a whole change: every log line
// of one transaction has the same time. Withdrawn material is gone from the records, so it never shows,
// and a message revised after the pin is hidden, because its earlier text isn't kept. A source's tags
// are current: they show as they are now on a source that was there at the pin.
import { type EntryFile, type EntryView, fold, inferenceOf } from "@secondary/knowledge";
import { type Hit, pastTexts, savesOf, terms } from "./space-index";
import type { Occurrence, Rows, Source, SpaceKind, SpaceReader } from "./store";

type Past = ReturnType<typeof pastTexts>[number];
const pastKey = (past: Past) => ("proposalId" in past ? `p ${past.proposalId}` : `v ${past.version}`);

/** `touched(kind)`: the ids of that kind the log shows changed after the pin. */
export function pinnedReader(base: SpaceReader, at: string, touched: (kind: SpaceKind) => ReadonlySet<string>): SpaceReader {
  const until = Date.parse(at);
  const recorded = (time: string) => Date.parse(time) <= until;
  const changed = new Map<SpaceKind, ReadonlySet<string>>();
  const after = (kind: SpaceKind) => changed.get(kind) ?? changed.set(kind, touched(kind)).get(kind) ?? new Set<string>();

  const sourceAt = (source: Source): Source | undefined => recorded(source.at) ? {
    ...source, notes: source.notes.filter(note => recorded(note.at)),
    ...(source.saves && { saves: source.saves.filter(save => recorded(save.at)) }),
  } : undefined;
  /** Events are appended in time order, so the entry at the pin is the events up to it. */
  const entryAt = (entry: EntryFile): EntryFile | undefined => {
    const kept = entry.events.findIndex((event) => !recorded(event.at));
    if (kept === 0) return undefined;
    return kept < 0 ? entry : { ...entry, events: entry.events.slice(0, kept) };
  };
  const PIN: { [K in SpaceKind]: (item: Rows[K]) => Rows[K] | undefined } = {
    source: sourceAt,
    entry: entryAt,
    occurrence: (message) => (recorded(message.receivedAt) ? message : undefined),
    text: (page) => (recorded(page.at) ? page : undefined),
    withdrawn: (item) => item,
    route: (item) => item,
    erased: (item) => item,
  };
  const get = <K extends SpaceKind>(kind: K, ids: readonly string[]): Rows[K][] => {
    const pin: (item: Rows[K]) => Rows[K] | undefined = PIN[kind];
    return base.get(kind, ids).flatMap((item) => pin(item) ?? []);
  };

  const folded = new Map<string, EntryView>();
  const views = (ids: readonly string[]): EntryView[] => {
    get("entry", ids.filter((id) => !folded.has(id))).forEach((entry) => folded.set(entry.id, fold(entry)));
    return ids.flatMap((id) => folded.get(id) ?? []);
  };
  const messagesAbout = (sources: readonly string[]): Map<string, Occurrence[]> =>
    new Map([...base.messagesAbout(sources)].map(([source, messages]) => [source, messages.filter((message) => recorded(message.receivedAt))]));

  /** Sources a message changed after the pin is about: their matches may have come from that message. */
  let heardAfter: ReadonlySet<string> | undefined;
  const sourcesHeardAfter = () => {
    heardAfter ??= new Set(base.get("occurrence", [...after("occurrence")]).flatMap((message) => message.sources));
    return heardAfter;
  };
  const shares = (wanted: ReadonlySet<string>, texts: readonly string[]) => texts.some((text) => terms(text).some((term) => wanted.has(term)));
  const sourceMatches = (id: string, wanted: ReadonlySet<string>): boolean => {
    if (!after("source").has(id) && !after("text").has(id) && !sourcesHeardAfter().has(id)) return true;
    const [source] = get("source", [id]);
    if (!source) return false;
    const page = get("text", [id])[0]?.text ?? "";
    return shares(wanted, [source.title, source.url, ...source.notes.map((note) => note.text), ...source.tags, page]) || shares(wanted, (messagesAbout([id]).get(id) ?? []).map((message) => message.text));
  };
  const entryMatches = (id: string, wanted: ReadonlySet<string>): boolean => {
    if (!after("entry").has(id)) return true;
    const [view] = views([id]);
    const visible = view && (view.state === "active" ? view.current : inferenceOf(view));
    return Boolean(visible && shares(wanted, [visible.text]));
  };

  let sourceIds: string[] | undefined;
  let active: { id: string; kind: string; version: number }[] | undefined;
  const reader: SpaceReader = {
    name: base.name,
    get,
    views,
    messagesAbout,
    savedSources(author, limit = -1) {
      const touched = after("source");
      const ids = base.savedSources(author, limit < 0 ? -1 : limit + touched.size);
      const kept = new Set(get("source", ids.filter(id => touched.has(id)))
        .filter(source => savesOf(source).some(({ by }) => by.kind === "person" && by.id === author)).map(s => s.id));
      const visible = ids.filter(id => !touched.has(id) || kept.has(id));
      return limit < 0 ? visible : visible.slice(0, limit);
    },
    sentSources(author) {
      const ids = base.sentSources(author);
      const exchange = messagesAbout(ids);
      const latest = new Map<string, string>();
      for (const [id, lines] of exchange) {
        for (const m of lines) {
          if (m.kind === "link" && m.links.length && m.author === author && m.at > (latest.get(id) ?? "")) latest.set(id, m.at);
        }
      }
      return [...latest.keys()].sort((a, b) => latest.get(b)!.localeCompare(latest.get(a)!) || a.localeCompare(b));
    },
    /**
     * The current index's matches, checked against the pin where the log says they changed since:
     * text only grows, so everything that matched then matches now, apart from entries corrected or
     * retired since, which are checked and added after the rest. Tags are current, so a tag filter
     * is the current index's.
     */
    match(query, kind, limit, tags = []) {
      const wanted = new Set(terms(query));
      if (!wanted.size) return [];
      const hits: Hit[] = [];
      const full = () => limit >= 0 && hits.length >= limit;
      for (const hit of base.match(query, kind, -1, tags)) {
        if (full()) return hits;
        if (hit.kind === "source" ? sourceMatches(hit.id, wanted) : entryMatches(hit.id, wanted)) hits.push(hit);
      }
      if (kind !== "source" && !tags.length) {
        const seen = new Set(hits.flatMap((hit) => (hit.kind === "entry" ? [hit.id] : [])));
        for (const id of [...after("entry")].sort()) {
          if (full()) return hits;
          if (!seen.has(id) && entryMatches(id, wanted)) hits.push({ kind: "entry", id });
        }
      }
      return hits;
    },
    /** Past texts only grow, so the index's matches hold every past text at the pin; an entry changed since is mapped to its past texts then. */
    matchHistory(query, limit) {
      const found: { id: string; slot: number }[] = [];
      for (const { id, slot } of base.matchHistory(query, -1)) {
        if (limit >= 0 && found.length >= limit) break;
        if (!after("entry").has(id)) {
          found.push({ id, slot });
          continue;
        }
        const now = base.views([id]).flatMap(pastTexts)[slot];
        const then = views([id]).flatMap(pastTexts);
        const at = now ? then.findIndex((past) => pastKey(past) === pastKey(now)) : -1;
        if (at >= 0) found.push({ id, slot: at });
      }
      return found;
    },
    sourceIds(limit) {
      if (sourceIds) return limit === undefined ? sourceIds : sourceIds.slice(0, limit);
      const later = new Set([...after("source")].filter((id) => !get("source", [id]).length));
      if (limit !== undefined) return base.sourceIds(limit + later.size).filter((id) => !later.has(id)).slice(0, limit);
      sourceIds = base.sourceIds().filter((id) => !later.has(id));
      return sourceIds;
    },
    /** A source the log doesn't show changed since the pin was there then; any other is checked. */
    tagged(tags, limit) {
      const found: string[] = [];
      for (const id of base.tagged(tags, -1)) {
        if (limit >= 0 && found.length >= limit) break;
        if (!after("source").has(id) || get("source", [id]).length) found.push(id);
      }
      return found;
    },
    tagCounts: () => base.tagCounts(),
    count(kind) {
      if (kind !== "source" && kind !== "entry" && kind !== "occurrence") return base.count(kind);
      const ids = [...after(kind)];
      const present = get(kind, ids).length;
      const now = base.get(kind, ids).length;
      return base.count(kind) - (now - present);
    },
    /** Entries the log shows unchanged since the pin are as they are now; the rest are folded at the pin. */
    activeEntries(only) {
      if (!active) {
        const later = after("entry");
        const then = views([...later])
          .filter((view) => view.state === "active" || inferenceOf(view))
          .map((view) => ({ id: view.id, kind: view.kind, version: view.version }));
        active = [...base.activeEntries().filter((entry) => !later.has(entry.id)), ...then].sort((a, b) => (a.id < b.id ? -1 : 1));
      }
      const kinds = only?.kinds;
      return (kinds ? active.filter((entry) => entry.version > 0 && kinds.includes(entry.kind)) : active).slice(0, only?.limit);
    },
    activeCount: () => reader.activeEntries().length,
    focus: (query) => base.focus(query),
    matchCount(query, except) {
      const left = new Set(except);
      return reader.match(query, null, -1).filter((hit) => hit.kind === "source" || !left.has(hit.id)).length;
    },
  };
  return reader;
}
