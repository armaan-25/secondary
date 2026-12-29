import { describe, expect, it } from "vitest";
import { overlap, SIMILAR, wordSet } from "./identity";
import { evidenceStatus, isWithheld, reviewInbox, type SourceState, visibleTo } from "./review";
import { cite, person, scout, testLibrary, versionOf } from "./test-library";

const SPACE = "space-meadow";

function sources(...states: [string, Partial<SourceState>?][]): Map<string, SourceState> {
  return new Map(states.map(([saveId, state]) => [saveId, { saveId, present: true, inSpace: true, sourceVersion: versionOf(saveId), ...state }]));
}

describe("evidence status", () => {
  it.each([
    ["the source is as cited", sources(["save-a"]), "ok"],
    ["the source changed", sources(["save-a", { sourceVersion: versionOf("save-a", 1) }]), "changed"],
    ["the source is in the Trash", sources(["save-a", { present: false }]), "removed"],
    ["the source is gone", sources(), "removed"],
    ["the source left the space", sources(["save-a", { inSpace: false }]), "outside_space"],
  ])("is %s", (_, state, expected) => {
    expect(evidenceStatus(cite("save-a"), state.get("save-a"))).toBe(expected);
  });
});

describe("the review inbox", () => {
  it("matches exhaustive pair scoring and ordering across common words, sizes and kinds", () => {
    const library = testLibrary();
    const { entryId } = library.ok({ type: "record", by: person, space: SPACE, kind: "lesson", text: "Water the beds", evidence: [] });
    const view = library.view(entryId);
    if (!view.current) throw new Error("Missing version");
    const texts = ["soil compost mulch", "soil compost mulch raised beds", "!!!", "soil compost", "water", "WATER!"];
    for (let i = 0; i < 100; i++) {
      texts.push(["raised", "beds", ...Array.from({ length: i % 11 }, (_, j) => String((i + j) % 13))].join(" "));
    }
    const entries = texts.map((text, index) => ({
      ...view, id: `k-${String(index).padStart(12, "0")}`, kind: index % 4 === 3 ? "decision" as const : "lesson" as const,
      current: { ...view.current!, text },
    }));
    const expected = entries.flatMap((a, i) => entries.slice(i + 1).flatMap(b => {
      const score = overlap(wordSet(a.current.text), wordSet(b.current.text));
      return a.kind === b.kind && score >= SIMILAR ? [{ type: "possible_duplicate", entries: [{ entryId: a.id, version: 1 }, { entryId: b.id, version: 1 }], overlap: Math.round(score * 100) / 100 }] : [];
    }));
    expect(reviewInbox(entries.reverse(), sources())).toEqual(expected);
  });

  it("lists stale evidence, open conflicts, waiting proposals and possible duplicates, in that order", () => {
    const library = testLibrary();
    const decision = library.ok({ type: "record", by: person, space: SPACE, kind: "decision", text: "Keep reasons private by default", evidence: [cite("save-a")] }).entryId;
    const objection = library.ok({ type: "record", by: person, space: SPACE, kind: "objection", text: "Reasons help the person you share with", evidence: [], targets: [decision] }).entryId;
    const proposal = library.ok({ type: "propose", by: scout, space: SPACE, kind: "lesson", text: "Dry runs catch oversharing", evidence: [cite("save-b")] });
    const left = library.ok({ type: "record", by: person, space: SPACE, kind: "preference", text: "Prefer short reasons", evidence: [] }).entryId;
    const right = library.ok({ type: "record", by: person, space: SPACE, kind: "preference", text: "Prefer short reasons on saves", evidence: [] }).entryId;

    const inbox = reviewInbox(library.views(), sources(["save-a", { sourceVersion: versionOf("save-a", 1) }], ["save-b"]));

    expect(inbox).toEqual([
      { type: "stale_evidence", entryId: decision, kind: "decision", version: 1, evidence: [{ saveId: "save-a", status: "changed" }] },
      { type: "conflict", entryId: objection, version: 1, targets: [{ entryId: decision, version: 1 }] },
      { type: "proposal", entryId: proposal.entryId, kind: "lesson", version: 0, proposal: expect.objectContaining({ proposalId: proposal.proposalId, by: scout }), newEntry: true },
      { type: "possible_duplicate", entries: [{ entryId: left, version: 1 }, { entryId: right, version: 1 }], overlap: 0.6 },
    ]);
  });

  it("drops a conflict once it is resolved and an entry once it is retired", () => {
    const library = testLibrary();
    const decision = library.ok({ type: "record", by: person, space: SPACE, kind: "decision", text: "Cite every source", evidence: [cite("save-a")] }).entryId;
    const objection = library.ok({ type: "record", by: person, space: SPACE, kind: "objection", text: "Some notes have no source", evidence: [], targets: [decision] }).entryId;
    library.ok({ type: "resolve", by: person, entryId: objection, base: 1 });
    library.ok({ type: "retire", by: person, entryId: decision, base: 1 });

    expect(reviewInbox(library.views(), sources())).toEqual([]);
  });
});

describe("what a reader may see", () => {
  const outside = (saveId: string) => saveId !== "save-private";

  it("withholds an entry whose current version cites a source outside the reader's access", () => {
    const library = testLibrary();
    const { entryId } = library.ok({ type: "record", by: person, space: SPACE, kind: "decision", text: "Follow the private memo", evidence: [cite("save-private", "a private sentence")] });
    const seen = visibleTo(library.view(entryId), outside);

    expect(seen).toEqual({ id: entryId, kind: "decision", version: 1, withheld: "evidence_outside_access" });
    expect(JSON.stringify(seen)).not.toMatch(/private memo|private sentence/);
  });

  it("shows the current version and marks an earlier one that cited an inaccessible source", () => {
    const library = testLibrary();
    const { entryId } = library.ok({ type: "record", by: person, space: SPACE, kind: "decision", text: "Follow the private memo", evidence: [cite("save-private", "a private sentence")] });
    library.ok({ type: "correct", by: person, entryId, base: 1, text: "Follow the shared guide", evidence: [cite("save-shared")] });
    const seen = visibleTo(library.view(entryId), outside);

    if (isWithheld(seen)) throw new Error("expected the entry to be visible");
    expect(seen.current?.text).toBe("Follow the shared guide");
    expect(seen.history).toEqual([{ version: 1, withheld: "evidence_outside_access" }, expect.objectContaining({ version: 2 })]);
    expect(JSON.stringify(seen)).not.toMatch(/private memo|private sentence/);
  });
});
