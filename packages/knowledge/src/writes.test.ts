import { describe, expect, it } from "vitest";
import { fold } from "./fold";
import { digest } from "./identity";
import { EntryFileSchema, type Evidence, type Person } from "./schema";
import { cite, helper, other, person, scout, testLibrary } from "./test-library";
import type { Write } from "./writes";

const SPACE = "space-meadow";

function decided(text = "Store each entry as its own file") {
  const library = testLibrary();
  const { entryId } = library.ok({ type: "record", by: person, space: SPACE, kind: "decision", text, evidence: [cite("save-a", "one file per entry")] });
  return { library, id: entryId };
}

describe("corrections keep history", () => {
  it("replaces the current version and keeps the earlier one", () => {
    const { library, id } = decided();
    const corrected = library.ok({ type: "correct", by: person, entryId: id, base: 1, text: "Store entries in the Library's index", evidence: [cite("save-b")] });

    expect(corrected).toMatchObject({ status: "corrected", version: 2 });
    const view = library.view(id);
    expect(view.current).toMatchObject({ version: 2, text: "Store entries in the Library's index", via: "correct" });
    expect(view.history.map((v) => [v.version, v.text])).toEqual([
      [1, "Store each entry as its own file"],
      [2, "Store entries in the Library's index"],
    ]);
  });

  it("refuses a correction made from an outdated version, naming the current one", () => {
    const { library, id } = decided();
    library.ok({ type: "correct", by: person, entryId: id, base: 1, text: "Second wording", evidence: [] });
    expect(library.write({ type: "correct", by: person, entryId: id, base: 1, text: "A competing wording", evidence: [] })).toEqual({ ok: false, code: "stale_base", entryId: id, base: 1, current: 2 });
  });

  it("treats a retried write as done, not as a second change", () => {
    const { library, id } = decided();
    expect(library.write({ type: "record", by: person, space: SPACE, kind: "decision", text: "store each entry as its OWN file", evidence: [cite("save-a", "one file per entry")] })).toMatchObject({ ok: true, status: "unchanged", entryId: id });

    const correct: Write = { type: "correct", by: person, entryId: id, base: 1, text: "Second wording", evidence: [] };
    library.ok(correct);
    expect(library.write(correct)).toMatchObject({ ok: true, status: "unchanged", version: 2 });
    expect(library.view(id).history).toHaveLength(2);
  });

  it("refuses another person's correction from an old version, even with words someone already used", () => {
    const { library, id } = decided();
    library.ok({ type: "correct", by: person, entryId: id, base: 1, text: "Second wording", evidence: [] });
    library.ok({ type: "correct", by: person, entryId: id, base: 2, text: "Third wording", evidence: [] });
    expect(library.write({ type: "correct", by: other, entryId: id, base: 1, text: "Second wording", evidence: [] })).toEqual({ ok: false, code: "stale_base", entryId: id, base: 1, current: 3 });
    expect(library.write({ type: "correct", by: person, entryId: id, base: 1, text: "Second wording", evidence: [] })).toMatchObject({ ok: true, status: "unchanged", version: 3 });
  });
});

