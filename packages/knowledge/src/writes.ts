// Decides every write to knowledge before anything touches disk. Given the space's entry files and
// one write, it returns the files to save or a typed refusal. People are never refused for what
// they say, only for acting on an outdated version. Agents can only propose, and a proposal that
// would bring back something rejected, superseded or retired is refused by lineage, not by guess.
import { fold, type EntryView } from "./fold";
import { citesWithin, digest, fingerprint, overlap, sameContent, SIMILAR, wordSet, writeKey } from "./identity";
import type { Agent, Author, EntryFile, Event, Evidence, Kind, MemoryMode, Origin, Person, Ref } from "./schema";

export type Write =
  | { type: "record"; by: Person; space: string; kind: Kind; text: string; evidence: Evidence[]; targets?: string[]; origin?: Origin }
  | { type: "propose"; by: Agent; space: string; kind: Kind; text: string; evidence: Evidence[]; targets?: string[]; revise?: Ref; merge?: Ref[] }
  | { type: "accept"; by: Person; entryId: string; proposalId: string }
  | { type: "reject"; by: Person; entryId: string; proposalId: string; reason: string }
  | { type: "correct"; by: Person; entryId: string; base: number; text: string; evidence: Evidence[] }
  | { type: "merge"; by: Person; entryId: string; base: number; from: Ref[]; text: string; evidence: Evidence[] }
  | { type: "retire"; by: Person; entryId: string; base: number; reason?: string }
  | { type: "resolve"; by: Person; entryId: string; base: number; note?: string };

export type Refusal =
  | { code: "invalid"; message: string }
  | { code: "not_found"; entryId: string }
  | { code: "stale_base"; entryId: string; base: number; current: number }
  | { code: "already_current"; entryId: string; version: number }
  | { code: "already_rejected"; entryId: string; proposalId: string; reason: string }
  | { code: "already_superseded"; entryId: string; version: number; current: Ref; currentState: "active" | "retired" }
  | { code: "already_retired"; entryId: string; version: number };

export type Done = {
  status: "recorded" | "backed" | "proposed" | "accepted" | "rejected" | "corrected" | "merged" | "retired" | "resolved" | "unchanged";
  entryId: string;
  version: number;
  proposalId?: string;
  similarTo?: Ref[];
  revertsTo?: number;
  /** The whole new content of every file to save, written together or not at all. */
  changed: EntryFile[];
};

export type Outcome = ({ ok: true } & Done) | ({ ok: false } & Refusal);

export type WriteContext = { now: string; newId: (prefix: "k" | "p") => string; memory?: MemoryMode };

const refuse = (refusal: Refusal): Outcome => ({ ok: false, ...refusal });
const done = (result: Done): Outcome => ({ ok: true, ...result });

function append(file: EntryFile, event: Event): EntryFile {
  return { ...file, events: [...file.events, event] };
}

function hasKey(file: EntryFile, key: string): boolean {
  return file.events.some((event) => event.key === key);
}

type Space = { files: Map<string, EntryFile>; views: Map<string, EntryView> };

function spaceOf(files: readonly EntryFile[], space: string): Space {
  const inSpace = files.filter((file) => file.space === space).sort((a, b) => a.id.localeCompare(b.id));
  return { files: new Map(inSpace.map((file) => [file.id, file])), views: new Map(inSpace.map((file) => [file.id, fold(file)])) };
}

function checkTargets(kind: Kind, targets: readonly string[], space: Space): Refusal | null {
  if (kind !== "objection") return targets.length ? { code: "invalid", message: "Only an objection has targets." } : null;
  if (!targets.length) return { code: "invalid", message: "An objection names the entries it disputes." };
  for (const id of targets) if (space.views.get(id)?.state !== "active") return { code: "not_found", entryId: id };
  return null;
}

