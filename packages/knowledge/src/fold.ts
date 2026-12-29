// Replays an entry's events into what people and agents read: the current adopted version, every
// earlier version, waiting proposals and rejected ones. Events were checked by `applyWrite` when
// they were written, so an event that doesn't fit here means the file was changed by hand.
import type { Author, EntryFile, EventOf, Evidence, Kind, Origin, Ref } from "./schema";

export type Version = {
  version: number;
  text: string;
  evidence: Evidence[];
  /** Who wrote the words: a person, or the agent whose proposal or note was adopted. */
  author: Author;
  /** The person who made this the current version. */
  adoptedBy: Author;
  at: string;
  via: "record" | "accept" | "correct" | "merge";
  proposalId?: string;
  origin?: Origin;
  /** Other people who recorded these same words. A correction starts again with none. */
  backers: Author[];
};

export type Proposal = {
  inference?: true;
  proposalId: string;
  text: string;
  evidence: Evidence[];
  by: Author;
  at: string;
  base?: number;
  merge?: Ref[];
  similarTo?: Ref[];
  revertsTo?: number;
};

export type Rejection = Proposal & { reason: string; rejectedBy: Author; rejectedAt: string };

export type Ending = { reason: "retired" | "merged" | "resolved"; by: Author; at: string; note?: string; mergedInto?: Ref };

export type EntryView = {
  id: string;
  space: string;
  kind: Kind;
  targets: string[];
  /** `proposed` and `rejected` entries never had an adopted version. */
  state: "proposed" | "active" | "retired" | "rejected";
  version: number;
  current: Version | null;
  history: Version[];
  pending: Proposal[];
  rejected: Rejection[];
  ended: Ending | null;
};

function broken(file: EntryFile, message: string): never {
  throw new Error(`Knowledge entry ${file.id} can't be read: ${message}`);
}

/** An inference is retrievable but has no adopted version. A person's disposition ends that state. */
export function inferenceOf(view: EntryView) {
  if (view.state !== "proposed") return;
  return view.pending.find(proposal => proposal.inference && proposal.by.kind === "agent");
}

function proposalOf(event: EventOf<"propose">): Proposal {
  const { key: _key, type: _type, ...proposal } = event;
  return proposal;
}

export function fold(file: EntryFile): EntryView {
  const view: EntryView = {
    id: file.id,
    space: file.space,
    kind: file.kind,
    targets: file.targets,
    state: "proposed",
    version: 0,
    current: null,
    history: [],
    pending: [],
    rejected: [],
    ended: null,
  };

  const adopt = (version: Omit<Version, "version" | "backers">) => {
    const next: Version = { ...version, version: view.history.length + 1, backers: [] };
    view.history.push(next);
    view.current = next;
    view.version = next.version;
    view.state = "active";
  };
  const take = (proposalId: string): Proposal => {
    const index = view.pending.findIndex((p) => p.proposalId === proposalId);
    const proposal = view.pending[index];
    if (!proposal) broken(file, `proposal ${proposalId} isn't waiting`);
    view.pending.splice(index, 1);
    return proposal;
  };
  const requireActive = (event: { type: string; base?: number }) => {
    if (view.state !== "active") broken(file, `${event.type} on an entry that is ${view.state}`);
    if (event.base !== undefined && event.base !== view.version) broken(file, `${event.type} based on version ${event.base}, not ${view.version}`);
  };

  for (const event of file.events) {
    switch (event.type) {
      case "record":
        if (view.history.length) broken(file, "a second record");
        adopt({ text: event.text, evidence: event.evidence, author: event.author, adoptedBy: event.by, at: event.at, via: "record", ...(event.origin ? { origin: event.origin } : {}) });
        break;
      case "propose":
        if (view.state === "retired" || view.state === "rejected") broken(file, `a proposal on an entry that is ${view.state}`);
        view.pending.push(proposalOf(event));
        break;
      case "accept": {
        const proposal = take(event.proposalId);
        if (proposal.base !== undefined) requireActive({ type: "accept", base: proposal.base });
        adopt({ text: proposal.text, evidence: proposal.evidence, author: proposal.by, adoptedBy: event.by, at: event.at, via: proposal.merge ? "merge" : "accept", proposalId: proposal.proposalId });
        break;
      }
      case "reject": {
        const proposal = take(event.proposalId);
        view.rejected.push({ ...proposal, reason: event.reason, rejectedBy: event.by, rejectedAt: event.at });
        if (view.state === "proposed" && view.pending.length === 0) view.state = "rejected";
        break;
      }
      case "correct":
      case "merge":
        requireActive(event);
        adopt({ text: event.text, evidence: event.evidence, author: event.by, adoptedBy: event.by, at: event.at, via: event.type });
        break;
      case "retire":
        requireActive(event);
        view.state = "retired";
        view.ended = { reason: event.mergedInto ? "merged" : "retired", by: event.by, at: event.at, ...(event.reason ? { note: event.reason } : {}), ...(event.mergedInto ? { mergedInto: event.mergedInto } : {}) };
        break;
      case "resolve":
        requireActive(event);
        if (view.kind !== "objection") broken(file, "only an objection can be resolved");
        view.state = "retired";
        view.ended = { reason: "resolved", by: event.by, at: event.at, ...(event.note ? { note: event.note } : {}) };
        break;
      case "back":
        requireActive(event);
        view.current?.backers.push(event.by);
        break;
    }
  }
  return view;
}