describe("a second person recording the same words", () => {
  const again = (by: Person, evidence: Evidence[] = []): Write => ({ type: "record", by, space: SPACE, kind: "decision", text: "store each entry as its own file.", evidence });

  it("backs the entry instead of copying it or losing their name", () => {
    const { library, id } = decided();
    expect(library.write(again(other))).toMatchObject({ ok: true, status: "backed", entryId: id, version: 1 });
    expect(library.view(id)).toMatchObject({ version: 1, current: { author: person, backers: [other] } });
    expect(library.write(again(other))).toMatchObject({ status: "unchanged" });
    expect(library.write(again(person))).toMatchObject({ status: "unchanged" });
    expect(library.files()).toHaveLength(1);
  });

  it("stays a new entry when it cites something the first one doesn't, so no evidence is dropped", () => {
    const { library, id } = decided();
    const result = library.write(again(other, [cite("save-z")]));
    expect(result).toMatchObject({ status: "recorded" });
    expect(result.ok && result.entryId).not.toBe(id);
  });

  it("belongs to the words it backed: a correction starts with none, and a retry after it changes nothing", () => {
    const { library, id } = decided();
    library.ok(again(other));
    library.ok({ type: "correct", by: person, entryId: id, base: 1, text: "Second wording", evidence: [] });
    expect(library.view(id).history.map((v) => v.backers)).toEqual([[other], []]);
    expect(library.write(again(other))).toMatchObject({ status: "unchanged", version: 2 });
  });

  it("backs the words again after a correction brought them back", () => {
    const { library, id } = decided();
    library.ok(again(other));
    library.ok({ type: "correct", by: person, entryId: id, base: 1, text: "Second wording", evidence: [] });
    library.ok({ type: "correct", by: person, entryId: id, base: 2, text: "Store each entry as its own file", evidence: [] });
    expect(library.write(again(other))).toMatchObject({ status: "backed", entryId: id, version: 3 });
    expect(library.view(id).current?.backers).toEqual([other]);
    expect(library.write(again(other))).toMatchObject({ status: "unchanged", version: 3 });
  });

  it("backs it when they cite the same source without the quote, and stays a new entry with a quote of their own", () => {
    const { library, id } = decided();
    expect(library.write(again(other, [cite("save-a")]))).toMatchObject({ status: "backed", entryId: id });
    expect(library.write(again(other, [cite("save-a", "a different excerpt")]))).toMatchObject({ status: "recorded" });
  });
});

describe("proposals", () => {
  it("are not knowledge until a person accepts them", () => {
    const library = testLibrary();
    const proposed = library.ok({ type: "propose", by: scout, space: SPACE, kind: "lesson", text: "Retries need idempotency keys", evidence: [cite("save-a")] });
    expect(library.view(proposed.entryId)).toMatchObject({ state: "proposed", version: 0, current: null });

    library.ok({ type: "accept", by: person, entryId: proposed.entryId, proposalId: proposed.proposalId ?? "" });
    expect(library.view(proposed.entryId).current).toMatchObject({ version: 1, author: scout, adoptedBy: person, via: "accept" });
  });

  it("stay rejected when any agent proposes the same words again", () => {
    const library = testLibrary();
    const proposed = library.ok({ type: "propose", by: scout, space: SPACE, kind: "preference", text: "Use a graph database for links", evidence: [cite("save-a")] });
    library.ok({ type: "reject", by: person, entryId: proposed.entryId, proposalId: proposed.proposalId ?? "", reason: "The index answers these queries already" });

    expect(library.write({ type: "propose", by: helper, space: SPACE, kind: "preference", text: "use a  graph database for links", evidence: [cite("save-z")] })).toEqual({
      ok: false,
      code: "already_rejected",
      entryId: proposed.entryId,
      proposalId: proposed.proposalId,
      reason: "The index answers these queries already",
    });
  });

  it("from a second agent with the same words join the waiting one", () => {
    const library = testLibrary();
    const first = library.ok({ type: "propose", by: scout, space: SPACE, kind: "lesson", text: "Budget context per task", evidence: [] });
    expect(library.write({ type: "propose", by: helper, space: SPACE, kind: "lesson", text: "Budget context per task", evidence: [] })).toMatchObject({ ok: true, status: "unchanged", proposalId: first.proposalId });
    expect(library.views()).toHaveLength(1);
  });

  it("that repeat the current version change nothing", () => {
    const { library, id } = decided();
    expect(library.write({ type: "propose", by: scout, space: SPACE, kind: "decision", text: "Store each entry as its own file", evidence: [] })).toEqual({ ok: false, code: "already_current", entryId: id, version: 1 });
  });

  it("that are only similar are kept and flagged for review, never refused", () => {
    const library = testLibrary();
    const { entryId } = library.ok({ type: "record", by: person, space: SPACE, kind: "decision", text: "Ship the terminal browser before any window work", evidence: [] });
    const flagged = library.ok({ type: "propose", by: scout, space: SPACE, kind: "decision", text: "Ship the terminal browser before the window work", evidence: [] });
    expect(flagged).toMatchObject({ status: "proposed", similarTo: [{ entryId, version: 1 }] });
    expect(library.view(flagged.entryId).pending[0]?.similarTo).toEqual([{ entryId, version: 1 }]);
  });
});