/** An entry that must still be at the version the writer read. */
function checkCurrent(space: Space, ref: Ref): Refusal | null {
  const view = space.views.get(ref.entryId);
  if (!view) return { code: "not_found", entryId: ref.entryId };
  if (view.state === "retired") return { code: "already_retired", entryId: view.id, version: view.version };
  if (view.state !== "active") return { code: "invalid", message: `Entry ${view.id} has no adopted version yet.` };
  if (view.version !== ref.version) return { code: "stale_base", entryId: view.id, base: ref.version, current: view.version };
  return null;
}

function checkMerge(space: Space, into: EntryView, from: readonly Ref[]): Refusal | null {
  for (const ref of from) {
    if (ref.entryId === into.id) return { code: "invalid", message: "An entry can't be merged into itself." };
    const problem = checkCurrent(space, ref);
    if (problem) return problem;
    if (space.views.get(ref.entryId)?.kind !== into.kind) return { code: "invalid", message: "Only entries of the same kind can be merged." };
  }
  return null;
}

/**
 * Lineage for a proposal's text: is it already current, already rejected, or a version a person
 * replaced or retired? A proposal that revises entry X may bring back one of X's own earlier
 * versions, because it names the version it read and a person still has to accept it.
 */
function lineage(space: Space, kind: Kind, text: string, revise: Ref | undefined): { refusal: Refusal } | { revertsTo?: number } {
  const print = fingerprint(kind, text);
  const same = (view: EntryView, words: string) => fingerprint(view.kind, words) === print;
  const views = [...space.views.values()];

  for (const view of views) if (view.state === "active" && view.current && same(view, view.current.text)) return { refusal: { code: "already_current", entryId: view.id, version: view.version } };
  for (const view of views) for (const rejection of view.rejected) {
    if (same(view, rejection.text)) return { refusal: { code: "already_rejected", entryId: view.id, proposalId: rejection.proposalId, reason: rejection.reason } };
  }
  let revertsTo: number | undefined;
  for (const view of views) {
    const ended = view.state === "retired";
    const replaced = ended ? view.history : view.history.slice(0, -1);
    for (const version of replaced) {
      if (!same(view, version.text)) continue;
      if (!ended && revise?.entryId === view.id) {
        revertsTo = version.version;
        continue;
      }
      const last = version.version === view.version;
      if (ended && last && !view.ended?.mergedInto) return { refusal: { code: "already_retired", entryId: view.id, version: version.version } };
      const current = ended && view.ended?.mergedInto ? view.ended.mergedInto : { entryId: view.id, version: view.version };
      const currentState = space.views.get(current.entryId)?.state === "active" ? "active" : "retired";
      return { refusal: { code: "already_superseded", entryId: view.id, version: version.version, current, currentState } };
    }
  }
  return revertsTo === undefined ? {} : { revertsTo };
}

const isPerson = (author: Author, id: string) => author.kind === "person" && author.id === id;

/**
 * An active entry that already says exactly this, with at least these citations. Someone recording
 * it again stands behind it, so the entry gains a backer instead of a copy. Words with a citation
 * the entry lacks stay a new entry, so no evidence is dropped.
 */
function alreadySaid(space: Space, write: Extract<Write, { type: "record" }>, targets: readonly string[]): EntryView | undefined {
  if (write.origin) return undefined;
  const print = fingerprint(write.kind, write.text);
  return [...space.views.values()].find((view) => view.state === "active" && view.current && fingerprint(view.kind, view.current.text) === print && digest(view.targets) === digest(targets) && citesWithin(write.evidence, view.current.evidence));
}

/** The idempotency key of a record, with its targets sorted. */
export function recordKey(write: Extract<Write, { type: "record" }>, targets: readonly string[]): string {
  return writeKey({ type: "record", by: write.by.id, space: write.space, kind: write.kind, text: write.text, evidence: write.evidence, extra: [targets, write.origin?.noteId ?? null] });
}

