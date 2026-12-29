import { describe, expect, it } from "vitest";
import { contested, estimateTokens, optionalEntries, REQUIRED_KINDS, requiredEntries, selectContext } from "./context";
import { person, scout, testLibrary } from "./test-library";

const SPACE = "space-meadow";

describe("the token estimate", () => {
  it.each([
    ["", 0],
    ["abcd", 1],
    ["abcde", 2],
    ["é", 1],
    ["日本", 2],
    ["ab日", 2],
  ])("of %j is %i", (text, tokens) => {
    expect(estimateTokens(text)).toBe(tokens);
  });
});

describe("required and optional knowledge", () => {
  it("requires every active entry of a required kind, so a store can load those alone", () => {
    const library = testLibrary();
    for (const kind of ["decision", "constraint", "preference"] as const) library.ok({ type: "record", by: person, space: SPACE, kind, text: `A ${kind} about the meadow`, evidence: [] });
    const lesson = library.ok({ type: "record", by: person, space: SPACE, kind: "lesson", text: "A lesson about the meadow", evidence: [] }).entryId;
    library.ok({ type: "record", by: person, space: SPACE, kind: "objection", text: "An objection to the lesson", evidence: [], targets: [lesson] });
    const views = library.views();
    const undisputed = requiredEntries(views).filter((view) => !contested(views).has(view.id));
    expect(undisputed.map((view) => view.kind).sort()).toEqual([...REQUIRED_KINDS].sort());
  });

  it("requires current decisions, constraints and open objections, and never proposals or retired entries", () => {
    const library = testLibrary();
    const decision = library.ok({ type: "record", by: person, space: SPACE, kind: "decision", text: "Publish only on request", evidence: [] }).entryId;
    const constraint = library.ok({ type: "record", by: person, space: SPACE, kind: "constraint", text: "Never upload occurrences", evidence: [] }).entryId;
    const objection = library.ok({ type: "record", by: person, space: SPACE, kind: "objection", text: "Requests are easy to forget", evidence: [], targets: [decision] }).entryId;
    const preference = library.ok({ type: "record", by: person, space: SPACE, kind: "preference", text: "Prefer short reasons", evidence: [] }).entryId;
    const retired = library.ok({ type: "record", by: person, space: SPACE, kind: "decision", text: "Use a second store", evidence: [] }).entryId;
    library.ok({ type: "retire", by: person, entryId: retired, base: 1 });
    library.ok({ type: "propose", by: scout, space: SPACE, kind: "decision", text: "Publish nightly", evidence: [] });

    const views = library.views();
    expect(requiredEntries(views).map((view) => view.id)).toEqual([decision, constraint, objection]);
    expect(optionalEntries(views).map((view) => view.id)).toEqual([preference]);
    expect(contested(views)).toEqual(new Map([[decision, [objection]]]));
  });
});

describe("a disputed preference", () => {
  it("is required while the objection is open, so an agent never sees one without the other", () => {
    const library = testLibrary();
    const preference = library.ok({ type: "record", by: person, space: SPACE, kind: "preference", text: "Prefer short reasons", evidence: [] }).entryId;
    const objection = library.ok({ type: "record", by: person, space: SPACE, kind: "objection", text: "Short reasons hide the evidence", evidence: [], targets: [preference] }).entryId;
    expect(requiredEntries(library.views()).map((view) => view.id)).toEqual([objection, preference]);
    expect(optionalEntries(library.views())).toEqual([]);
    library.ok({ type: "resolve", by: person, entryId: objection, base: 1 });
    expect(optionalEntries(library.views()).map((view) => view.id)).toEqual([preference]);
  });
});

describe("selecting context within a budget", () => {
  const item = (ref: string, tokens: number) => ({ ref, text: "x".repeat(tokens * 4) });

  it("includes required items first, then optional ones in rank order while they fit", () => {
    const selection = selectContext({ budget: 10, required: [item("k-req", 3)], optional: [item("save-1", 4), item("save-2", 5), item("note-3", 2)] });

    expect(selection).toMatchObject({
      status: "ok",
      usedTokens: 9,
      included: [
        { ref: "k-req", tokens: 3, required: true },
        { ref: "save-1", tokens: 4, required: false },
        { ref: "note-3", tokens: 2, required: false },
      ],
      omitted: [{ ref: "save-2", tokens: 5, reason: "over_budget" }],
    });
  });

  it("stops reading optional items once it has listed as many omitted as asked", () => {
    const read: string[] = [];
    function* optional() {
      for (const ref of ["a", "b", "c", "d", "e", "f"]) {
        read.push(ref);
        yield item(ref, ref === "b" ? 1 : 4);
      }
    }
    const selection = selectContext({ budget: 6, required: [], optional: optional(), listed: 2 });

    expect(selection).toMatchObject({ status: "ok", usedTokens: 5, included: [{ ref: "a" }, { ref: "b" }], omitted: [{ ref: "c" }, { ref: "d" }] });
    expect(read).toEqual(["a", "b", "c", "d"]);
  });

  it("reports required items that exceed the budget instead of dropping them", () => {
    const selection = selectContext({ budget: 5, required: [item("k-1", 3), item("k-2", 3)], optional: [item("save-1", 1)] });

    expect(selection).toEqual({ status: "required_exceeds_budget", budget: 5, requiredTokens: 6, required: [{ ref: "k-1", tokens: 3 }, { ref: "k-2", tokens: 3 }] });
    expect(JSON.stringify(selection)).not.toContain("xxx");
  });

  it("never goes over budget and always keeps every required item", () => {
    const required = [item("k-1", 2), item("k-2", 3)];
    const optional = [item("a", 4), item("b", 1), item("c", 7), item("d", 2), item("e", 3)];
    for (let budget = 0; budget <= 30; budget++) {
      const selection = selectContext({ budget, required, optional });
      if (selection.status !== "ok") {
        expect(budget).toBeLessThan(5);
        continue;
      }
      expect(selection.usedTokens).toBeLessThanOrEqual(budget);
      expect(selection.included.filter((i) => i.required).map((i) => i.ref)).toEqual(["k-1", "k-2"]);
      expect(selection.included.length + selection.omitted.length).toBe(required.length + optional.length);
    }
  });
});