describe("lineage keeps a correction from being undone", () => {
  function corrected() {
    const library = testLibrary();
    const { entryId } = library.ok({ type: "record", by: person, space: SPACE, kind: "decision", text: "Publish every space automatically", evidence: [cite("save-a")] });
    library.ok({ type: "correct", by: person, entryId, base: 1, text: "Publish a space only when its owner asks", evidence: [cite("save-b")] });
    return { library, id: entryId };
  }

  it("refuses a regenerated suggestion that matches a replaced version", () => {
    const { library, id } = corrected();
    expect(library.write({ type: "propose", by: scout, space: SPACE, kind: "decision", text: "Publish every space automatically.", evidence: [] })).toMatchObject({ ok: false, code: "already_superseded" });
    expect(library.write({ type: "propose", by: scout, space: SPACE, kind: "decision", text: "publish every space automatically", evidence: [cite("save-a")] })).toEqual({
      ok: false,
      code: "already_superseded",
      entryId: id,
      version: 1,
      current: { entryId: id, version: 2 },
      currentState: "active",
    });
  });

  it("lets an agent propose going back when it names the version it read, and a person decides", () => {
    const { library, id } = corrected();
    const back = library.ok({ type: "propose", by: scout, space: SPACE, kind: "decision", text: "Publish every space automatically", evidence: [cite("save-a")], revise: { entryId: id, version: 2 } });
    expect(back).toMatchObject({ status: "proposed", revertsTo: 1 });
    library.ok({ type: "accept", by: person, entryId: id, proposalId: back.proposalId ?? "" });
    expect(library.view(id).current).toMatchObject({ version: 3, text: "Publish every space automatically" });
  });

  it("refuses a revision based on an old version", () => {
    const { library, id } = corrected();
    expect(library.write({ type: "propose", by: scout, space: SPACE, kind: "decision", text: "Publish weekly", evidence: [], revise: { entryId: id, version: 1 } })).toEqual({ ok: false, code: "stale_base", entryId: id, base: 1, current: 2 });
  });

  it("refuses to accept a revision when the entry moved on after it was proposed", () => {
    const { library, id } = corrected();
    const waiting = library.ok({ type: "propose", by: scout, space: SPACE, kind: "decision", text: "Publish on request, and say when", evidence: [], revise: { entryId: id, version: 2 } });
    library.ok({ type: "correct", by: person, entryId: id, base: 2, text: "Publish on request, with a dry run first", evidence: [] });
    expect(library.write({ type: "accept", by: person, entryId: id, proposalId: waiting.proposalId ?? "" })).toEqual({ ok: false, code: "stale_base", entryId: id, base: 2, current: 3 });
  });

  it("refuses to bring back a retired entry, and still lets a person record it", () => {
    const { library, id } = decided("Keep a second store for notes");
    library.ok({ type: "retire", by: person, entryId: id, base: 1, reason: "One store is enough" });
    expect(library.write({ type: "propose", by: scout, space: SPACE, kind: "decision", text: "Keep a second store for notes", evidence: [] })).toEqual({ ok: false, code: "already_retired", entryId: id, version: 1 });
    expect(library.write({ type: "record", by: person, space: SPACE, kind: "decision", text: "Keep a second store for notes", evidence: [] })).toMatchObject({ ok: true, status: "recorded" });
  });
});

