// Erases a withdrawn source's own words from an entry. A quote is an excerpt of the source, so it
// goes with it. The entry's text stays: a person wrote it, and its citation still says what was
// cited, by an id that no longer opens anything.
import type { EntryFile, Event, Evidence } from "./schema";

const quotes = (evidence: Evidence, saveId: string) => evidence.saveId === saveId && (evidence.quote !== undefined || evidence.locator !== undefined);

/** The entry with every excerpt of `saveId` removed, or the same object when it held none. */
export function redactSource(file: EntryFile, saveId: string): EntryFile {
  let changed = false;
  const events = file.events.map((event): Event => {
    if (!("evidence" in event) || !event.evidence.some((e) => quotes(e, saveId))) return event;
    changed = true;
    return { ...event, evidence: event.evidence.map((e) => (quotes(e, saveId) ? { saveId: e.saveId, sourceVersion: e.sourceVersion } : e)) };
  });
  return changed ? { ...file, events } : file;
}
