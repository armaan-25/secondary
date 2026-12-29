// A question and a handoff are searchable sources. Reports and answers live with
// the notes so pinning, withdrawal and the existing write log apply to them too.
import { answerWarning, type Author, changedReferences, citeTerm, digest, EvidenceRef, Health, type NoteEvent, scrubText, SourceId, sourceState } from "@secondary/knowledge";
import { z } from "zod";
import { actorOf, type Principal } from "./access";
import { savesOf } from "./space-index";
import { fail, type Failure, newSource, rankedRead, related, search, sourceIdOf, sourceWarning, spaceFor, Text } from "./spaces";
import { type ChangeReader, readerOf, type Source, type SpaceReader, type Store } from "./store";

export const Contribution = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("question"), text: Text.max(500) }),
  z.strictObject({ type: z.literal("handoff"), text: Text }),
  z.strictObject({ type: z.literal("note"), source: SourceId, text: Text }),
  z.strictObject({ type: z.literal("answer"), source: SourceId, ref: EvidenceRef }),
  z.strictObject({ type: z.literal("reopen"), source: SourceId }),
  z.strictObject({ type: z.literal("flag"), source: SourceId, status: Health }),
]);

type Saved = { ok: true; id: string; status: "added" | "noted" | "unchanged" };

export function contribute(store: Store, principal: Principal, space: string, input: z.infer<typeof Contribution>, now: string) {
  const by = principal.author;
  return store.changeSpace<Saved | Failure>(space, reader => {
    if (input.type === "question" || input.type === "handoff") {
      const text = scrubText(input.text);
      const url = new URL(`secondary:local/${input.type}-${digest([by, text])}`);
      const id = sourceIdOf(url.href);
      if (reader.get("withdrawn", [id]).length) return { result: fail(409, "withdrawn", "This contribution has been withdrawn.") };
      if (reader.get("source", [id]).length) return { result: { ok: true, id, status: "unchanged" } };
      const title = input.type === "question" ? text : `Handoff · ${text.slice(0, 96)}`;
      const source = newSource({ id, url }, by, now, title);
      source.discussion = input.type;
      if (input.type === "handoff") source.notes.push({ by, at: now, text });
      return { write: { put: { source: [source] } }, result: { ok: true, id, status: "added" } };
    }
    const id = input.source;
    const [source] = reader.get("source", [id]);
    if (!source) return { result: fail(404, "not_found", "No such source in this space.") };
    const unchanged = { result: { ok: true, id, status: "unchanged" } } as const;
    let event: z.infer<typeof NoteEvent> | undefined;
    let text: string;
    if (input.type === "note") {
      text = scrubText(input.text);
      if (source.notes.some(n => !n.event && !n.reportedVia && n.text === text && JSON.stringify(n.by) === JSON.stringify(by))) return unchanged;
    } else {
      if (principal.kind !== "person") return { result: fail(403, "people_only", "Only people confirm an answer or report link health.") };
      const state = sourceState(source);
      if (input.type === "flag") {
        if (!/^https?:/.test(source.url)) return { result: fail(400, "invalid", "Choose a web link to report.") };
        if (state.health === input.status && state.checked?.slice(0, 10) === now.slice(0, 10)) return unchanged;
        event = { type: "flag", status: input.status };
        text = `Reported ${input.status}`;
      } else {
        if (source.discussion !== "question") return { result: fail(400, "invalid", "Choose a question.") };
        if (input.type === "answer") {
          const [target, version] = input.ref.split("@");
          const question = !version && reader.get("source", [target!])[0]?.discussion === "question";
          if (question || answerWarning(input.ref, id => reader.get("source", [id])[0], id => reader.views([id])[0])) {
            return { result: fail(409, "stale_reference", "Cite a live source or a current entry id@version in this space.") };
          }
          if (state.answer === input.ref) return unchanged;
          if (state.answer && !sourceWarning(reader, source)) return { result: fail(409, "answered", "Reopen this question before changing its answer.") };
          event = { type: "answer", ref: input.ref };
          text = `Answered with ${input.ref}`;
        } else {
          if (!state.answer) return unchanged;
          event = { type: "reopen" };
          text = "Question reopened";
        }
      }
    }
    const updated = { ...source, notes: [...source.notes, { by, at: now, text, ...(event ? { event } : {}) }] };
    return { write: { put: { source: [updated] } }, result: { ok: true, id, status: "noted" } };
  }, { actor: actorOf(principal), at: now });
}