describe("a record sent again after its entry ended", () => {
  it("is the same write, not a new entry, whether the entry was retired or merged away", () => {
    const { library, id } = decided("Keep a second store for notes");
    const original: Write = { type: "record", by: person, space: SPACE, kind: "decision", text: "Keep a second store for notes", evidence: [cite("save-a", "one file per entry")] };
    library.ok({ type: "retire", by: person, entryId: id, base: 1, reason: "One store is enough" });
    expect(library.write(original)).toMatchObject({ ok: true, status: "unchanged", entryId: id, version: 1, changed: [] });
    expect(library.write({ ...original, text: "keep a second store for NOTES." })).toMatchObject({ ok: true, status: "unchanged", entryId: id });

    const merged = testLibrary();
    const a = merged.ok({ type: "record", by: person, space: SPACE, kind: "preference", text: "Prefer short reasons", evidence: [] }).entryId;
    const b = merged.ok({ type: "record", by: person, space: SPACE, kind: "preference", text: "Prefer brief reasons", evidence: [] }).entryId;
    merged.ok({ type: "merge", by: person, entryId: a, base: 1, from: [{ entryId: b, version: 1 }], text: "Prefer short, plain reasons", evidence: [] });
    expect(merged.write({ type: "record", by: person, space: SPACE, kind: "preference", text: "Prefer brief reasons", evidence: [] })).toMatchObject({ ok: true, status: "unchanged", entryId: b });
  });

  it("from someone else, or with other evidence, is still recorded", () => {
    const { library, id } = decided("Keep a second store for notes");
    library.ok({ type: "retire", by: person, entryId: id, base: 1 });
    expect(library.write({ type: "record", by: other, space: SPACE, kind: "decision", text: "Keep a second store for notes", evidence: [cite("save-a", "one file per entry")] })).toMatchObject({ ok: true, status: "recorded" });
  });
});

describe("merges", () => {
  function twoPreferences() {
    const library = testLibrary();
    const a = library.ok({ type: "record", by: person, space: SPACE, kind: "preference", text: "Prefer short reasons", evidence: [cite("save-a")] }).entryId;
    const b = library.ok({ type: "record", by: person, space: SPACE, kind: "preference", text: "Prefer short reasons on saves", evidence: [cite("save-b")] }).entryId;
    return { library, a, b };
  }

  it("correct the surviving entry and retire the others, pointing at the result", () => {
    const { library, a, b } = twoPreferences();
    expect(library.ok({ type: "merge", by: person, entryId: a, base: 1, from: [{ entryId: b, version: 1 }], text: "Prefer short, specific reasons", evidence: [cite("save-a"), cite("save-b")] })).toMatchObject({ status: "merged", version: 2 });
    expect(library.view(a).current).toMatchObject({ version: 2, via: "merge" });
    expect(library.view(b)).toMatchObject({ state: "retired", ended: { reason: "merged", mergedInto: { entryId: a, version: 2 } } });
    expect(library.write({ type: "propose", by: scout, space: SPACE, kind: "preference", text: "Prefer short reasons on saves", evidence: [] })).toMatchObject({
      ok: false,
      code: "already_superseded",
      entryId: b,
      current: { entryId: a, version: 2 },
    });
  });

  it("can come from an agent and apply only when a person accepts", () => {
    const { library, a, b } = twoPreferences();
    const proposed = library.ok({ type: "propose", by: scout, space: SPACE, kind: "preference", text: "Prefer short, specific reasons", evidence: [], revise: { entryId: a, version: 1 }, merge: [{ entryId: b, version: 1 }] });
    expect(library.view(b).state).toBe("active");
    expect(library.ok({ type: "accept", by: person, entryId: a, proposalId: proposed.proposalId ?? "" })).toMatchObject({ status: "merged", version: 2 });
    expect(library.view(b).ended?.mergedInto).toEqual({ entryId: a, version: 2 });
  });
});

