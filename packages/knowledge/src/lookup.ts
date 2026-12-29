// What a store looks entries up by, so a write reads the few entries it can depend on instead of
// every entry in the space. `lookupTerms` is what a store indexes for each entry, and `writeNeeds`
// what one write asks for, in the same terms. `applyWrite` given only the entries found, and the
// entries they name (`entryRefs`), returns what it would given them all: every rule in it that reads
// an entry it wasn't pointed at matches on one of these terms.
import { fold } from "./fold";
import { fingerprint, SIMILAR, wordSet } from "./identity";
import type { EntryFile } from "./schema";
import { proposeKey, recordKey, type Write } from "./writes";

const KEY = "k:";
const PRINT = "p:";
const CITE = "c:";
const WORD = "w:";

/** The term for entries that cite this source anywhere in their history. */
export const citeTerm = (saveId: string) => `${CITE}${saveId}`;

/**
 * An entry's terms: each event's key, the fingerprint of every text it has held or been proposed,
 * every source it has cited, and while it's active, each word of its current text.
 */
export function lookupTerms(file: EntryFile): string[] {
  const terms = new Set<string>();
  for (const event of file.events) {
    terms.add(`${KEY}${event.key}`);
    if ("text" in event) terms.add(`${PRINT}${fingerprint(file.kind, event.text)}`);
    if ("evidence" in event) for (const evidence of event.evidence) terms.add(citeTerm(evidence.saveId));
  }
  const view = fold(file);
  if (view.state === "active" && view.current) for (const word of wordSet(view.current.text)) terms.add(`${WORD}${word}`);
  return [...terms];
}

/** Entries an entry names: those merged into it, or the one it was merged into. Reading an entry, a write may read these. */
export function entryRefs(file: EntryFile): string[] {
  return file.events.flatMap((event) => {
    if (event.type === "propose") return (event.merge ?? []).map((ref) => ref.entryId);
    if (event.type === "merge") return event.from.map((ref) => ref.entryId);
    if (event.type === "retire" && event.mergedInto) return [event.mergedInto.entryId];
    return [];
  });
}

/**
 * The entries a write can depend on: those it names (`ids`), those with any of `terms` (the same
 * write sent before, or the same words anywhere in an entry's lineage), and for a proposal, active
 * entries with at least `similar.atLeast` of `similar.terms`, the fewest shared words that can reach
 * `SIMILAR` overlap.
 */
export function writeNeeds(write: Write): { ids: string[]; terms: string[]; similar?: { terms: string[]; atLeast: number } } {
  if (write.type === "record") {
    const targets = [...(write.targets ?? [])].sort();
    return { ids: targets, terms: [`${KEY}${recordKey(write, targets)}`, `${PRINT}${fingerprint(write.kind, write.text)}`] };
  }
  if (write.type === "propose") {
    const targets = [...(write.targets ?? [])].sort();
    const words = [...wordSet(write.text)];
    return {
      ids: [...targets, ...(write.revise ? [write.revise.entryId] : []), ...(write.merge ?? []).map((ref) => ref.entryId)],
      terms: [`${KEY}${proposeKey(write, targets)}`, `${PRINT}${fingerprint(write.kind, write.text)}`],
      /** Overlap is shared / (all words of both), so reaching SIMILAR takes sharing at least that share of this text's words. */
      similar: { terms: words.map((word) => `${WORD}${word}`), atLeast: Math.max(1, Math.ceil(SIMILAR * words.length - 1e-9)) },
    };
  }
  return { ids: [write.entryId, ...(write.type === "merge" ? write.from.map((ref) => ref.entryId) : [])], terms: [] };
}