/** The idempotency key of a proposal, with its targets sorted. */
export function proposeKey(write: Extract<Write, { type: "propose" }>, targets: readonly string[]): string {
  return writeKey({ type: "propose", by: write.by.name, space: write.space, entryId: write.revise?.entryId, base: write.revise?.version, kind: write.kind, text: write.text, evidence: write.evidence, extra: [targets, write.merge ?? null] });
}

function record(files: readonly EntryFile[], write: Extract<Write, { type: "record" }>, ctx: WriteContext): Outcome {
  const space = spaceOf(files, write.space);
  const targets = [...(write.targets ?? [])].sort();
  const problem = checkTargets(write.kind, targets, space);
  if (problem) return refuse(problem);
  const key = recordKey(write, targets);
  /** Words that stand now come first: someone who backed them, saw them corrected and sees them back can back them again. */
  const said = alreadySaid(space, write, targets);
  const file = said && space.files.get(said.id);
  if (said?.current && file) {
    const known = [said.current.author, said.current.adoptedBy, ...said.current.backers].some((author) => isPerson(author, write.by.id));
    if (known) return done({ status: "unchanged", entryId: said.id, version: said.version, changed: [] });
    return done({ status: "backed", entryId: said.id, version: said.version, changed: [append(file, { type: "back", key, at: ctx.now, by: write.by, base: said.version })] });
  }
  /** Their own words, replaced, retired or merged away since: a late retry, so it doesn't bring them back as a new entry. */
  for (const [id, written] of space.files) {
    const view = space.views.get(id);
    if (view && hasKey(written, key)) return done({ status: "unchanged", entryId: id, version: view.version, changed: [] });
  }
  const id = ctx.newId("k");
  const event: Event = { type: "record", key, at: ctx.now, by: write.by, author: write.origin?.author ?? write.by, text: write.text, evidence: write.evidence, ...(write.origin ? { origin: write.origin } : {}) };
  return done({ status: "recorded", entryId: id, version: 1, changed: [{ schemaVersion: 1, id, space: write.space, kind: write.kind, targets, events: [event] }] });
}