export const Insight = z.strictObject({
  type: z.enum(["catchup", "related", "questions", "handoffs", "freshness", "people", "recall"]),
  query: z.string().trim().min(1).max(500).optional(),
  source: SourceId.optional(),
  since: z.number().int().min(0).optional(),
  days: z.number().int().min(1).max(36_500).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  offset: z.number().int().nonnegative().max(1_000_000).optional(),
});
type Request = z.infer<typeof Insight>;
type Row = { ref: string; label: string; detail: string; by?: string; at?: string; url?: string; message?: string; question?: string; prompt?: string; contributions?: number };
type Report = { ok: true; rows: Row[]; through?: number; more?: boolean };
const who = (a: Author) => a.kind === "person" ? a.id : `${a.name} for ${a.for ?? "unknown"}`;
const sourceRow = (s: Pick<Source, "id" | "title" | "url">, label: string): Row =>
  ({ ref: s.id, label, detail: s.title, ...(/^https?:/.test(s.url) ? { url: s.url } : {}) });

function catchup(store: Store, reader: SpaceReader, since: number, limit: number): Report {
  const { changes, last } = store.log(reader.name, since, limit);
  const ids = (kind: string) => [...new Set(changes.filter(c => c.kind === kind).map(c => c.id))];
  const sources = new Map(reader.get("source", ids("source")).map(s => [s.id, s]));
  const entries = new Map(reader.views(ids("entry")).map(e => [e.id, e]));
  const messages = new Map(reader.get("occurrence", ids("occurrence")).map(m => [m.id, m]));
  const rows = changes.map(({ seq, actor, op, kind, id, at }) => {
    const base = { ref: id, at, by: actor.replace(/^(person|agent):/, ""), seq };
    const source = sources.get(id);
    const entry = entries.get(id);
    const message = messages.get(id);
    if (kind === "source" && source) {
      const note = source.notes.find(n => n.at === at);
      const label = source.at === at ? source.discussion ?? "shared" : note?.event?.type ?? (note ? "annotated" : "updated");
      const detail = source.discussion === "handoff" && source.at === at ? source.notes[0]?.text
        : note && source.at !== at ? source.title + " · " + note.text : undefined;
      return { ...base, ...sourceRow(source, label), ...(detail ? { detail } : {}) };
    }
    if (kind === "entry" && entry) {
      const version = entry.history.find(v => v.at === at);
      return { ...base, label: version ? `${version.via} ${entry.kind} v${version.version}` : `${entry.kind} updated`,
        detail: entry.state === "active" ? `Current v${entry.version} · ${entry.current?.text}` : entry.state };
    }
    if (kind === "occurrence" && message) {
      return { ...base, ref: message.sources[0] ?? id, by: message.author, label: message.kind, detail: message.text, message: message.id };
    }
    return { ...base, label: kind, detail: op === "remove" || kind === "withdrawn" || kind === "erased" ? "Removed" : "Changed" };
  });
  const through = changes.at(-1)?.seq ?? last;
  return { ok: true, rows, through, more: through < last };
}

function topic(reader: SpaceReader, query: string, people: boolean, limit: number): Row[] {
  const results = search(reader, query, limit);
  const rows: Row[] = [];
  for (const source of results.sources) {
    const save = (by: string, label: string, detail: string, at: string, message?: string) => {
      rows.push({ ...sourceRow(source, label), by, detail, at, ...(message ? { message } : {}) });
    };
    const handoff = source.discussion === "handoff";
    if (source.discussion) save(who(source.addedBy), source.discussion, handoff ? source.notes[0]?.text ?? source.title : source.title, source.at);
    else for (const credit of savesOf(source)) save(who(credit.by), "saved", source.title, credit.at);
    for (const m of source.exchange) save(m.author, m.kind, m.text, m.at, m.id);
    for (const note of source.notes) if (!note.event && !(handoff && note === source.notes[0])) save(who(note.by), "note", note.text, note.at);
  }
  for (const entry of reader.views(results.entries.map(e => e.id))) {
    if (entry.current && entry.state === "active") {
      rows.push({ ref: `${entry.id}@${entry.version}`, label: entry.kind, detail: entry.current.text, at: entry.current.at, by: who(entry.current.author) });
    }
  }
  if (!people) return rows;
  const authors = new Map<string, Row[]>();
  for (const row of rows) {
    const author = row.by ?? "unknown";
    if (!authors.has(author)) authors.set(author, []);
    authors.get(author)!.push(row);
  }
  return [...authors.values()].sort((a, b) => b.length - a.length)
    .flatMap(group => group.slice(0, 3).map(row => ({ ...row, contributions: group.length })));
}

