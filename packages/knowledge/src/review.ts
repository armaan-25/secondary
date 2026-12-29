// What needs a person's attention, and what a reader may see. Both are computed when asked, from
// the entries and the current state of their sources, so nothing here is stored or scheduled.
import type { EntryView, Proposal, Version } from "./fold";
import { overlap, SIMILAR, wordSet } from "./identity";
import type { Evidence, Kind, Ref } from "./schema";

/** A cited source as it is now. `inSpace` is membership of the entry's own space. */
export type SourceState = { saveId: string; present: boolean; inSpace: boolean; sourceVersion: string };
export type EvidenceStatus = "ok" | "changed" | "removed" | "outside_space";

export function evidenceStatus(evidence: Evidence, source: SourceState | undefined): EvidenceStatus {
  if (!source?.present) return "removed";
  if (!source.inSpace) return "outside_space";
  return source.sourceVersion === evidence.sourceVersion ? "ok" : "changed";
}

export function staleEvidence(version: Version, sources: ReadonlyMap<string, SourceState>): { saveId: string; status: Exclude<EvidenceStatus, "ok"> }[] {
  return version.evidence.flatMap((evidence) => {
    const status = evidenceStatus(evidence, sources.get(evidence.saveId));
    return status === "ok" ? [] : [{ saveId: evidence.saveId, status }];
  });
}

export type ReviewItem =
  | { type: "proposal"; entryId: string; kind: Kind; version: number; proposal: Proposal; newEntry: boolean }
  | { type: "stale_evidence"; entryId: string; kind: Kind; version: number; evidence: { saveId: string; status: Exclude<EvidenceStatus, "ok"> }[] }
  | { type: "conflict"; entryId: string; version: number; targets: Ref[] }
  | { type: "possible_duplicate"; entries: [Ref, Ref]; overlap: number };

const ORDER: Record<ReviewItem["type"], number> = { stale_evidence: 0, conflict: 1, proposal: 2, possible_duplicate: 3 };

/** The review inbox for one space: waiting proposals, stale evidence, open conflicts and possible duplicates. */
export function reviewInbox(views: readonly EntryView[], sources: ReadonlyMap<string, SourceState>): ReviewItem[] {
  const byId = new Map(views.map((view) => [view.id, view]));
  const active = views.filter((view) => view.state === "active").sort((a, b) => a.id.localeCompare(b.id));
  const items: ReviewItem[] = [];

  for (const view of views) {
    if (view.state !== "active" && view.state !== "proposed") continue;
    for (const proposal of view.pending) items.push({ type: "proposal", entryId: view.id, kind: view.kind, version: view.version, proposal, newEntry: view.state === "proposed" });
  }
  for (const view of active) {
    if (!view.current) continue;
    const evidence = staleEvidence(view.current, sources);
    if (evidence.length) items.push({ type: "stale_evidence", entryId: view.id, kind: view.kind, version: view.version, evidence });
    if (view.kind === "objection") {
      const targets = view.targets.flatMap((id) => {
        const target = byId.get(id);
        return target?.state === "active" ? [{ entryId: id, version: target.version }] : [];
      });
      items.push({ type: "conflict", entryId: view.id, version: view.version, targets });
    }
  }
  const texts = active.flatMap((view) => (view.current && view.kind !== "objection" ? [{ view, words: wordSet(view.current.text) }] : []));
  const byWord = new Map<string, number[]>();
  for (const [i, { words }] of texts.entries()) {
    for (const word of words) {
      const indices = byWord.get(word) ?? [];
      indices.push(i);
      byWord.set(word, indices);
    }
  }
  for (const [i, { view: left, words }] of texts.entries()) {
    // A qualifying pair shares at least ceil(SIMILAR * size) words. At least one must
    // be in this prefix, whichever words we choose, so start with the rarest.
    const lists = [...words].map(word => byWord.get(word)!).sort((a, b) => a.length - b.length);
    const prefix = words.size - Math.ceil(SIMILAR * words.size) + 1;
    const candidates = new Set<number>();
    for (const list of lists.slice(0, prefix)) {
      for (const j of list) if (j > i && texts[j]?.view.kind === left.kind) candidates.add(j);
    }
    for (const j of [...candidates].sort((a, b) => a - b)) {
      const other = texts[j];
      if (!other) continue;
      const right = other.view;
      /** Two sets can't overlap more than the smaller is of the larger, so most pairs stop here. */
      if (Math.min(words.size, other.words.size) < SIMILAR * Math.max(words.size, other.words.size)) continue;
      const score = overlap(words, other.words);
      if (score >= SIMILAR) items.push({ type: "possible_duplicate", entries: [{ entryId: left.id, version: left.version }, { entryId: right.id, version: right.version }], overlap: Math.round(score * 100) / 100 });
    }
  }
  return items.sort((a, b) => ORDER[a.type] - ORDER[b.type]);
}

export type Withheld = { id: string; kind: Kind; version: number; withheld: "evidence_outside_access" };
export type VisibleVersion = Version | { version: number; withheld: "evidence_outside_access" };
export type VisibleEntry = Omit<EntryView, "history" | "pending" | "rejected"> & { history: VisibleVersion[]; pending: Proposal[]; rejected: EntryView["rejected"] };

const readable = (evidence: readonly Evidence[], canSee: (saveId: string) => boolean) => evidence.every((e) => canSee(e.saveId));

/**
 * What a reader may see of an entry. If the current version cites a source they can't see, the
 * whole entry is withheld: dropping the citation would still leave words derived from it. An
 * earlier version with such a citation is replaced by a marker, and so are proposals.
 */
export function visibleTo(view: EntryView, canSee: (saveId: string) => boolean): VisibleEntry | Withheld {
  if (view.current && !readable(view.current.evidence, canSee)) return { id: view.id, kind: view.kind, version: view.version, withheld: "evidence_outside_access" };
  return {
    ...view,
    history: view.history.map((version) => (readable(version.evidence, canSee) ? version : { version: version.version, withheld: "evidence_outside_access" as const })),
    pending: view.pending.filter((proposal) => readable(proposal.evidence, canSee)),
    rejected: view.rejected.filter((rejection) => readable(rejection.evidence, canSee)),
  };
}

export function isWithheld(entry: VisibleEntry | Withheld): entry is Withheld {
  return "withheld" in entry;
}
