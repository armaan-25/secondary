// A Library of entry files held in memory for tests. Every file is saved as JSON and read back
// through the schema, the way the app's store will, so a write that couldn't survive a restart
// fails here.
import { fold, type EntryView } from "./fold";
import { sourceVersion } from "./identity";
import { type Agent, type EntryFile, EntryFileSchema, type Evidence, type Person } from "./schema";
import { applyWrite, type Outcome, type Write } from "./writes";

export const person: Person = { kind: "person", id: "ana" };
export const other: Person = { kind: "person", id: "ben" };
export const scout: Agent = { kind: "agent", name: "scout" };
export const helper: Agent = { kind: "agent", name: "helper" };

export function versionOf(saveId: string, edit = 0): string {
  return sourceVersion({ url: `https://example.com/${saveId}`, fileHashes: [], text: edit ? `edit ${edit}` : null });
}

export function cite(saveId: string, quote?: string): Evidence {
  return { saveId, sourceVersion: versionOf(saveId), ...(quote ? { quote } : {}) };
}

export function testLibrary() {
  let files: EntryFile[] = [];
  let ids = 0;
  let seconds = 0;
  const write = (input: Write): Outcome => {
    const now = new Date(Date.UTC(2026, 11, 1, 17, 0, seconds++)).toISOString();
    const outcome = applyWrite(files, input, { now, newId: (prefix) => `${prefix}-${(++ids).toString(16).padStart(12, "0")}` });
    if (outcome.ok) {
      for (const file of outcome.changed) {
        const saved = EntryFileSchema.parse(JSON.parse(JSON.stringify(file)));
        files = [...files.filter((existing) => existing.id !== saved.id), saved];
      }
    }
    return outcome;
  };
  const view = (id: string): EntryView => {
    const file = files.find((f) => f.id === id);
    if (!file) throw new Error(`no entry ${id}`);
    return fold(file);
  };
  const ok = (input: Write) => {
    const outcome = write(input);
    if (!outcome.ok) throw new Error(`expected ${input.type} to succeed, got ${JSON.stringify(outcome)}`);
    return outcome;
  };
  return { write, ok, view, views: () => files.map(fold), files: () => files };
}