function connections(reader: ChangeReader, source: Source): Row[] {
  const rows: Row[] = [];
  const linked = reader.views(reader.entriesWith([citeTerm(source.id)])).filter(e =>
    e.state === "active" && e.current?.evidence.some(ref => ref.saveId === source.id));
  const relatedIds = new Set(linked.map(e => e.id));
  const objections = reader.views(reader.activeEntries({ kinds: ["objection"] }).map(e => e.id))
    .filter(e => !relatedIds.has(e.id) && e.targets.some(id => relatedIds.has(id)));
  for (const entry of [...linked, ...objections]) {
    if (entry.current) rows.push({ ref: `${entry.id}@${entry.version}`, label: entry.kind,
      detail: entry.current.text, by: who(entry.current.adoptedBy), at: entry.current.at });
  }
  const thread = reader.messagesAbout([source.id]).get(source.id) ?? [];
  for (const m of thread) rows.push({ ref: source.id, message: m.id, by: m.author, label: m.kind, at: m.at, detail: m.text });
  const notes = source.notes.filter(n => !n.event);
  for (const note of notes) rows.push({ ref: source.id, label: "note", by: who(note.by), detail: note.text, at: note.at });
  const peers = related(reader, source, notes.map(n => n.text).join(" "));
  for (const peer of peers) rows.push(sourceRow(peer, "related"));
  return rows;
}

function freshness(reader: ChangeReader, days: number, now: number, limit: number): Row[] {
  const rows: Row[] = [];
  const entries = reader.views(reader.activeEntries().map(e => e.id));
  const active = new Map(entries.map(e => [e.id, e]));
  const ids = [...new Set(entries.flatMap(e => e.current?.evidence.map(ref => ref.saveId) ?? []))];
  const evidence = new Map(reader.get("source", ids).map(s => [s.id, s]));
  for (const e of entries) {
    const ref = `${e.id}@${e.version}`;
    for (const detail of changedReferences(e.current?.text ?? "", id => active.get(id))) rows.push({ ref, label: "review conclusion", detail });
    for (const cite of e.current?.evidence ?? []) {
      const source = evidence.get(cite.saveId);
      const why = source ? sourceWarning(reader, source) : "withdrawn";
      if (why) rows.push({ ref, label: "review conclusion", detail: `${cite.saveId} · ${why}` });
    }
    if (e.version > 1) rows.push({ ref, label: "superseded", detail: `${e.version === 2 ? "v1" : "v1–v" + (e.version - 1)} replaced · ${e.current?.text}` });
  }
  const sources = [...new Set([...reader.topicIds("health"), ...reader.topicIds("question"), ...reader.tagged(["paper"], -1).reverse()])];
  for (let start = 0; start < sources.length && rows.length <= limit; start += 250) {
    for (const s of reader.get("source", sources.slice(start, start + 250))) {
      const warning = sourceWarning(reader, s);
      const last = sourceState(s).checked ?? s.at;
      if (warning) rows.push(sourceRow(s, warning));
      else if (s.tags.includes("paper") && now - Date.parse(last) >= days * 86_400_000)
        rows.push({ ...sourceRow(s, "paper due for review"), at: last });
    }
  }
  return rows;
}

export async function explore(store: Store, principal: Principal, space: string, request: Request): Promise<Report | Failure> {
  const { type, limit = 30, offset = 0 } = request;
  const end = offset + limit;
  const page = (rows: Row[]): Report => ({ ok: true, rows: rows.slice(offset, end), more: rows.length > end });
  if (request.type === "people" || request.type === "recall") {
    if (!request.query) return fail(400, "invalid", "Give a topic.");
    const result = await rankedRead(store, principal, space, undefined, request.query, reader =>
      topic(reader, request.query!, request.type === "people", 100));
    return result.ok ? page(result.value) : result;
  }
  const found = spaceFor(store, principal, space);
  if (!found.ok) return found;
  const file = found.file;
  const now = Date.now();
  const reader = readerOf(file);
  const rows: Row[] = [];
  if (type === "catchup") return catchup(store, reader, request.since ?? 0, limit);
  if (type === "related") {
    const [source] = reader.get("source", [request.source ?? ""]);
    if (!source) return fail(404, "not_found", "Choose a source in this space.");
    return page(connections(reader, source));
  } else if (type === "freshness") {
    return page(freshness(reader, request.days ?? 365, now, end));
  } else {
    const ids = reader.topicIds(type === "questions" ? "question" : "handoff");
    for (let start = 0; start < ids.length && rows.length <= end; start += limit + 1) {
      for (const source of reader.get("source", ids.slice(start, start + limit + 1))) {
        if (rows.length > end) break;
        const by = who(source.addedBy);
        if (type === "handoffs") {
          rows.push({ ref: source.id, by, at: source.at, label: "handoff", detail: source.notes[0]?.text ?? source.title });
        } else {
          const warning = sourceWarning(reader, source);
          if (sourceState(source).answer && !warning) continue;
          rows.push({ ...sourceRow(source, warning ?? "open"), by, at: source.at });
          const candidates = related(reader, source, "");
          for (const other of reader.get("source", candidates.map(c => c.id))) {
            if (!other.discussion && !sourceWarning(reader, other)) rows.push({ ...sourceRow(other, "possible answer"), question: source.id, prompt: source.title });
          }
        }
      }
    }
  }
  return page(rows);
}