describe("objections", () => {
  it("dispute an active entry until a person resolves them", () => {
    const { library, id } = decided();
    const objection = library.ok({ type: "propose", by: scout, space: SPACE, kind: "objection", text: "One file per entry makes listing slow", evidence: [], targets: [id] });
    library.ok({ type: "accept", by: person, entryId: objection.entryId, proposalId: objection.proposalId ?? "" });
    expect(library.view(objection.entryId)).toMatchObject({ state: "active", targets: [id] });

    library.ok({ type: "resolve", by: person, entryId: objection.entryId, base: 1, note: "Listing reads a few hundred small files" });
    expect(library.view(objection.entryId)).toMatchObject({ state: "retired", ended: { reason: "resolved" } });
  });

  it("must name active entries in the same space", () => {
    const { library, id } = decided();
    expect(library.write({ type: "record", by: person, space: SPACE, kind: "objection", text: "No target", evidence: [] })).toMatchObject({ ok: false, code: "invalid" });
    expect(library.write({ type: "record", by: person, space: "space-other", kind: "objection", text: "Wrong space", evidence: [], targets: [id] })).toEqual({ ok: false, code: "not_found", entryId: id });
  });
});

describe("promotion and persistence", () => {
  it("keeps a promoted note's author and records who promoted it", () => {
    const library = testLibrary();
    const noteDigest = digest("an agent's note text");
    const { entryId } = library.ok({ type: "record", by: person, space: SPACE, kind: "lesson", text: "Agents should cite the save id", evidence: [], origin: { noteId: "note-0123456789ab", noteDigest, author: scout } });
    expect(library.view(entryId).current).toMatchObject({ author: scout, adoptedBy: person, origin: { noteId: "note-0123456789ab", noteDigest } });
  });

  it("reads back the same entries, history and rejections after a restart", () => {
    const { library, id } = decided();
    library.ok({ type: "correct", by: person, entryId: id, base: 1, text: "Second wording", evidence: [] });
    const proposed = library.ok({ type: "propose", by: scout, space: SPACE, kind: "lesson", text: "A rejected idea", evidence: [] });
    library.ok({ type: "reject", by: person, entryId: proposed.entryId, proposalId: proposed.proposalId ?? "", reason: "Not useful" });

    const before = library.views();
    const reread = library.files().map((file) => fold(EntryFileSchema.parse(JSON.parse(JSON.stringify(file)))));
    expect(reread).toEqual(before);
  });

  it("fails loudly on a file whose events skip a version", () => {
    const { library, id } = decided();
    const [file] = library.files();
    if (!file) throw new Error("no file");
    const edited = { ...file, events: [...file.events, { ...file.events[0], type: "correct", base: 3, text: "Edited by hand", evidence: [] }] };
    expect(() => fold(EntryFileSchema.parse(edited))).toThrow(`Knowledge entry ${id} can't be read`);
  });
});

describe("two people writing to one space", () => {
  it("refuses the second correction made from the same version and records who wrote each one", () => {
    const { library, id } = decided();
    library.ok({ type: "correct", by: other, entryId: id, base: 1, text: "Store entries as one file per space", evidence: [cite("save-a")] });
    const late = library.write({ type: "correct", by: person, entryId: id, base: 1, text: "Store entries in a database", evidence: [cite("save-a")] });

    expect(late).toMatchObject({ ok: false, code: "stale_base", base: 1, current: 2 });
    expect(library.view(id).history.map((v) => [v.version, v.adoptedBy])).toEqual([
      [1, { kind: "person", id: "ana" }],
      [2, { kind: "person", id: "ben" }],
    ]);
  });

  it("keeps the person an agent acts for", () => {
    const library = testLibrary();
    const agent = { kind: "agent" as const, name: "ben-claude", for: "ben" };
    const proposed = library.ok({ type: "propose", by: agent, space: SPACE, kind: "lesson", text: "Small slices ship faster", evidence: [] });
    library.ok({ type: "accept", by: person, entryId: proposed.entryId, proposalId: proposed.proposalId ?? "" });

    expect(library.view(proposed.entryId).current).toMatchObject({ author: agent, adoptedBy: { kind: "person", id: "ana" } });
  });
});