function propose(files: readonly EntryFile[], write: Extract<Write, { type: "propose" }>, ctx: WriteContext): Outcome {
  if (write.by.kind !== "agent") return refuse({ code: "invalid", message: "A person records or corrects knowledge; proposals come from agents." });
  const space = spaceOf(files, write.space);
  const targets = [...(write.targets ?? [])].sort();
  const key = proposeKey(write, targets);

  for (const [id, file] of space.files) {
    const event = file.events.find((e) => e.key === key && e.type === "propose");
    const view = space.views.get(id);
    if (event?.type === "propose" && view?.pending.some((p) => p.proposalId === event.proposalId)) {
      return done({ status: "unchanged", entryId: id, version: view.version, proposalId: event.proposalId, changed: [] });
    }
  }

  let target: EntryView | undefined;
  if (write.revise) {
    const problem = checkCurrent(space, write.revise);
    if (problem) return refuse(problem);
    target = space.views.get(write.revise.entryId);
    if (!target) return refuse({ code: "not_found", entryId: write.revise.entryId });
    if (target.kind !== write.kind) return refuse({ code: "invalid", message: `Entry ${target.id} is a ${target.kind}, not a ${write.kind}.` });
    if (targets.length) return refuse({ code: "invalid", message: "A revision keeps the entry's targets." });
  } else {
    if (write.merge) return refuse({ code: "invalid", message: "A merge revises the entry the others merge into." });
    const problem = checkTargets(write.kind, targets, space);
    if (problem) return refuse(problem);
  }
  if (target && write.merge) {
    const problem = checkMerge(space, target, write.merge);
    if (problem) return refuse(problem);
  }

  const traced = lineage(space, write.kind, write.text, write.revise);
  if ("refusal" in traced) return refuse(traced.refusal);

  const print = fingerprint(write.kind, write.text);
  for (const view of space.views.values()) {
    if (view.state === "retired" || view.state === "rejected") continue;
    const waiting = view.pending.find((p) => fingerprint(view.kind, p.text) === print);
    if (waiting) return done({ status: "unchanged", entryId: view.id, version: view.version, proposalId: waiting.proposalId, changed: [] });
  }

  const skip = new Set([target?.id, ...(write.merge ?? []).map((ref) => ref.entryId)]);
  const said = wordSet(write.text);
  const similarTo = [...space.views.values()]
    .filter((view) => view.state === "active" && view.current && !skip.has(view.id))
    .map((view) => ({ view, score: overlap(wordSet(view.current?.text ?? ""), said) }))
    .filter(({ score }) => score >= SIMILAR)
    .sort((a, b) => b.score - a.score || a.view.id.localeCompare(b.view.id))
    .map(({ view }) => ({ entryId: view.id, version: view.version }));

  const proposalId = ctx.newId("p");
  const eligible = ctx.memory === "automatic" ||
    (ctx.memory === "balanced" && !similarTo.length && (write.kind === "lesson" || write.kind === "preference"));
  const inference = eligible && write.evidence.length > 0 && !target && !write.merge;
  const event: Event = {
    type: "propose",
    ...(inference ? { inference: true } : {}),
    key,
    at: ctx.now,
    by: write.by,
    proposalId,
    text: write.text,
    evidence: write.evidence,
    ...(target ? { base: target.version } : {}),
    ...(write.merge ? { merge: write.merge } : {}),
    ...(similarTo.length ? { similarTo } : {}),
    ...("revertsTo" in traced && traced.revertsTo !== undefined ? { revertsTo: traced.revertsTo } : {}),
  };
  const flags = { ...(similarTo.length ? { similarTo } : {}), ...("revertsTo" in traced && traced.revertsTo !== undefined ? { revertsTo: traced.revertsTo } : {}) };
  if (target) {
    const file = space.files.get(target.id);
    if (!file) return refuse({ code: "not_found", entryId: target.id });
    return done({ status: "proposed", entryId: target.id, version: target.version, proposalId, ...flags, changed: [append(file, event)] });
  }
  const id = ctx.newId("k");
  return done({ status: "proposed", entryId: id, version: 0, proposalId, ...flags, changed: [{ schemaVersion: 1, id, space: write.space, kind: write.kind, targets, events: [event] }] });
}

type EntryWrite = Exclude<Write, { type: "record" | "propose" }>;

