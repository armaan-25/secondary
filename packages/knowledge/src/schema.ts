// What a knowledge entry file holds on disk: an append-only list of events. Every other shape in
// this package is derived from these by `fold`, so a file read back after a restart gives the same
// entry, history and lineage it had before.
import { z } from "zod";

export const KINDS = ["decision", "constraint", "preference", "lesson", "objection"] as const;
export const KindSchema = z.enum(KINDS);
export type Kind = z.infer<typeof KindSchema>;

export const MemoryModeSchema = z.enum(["manual", "balanced", "automatic"]);
export type MemoryMode = z.infer<typeof MemoryModeSchema>;

/** A person's id in a shared space, such as "ana". An id names who wrote what in an entry's history. */
export const PERSON_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const PersonIdSchema = z.string().regex(PERSON_ID);

/** Every write names its person. An agent is named by its token, and `for` is the person it acts for. */
export const AuthorSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("person"), id: PersonIdSchema }),
  z.object({ kind: z.literal("agent"), name: z.string().min(1).max(100), for: PersonIdSchema.optional() }),
]);
export type Author = z.infer<typeof AuthorSchema>;
export type Person = Extract<Author, { kind: "person" }>;
export type Agent = Extract<Author, { kind: "agent" }>;

export const SourceId = z.string().regex(/^s-[0-9a-f]{12}$/);
export const EvidenceRef = z.union([SourceId, z.string().regex(/^k-[0-9a-f]{12}@[1-9][0-9]{0,9}$/)]);
export const Discussion = z.enum(["question", "handoff"]);
export const Health = z.enum(["broken", "outdated", "verified"]);
export const NoteEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("answer"), ref: EvidenceRef }),
  z.object({ type: z.literal("reopen") }),
  z.object({ type: z.literal("flag"), status: Health }),
]);

type Annotated = { notes: { event?: z.infer<typeof NoteEvent>; at: string }[] };

/** A later answer, reopening or health check supersedes only the same kind of report. */
export function sourceState(source: Annotated) {
  let answer: string | undefined;
  let health: z.infer<typeof Health> | undefined;
  let checked: string | undefined;
  for (const { event, at } of source.notes) {
    if (event?.type === "answer") answer = event.ref;
    if (event?.type === "reopen") answer = undefined;
    if (event?.type === "flag") {
      health = event.status;
      checked = at;
    }
  }
  return { answer, health, checked };
}

/** Only an explicit version reference creates a dependency. Topic similarity never does. */
export function changedReferences(text: string, lookup: (id: string) => { state: string; version: number } | undefined): string[] {
  if (!text.includes("@")) return [];
  const warnings = new Set<string>();
  for (const [ref, id, version] of text.matchAll(/\b(k-[0-9a-f]{12})@([1-9][0-9]{0,9})\b/g)) {
    const current = lookup(id!);
    if (!current || current.state !== "active") warnings.add(ref + " unavailable");
    else if (current.version !== Number(version)) warnings.add(ref + " now v" + current.version);
  }
  return [...warnings];
}

type LookupEntry = (id: string) => {
  state: string;
  version: number;
  current?: { text: string; evidence: readonly { saveId: string }[] } | null;
} | undefined;

/** Check the pinned answer and its immediate evidence. A citation can point back to the question. */
export function answerWarning(answer: string, findSource: (id: string) => Annotated | undefined, findEntry: LookupEntry): string | undefined {
  const [id, version] = answer.split("@");
  const checked = (id: string) => {
    const target = findSource(id);
    if (!target) return "withdrawn";
    const status = sourceState(target).health;
    return status && status !== "verified" ? `reported ${status}` : undefined;
  };
  if (!version) {
    const reason = checked(id!);
    return reason && "answer " + reason;
  }
  const entry = findEntry(id!);
  if (entry?.state !== "active" || entry.version !== Number(version)) return `answer ${answer} superseded or retired`;
  for (const { saveId } of entry.current?.evidence ?? []) {
    const reason = checked(saveId);
    if (reason) return `answer ${answer} evidence ${reason}`;
  }
  const [changed] = changedReferences(entry.current?.text ?? "", findEntry);
  return changed && `answer ${answer} depends on ${changed}`;
}

