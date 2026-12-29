// A store that looks entries up by `lookupTerms` and passes `applyWrite` only what `writeNeeds` finds
// must get the outcome it would by passing every entry. Random histories over a few overlapping
// sentences make every rule fire: sends again, backing, lineage, waiting proposals and similar words.
import { describe, expect, it } from "vitest";
import { entryRefs, lookupTerms, writeNeeds } from "./lookup";
import { fold } from "./fold";
import type { EntryFile, Kind, Ref } from "./schema";
import { cite, helper, other, person, scout } from "./test-library";
import { applyWrite, type Write } from "./writes";

const SPACE = "space-meadow";
const TEXTS = [
  "water the beds at dawn",
  "water the raised beds at dawn",
  "water the beds at dusk",
  "mulch the beds with straw",
  "mulch the raised beds with straw",
  "test the soil before planting",
  "test the soil before planting seeds",
];
const KINDS: Kind[] = ["decision", "lesson", "objection"];

/** What a store with an index would pass: the entries a write names or looks up, and the entries those name. */
function found(files: readonly EntryFile[], write: Write): EntryFile[] {
  const needs = writeNeeds(write);
  const byId = new Map(files.map((file) => [file.id, file]));
  const wanted = new Set(needs.terms);
  const similar = new Set(needs.similar?.terms ?? []);
  const ids = new Set(needs.ids);
  for (const file of files) {
    const terms = lookupTerms(file);
    if (terms.some((term) => wanted.has(term))) ids.add(file.id);
    if (needs.similar && terms.filter((term) => similar.has(term)).length >= needs.similar.atLeast) ids.add(file.id);
  }
  const first = [...ids].flatMap((id) => byId.get(id) ?? []);
  const named = first.flatMap(entryRefs).flatMap((id) => (ids.has(id) ? [] : (byId.get(id) ?? [])));
  return [...first, ...new Set(named)];
}

function history(seed: number, steps: number) {
  let state = seed;
  const rand = () => {
    state = (state * 1103515245 + 12345) % 2 ** 31;
    return state / 2 ** 31;
  };
  const pick = <T,>(items: readonly T[]): T | undefined => items[Math.floor(rand() * items.length)];
  let files: EntryFile[] = [];
  let ids = 0;
  const sent: Write[] = [];

  const next = (): Write | undefined => {
    const views = files.map(fold);
    const text = pick(TEXTS) ?? "water the beds";
    const kind = pick(KINDS) ?? "lesson";
    const active = views.filter((view) => view.state === "active");
    const target = pick(views);
    const ref = (version: number): Ref | undefined => (target ? { entryId: target.id, version: Math.max(1, version) } : undefined);
    const roll = rand();
    if (roll < 0.1 && sent.length) return pick(sent);
    if (roll < 0.3) {
      const targets = kind === "objection" ? [pick(active)?.id ?? "k-000000000999"] : [];
      return { type: "record", by: pick([person, other]) ?? person, space: SPACE, kind, text, evidence: rand() < 0.5 ? [cite("save-a")] : [], targets };
    }
    if (roll < 0.55) {
      const revise = rand() < 0.4 && target ? ref(target.version - (rand() < 0.2 ? 1 : 0)) : undefined;
      const merge = revise && rand() < 0.3 ? [pick(active)].flatMap((view) => (view ? [{ entryId: view.id, version: view.version }] : [])) : undefined;
      const targets = !revise && kind === "objection" ? [pick(active)?.id ?? "k-000000000999"] : [];
      return { type: "propose", by: pick([scout, helper]) ?? scout, space: SPACE, kind: revise ? (target?.kind ?? kind) : kind, text, evidence: [], targets, ...(revise ? { revise } : {}), ...(merge ? { merge } : {}) };
    }
    if (!target) return undefined;
    if (roll < 0.75) {
      const proposal = pick(target.pending);
      if (!proposal) return undefined;
      return rand() < 0.6 ? { type: "accept", by: person, entryId: target.id, proposalId: proposal.proposalId } : { type: "reject", by: person, entryId: target.id, proposalId: proposal.proposalId, reason: "not yet" };
    }
    const base = Math.max(1, target.version - (rand() < 0.2 ? 1 : 0));
    if (roll < 0.85) return { type: "correct", by: person, entryId: target.id, base, text, evidence: [] };
    if (roll < 0.9) {
      const from = pick(active.filter((view) => view.id !== target.id));
      return from ? { type: "merge", by: person, entryId: target.id, base, from: [{ entryId: from.id, version: from.version }], text, evidence: [] } : undefined;
    }
    return rand() < 0.5 ? { type: "retire", by: person, entryId: target.id, base, reason: "done" } : { type: "resolve", by: person, entryId: target.id, base };
  };

  const compared: { all: unknown; looked: unknown }[] = [];
  for (let step = 0; step < steps; step++) {
    const write = next();
    if (!write) continue;
    const now = new Date(Date.UTC(2026, 11, 1, 9, step)).toISOString();
    const at = ids;
    const ctx = () => {
      let made = at;
      return { now, newId: (prefix: "k" | "p") => `${prefix}-${(++made).toString(16).padStart(12, "0")}` };
    };
    const all = applyWrite(files, write, ctx());
    const looked = applyWrite(found(files, write), write, ctx());
    compared.push({ all, looked });
    sent.push(write);
    if (all.ok) {
      ids += 2;
      const changed = new Map(all.changed.map((file) => [file.id, file]));
      files = [...files.map((file) => changed.get(file.id) ?? file), ...all.changed.filter((file) => !files.some((known) => known.id === file.id))];
    }
  }
  return compared;
}

describe("writes that read only the entries they look up", () => {
  it("decide as they would reading every entry", () => {
    const outcomes = new Map<string, number>();
    for (let seed = 1; seed <= 40; seed++) {
      for (const { all, looked } of history(seed, 60)) {
        expect(looked).toEqual(all);
        const key = typeof all === "object" && all !== null && "status" in all ? String(all.status) : typeof all === "object" && all !== null && "code" in all ? String(all.code) : "?";
        outcomes.set(key, (outcomes.get(key) ?? 0) + 1);
      }
    }
    /** The histories reach the rules that read entries a write doesn't name. */
    for (const status of ["recorded", "backed", "proposed", "accepted", "rejected", "corrected", "merged", "retired", "unchanged", "already_current", "already_rejected", "already_superseded", "stale_base"]) {
      expect(outcomes.get(status) ?? 0, status).toBeGreaterThan(0);
    }
  });

  it("finds a similar entry by its words", () => {
    const first = applyWrite([], { type: "record", by: person, space: SPACE, kind: "lesson", text: "water the raised beds at dawn", evidence: [] }, { now: "2026-12-01T09:00:00.000Z", newId: (prefix) => `${prefix}-000000000001` });
    if (!first.ok) throw new Error(first.code);
    const write: Write = { type: "propose", by: scout, space: SPACE, kind: "lesson", text: "water the raised beds at dusk", evidence: [] };
    expect(found(first.changed, write).map((file) => file.id)).toEqual(["k-000000000001"]);
    expect(applyWrite(found(first.changed, write), write, { now: "2026-12-01T09:01:00.000Z", newId: (prefix) => `${prefix}-000000000002` })).toMatchObject({ ok: true, similarTo: [{ entryId: "k-000000000001", version: 1 }] });
  });
});