function onEntry(files: readonly EntryFile[], write: EntryWrite, ctx: WriteContext): Outcome {
  const found = files.find((file) => file.id === write.entryId);
  if (!found) return refuse({ code: "not_found", entryId: write.entryId });
  const space = spaceOf(files, found.space);
  const file = space.files.get(found.id);
  const view = space.views.get(found.id);
  if (!file || !view) return refuse({ code: "not_found", entryId: write.entryId });
  const base = { at: ctx.now, by: write.by };
  const unchanged = () => done({ status: "unchanged", entryId: view.id, version: view.version, changed: [] });

  switch (write.type) {
    case "accept": {
      const key = writeKey({ type: "accept", by: "person", space: file.space, entryId: file.id, extra: write.proposalId });
      if (hasKey(file, key)) return unchanged();
      const proposal = view.pending.find((p) => p.proposalId === write.proposalId);
      if (!proposal) return refuse({ code: "invalid", message: `Proposal ${write.proposalId} isn't waiting on entry ${file.id}.` });
      if (proposal.base !== undefined) {
        const problem = checkCurrent(space, { entryId: view.id, version: proposal.base });
        if (problem) return refuse(problem);
      }
      if (proposal.merge) {
        const problem = checkMerge(space, view, proposal.merge);
        if (problem) return refuse(problem);
      }
      const version = view.version + 1;
      const merged = (proposal.merge ?? []).flatMap((ref) => {
        const other = space.files.get(ref.entryId);
        const retire: Event = { type: "retire", key: writeKey({ type: "retire", by: "person", space: file.space, entryId: ref.entryId, base: ref.version, extra: write.proposalId }), ...base, base: ref.version, mergedInto: { entryId: file.id, version } };
        return other ? [append(other, retire)] : [];
      });
      const accepted = append(file, { type: "accept", key, ...base, proposalId: proposal.proposalId });
      return done({ status: proposal.merge ? "merged" : "accepted", entryId: file.id, version, proposalId: proposal.proposalId, changed: [accepted, ...merged] });
    }
    case "reject": {
      if (view.rejected.some((r) => r.proposalId === write.proposalId)) return unchanged();
      if (!view.pending.some((p) => p.proposalId === write.proposalId)) return refuse({ code: "invalid", message: `Proposal ${write.proposalId} isn't waiting on entry ${file.id}.` });
      const key = writeKey({ type: "reject", by: "person", space: file.space, entryId: file.id, extra: write.proposalId });
      return done({ status: "rejected", entryId: file.id, version: view.version, proposalId: write.proposalId, changed: [append(file, { type: "reject", key, ...base, proposalId: write.proposalId, reason: write.reason })] });
    }
    case "correct":
    case "merge": {
      const from = write.type === "merge" ? write.from : [];
      const key = writeKey({ type: write.type, by: write.by.id, space: file.space, entryId: file.id, base: write.base, text: write.text, evidence: write.evidence, extra: from });
      if (hasKey(file, key)) return unchanged();
      const problem = checkCurrent(space, { entryId: file.id, version: write.base });
      if (problem) return refuse(problem);
      if (write.type === "correct" && view.current && sameContent(view.current, write)) return unchanged();
      if (write.type === "merge") {
        const mergeProblem = checkMerge(space, view, from);
        if (mergeProblem) return refuse(mergeProblem);
      }
      const version = view.version + 1;
      const event: Event =
        write.type === "merge"
          ? { type: "merge", key, ...base, base: write.base, from, text: write.text, evidence: write.evidence }
          : { type: "correct", key, ...base, base: write.base, text: write.text, evidence: write.evidence };
      const merged = from.flatMap((ref) => {
        const other = space.files.get(ref.entryId);
        const retire: Event = { type: "retire", key: writeKey({ type: "retire", by: "person", space: file.space, entryId: ref.entryId, base: ref.version, extra: key }), ...base, base: ref.version, mergedInto: { entryId: file.id, version } };
        return other ? [append(other, retire)] : [];
      });
      return done({ status: write.type === "merge" ? "merged" : "corrected", entryId: file.id, version, changed: [append(file, event), ...merged] });
    }
    case "retire":
    case "resolve": {
      if (write.type === "resolve" && view.kind !== "objection") return refuse({ code: "invalid", message: "Only an objection can be resolved." });
      const reason = write.type === "resolve" ? "resolved" : "retired";
      if (view.state === "retired" && view.ended?.reason === reason) return unchanged();
      const problem = checkCurrent(space, { entryId: file.id, version: write.base });
      if (problem) return refuse(problem);
      const key = writeKey({ type: write.type, by: "person", space: file.space, entryId: file.id, base: write.base });
      const event: Event =
        write.type === "resolve"
          ? { type: "resolve", key, ...base, base: write.base, ...(write.note ? { note: write.note } : {}) }
          : { type: "retire", key, ...base, base: write.base, ...(write.reason ? { reason: write.reason } : {}) };
      return done({ status: reason, entryId: file.id, version: view.version, changed: [append(file, event)] });
    }
  }
}

export function applyWrite(files: readonly EntryFile[], write: Write, ctx: WriteContext): Outcome {
  if (write.type === "record") return record(files, write, ctx);
  if (write.type === "propose") return propose(files, write, ctx);
  return onEntry(files, write, ctx);
}