/** Resolve against the viewer's own authorized snapshot, never a cached copy of the answer. */
export function evidenceWarning(source: Annotated, findSource: (id: string) => Annotated | undefined,
  findEntry: LookupEntry): string | undefined {
  const { health, answer } = sourceState(source);
  if (health && health !== "verified") return `reported ${health}`;
  return answer && answerWarning(answer, findSource, findEntry);
}

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
export const ENTRY_ID = /^k-[0-9a-f]{12}$/;
export const PROPOSAL_ID = /^p-[0-9a-f]{12}$/;
const EntryId = z.string().regex(ENTRY_ID);
const ProposalId = z.string().regex(PROPOSAL_ID);
const Text = z.string().trim().min(1).max(4_000);

/**
 * A pointer at a saved source. `sourceVersion` pins what the source was when it was cited, so a
 * later change shows up as stale evidence. A quote is the author's own excerpt, not checked
 * against the page, because Secondary stores no page text.
 */
export const EvidenceSchema = z.object({
  saveId: z.string().min(1),
  sourceVersion: Digest,
  quote: z.string().trim().min(1).max(2_000).optional(),
  locator: z.string().trim().min(1).max(200).optional(),
});
export type Evidence = z.infer<typeof EvidenceSchema>;

export const RefSchema = z.object({ entryId: EntryId, version: z.number().int().min(1) });
export type Ref = z.infer<typeof RefSchema>;

/** A note a person promoted into knowledge. The note's own author stays the author of the words. */
export const OriginSchema = z.object({ noteId: z.string().min(1), noteDigest: Digest, author: AuthorSchema });
export type Origin = z.infer<typeof OriginSchema>;

const Base = { key: Digest, at: z.iso.datetime(), by: AuthorSchema };

export const EventSchema = z.discriminatedUnion("type", [
  z.object({ ...Base, type: z.literal("record"), author: AuthorSchema, text: Text, evidence: z.array(EvidenceSchema), origin: OriginSchema.optional() }),
  z.object({
    ...Base,
    type: z.literal("propose"),
    inference: z.literal(true).optional(),
    proposalId: ProposalId,
    text: Text,
    evidence: z.array(EvidenceSchema),
    base: z.number().int().min(1).optional(),
    merge: z.array(RefSchema).optional(),
    similarTo: z.array(RefSchema).optional(),
    revertsTo: z.number().int().min(1).optional(),
  }),
  z.object({ ...Base, type: z.literal("accept"), proposalId: ProposalId }),
  z.object({ ...Base, type: z.literal("reject"), proposalId: ProposalId, reason: Text }),
  z.object({ ...Base, type: z.literal("correct"), base: z.number().int().min(1), text: Text, evidence: z.array(EvidenceSchema) }),
  z.object({ ...Base, type: z.literal("merge"), base: z.number().int().min(1), from: z.array(RefSchema).min(1), text: Text, evidence: z.array(EvidenceSchema) }),
  z.object({ ...Base, type: z.literal("retire"), base: z.number().int().min(1), reason: Text.optional(), mergedInto: RefSchema.optional() }),
  z.object({ ...Base, type: z.literal("resolve"), base: z.number().int().min(1), note: Text.optional() }),
  /** Another person recorded the same words with nothing new to cite: one entry, with everyone who stands behind it. */
  z.object({ ...Base, type: z.literal("back"), base: z.number().int().min(1) }),
]);
export type Event = z.infer<typeof EventSchema>;
export type EventOf<T extends Event["type"]> = Extract<Event, { type: T }>;

export const EntryFileSchema = z.object({
  schemaVersion: z.literal(1),
  id: EntryId,
  space: z.string().min(1),
  kind: KindSchema,
  /** The entries an objection disputes. Empty for every other kind. */
  targets: z.array(EntryId),
  events: z.array(EventSchema).min(1),
});
export type EntryFile = z.infer<typeof EntryFileSchema>;
