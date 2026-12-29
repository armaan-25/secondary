// A fixed set of questions about one invented garden, with what a good answer must hold and must
// not. It guards search and context against getting worse: change the ranking and these numbers move.
// The questions are worded the way people ask, not the way the entries are written.
import { beforeAll, describe, expect, it } from "vitest";
import { type EntryFile, applyWrite, type Write } from "@secondary/knowledge";
import { context, search, sourceIdOf } from "./spaces";
import type { SpaceFile } from "./store";

const ana = { kind: "person", id: "ana" } as const;
const at = "2026-12-02T10:00:00.000Z";

const SOURCES: Record<string, [title: string, note: string]> = {
  soil: ["Soil testing guide", "how to read the pH strip and what each number means"],
  compost: ["Compost basics", "greens to browns, and how often to turn the pile"],
  slugs: ["Keeping slugs off lettuce", "beer traps work, copper tape mostly doesn't"],
  frost: ["Frost dates by region", "ours is the middle of April"],
  tomato: ["Pruning tomatoes", "pinch the side shoots once a week"],
  water: ["Drip irrigation on a small plot", "the parts list is at the end"],
  seeds: ["Seed catalog", "the heirloom section is what we liked"],
  bees: ["Planting for pollinators", "lavender and borage near the beds"],
  tools: ["Sharpening garden tools", "file angle for shears"],
  roses: ["The rose growers' yearbook", "the plot next door swears by it, and the beds in it are lovely"],
};

const ENTRIES: Record<string, [kind: "lesson" | "preference", text: string]> = {
  turning: ["lesson", "Turning the compost weekly keeps it from smelling"],
  mulch: ["lesson", "Straw mulch cut our watering by half in July"],
  netting: ["lesson", "Pigeons ate the seedlings until we put netting over them"],
  labels: ["preference", "Label every row with the variety and the date it was sown"],
  organic: ["preference", "Buy organic seed when the price is close"],
  weekends: ["preference", "Do the heavy digging on weekends, when both of us are there"],
  basil: ["lesson", "Basil bolts as soon as the greenhouse gets above thirty degrees"],
  shears: ["lesson", "Blunt shears crush the stems, so sharpen them before pruning"],
  potatoes: ["lesson", "Potatoes planted in old bags gave a better crop than the ones in the ground"],
  neighbours: ["preference", "Ask the neighbours before running the pump after nine in the evening"],
};

/** The first item named must come back within the top three. */
const QUESTIONS: [question: string, needs: string][] = [
  ["how often should we turn the compost", "turning"],
  ["why does the compost smell", "turning"],
  ["composting ratio of greens and browns", "compost"],
  ["what do we do about pigeons eating the seedlings", "netting"],
  ["did mulching save any water", "mulch"],
  ["when is the last frost", "frost"],
  ["how do I test the soil", "soil"],
  ["what does the pH number mean", "soil"],
  ["slug traps for the lettuces", "slugs"],
  ["pruning the tomato plants", "tomato"],
  ["how do we label the rows", "labels"],
  ["which seeds should we buy", "organic"],
  ["the seed catalog we liked", "seeds"],
  ["is it ok to run the pump in the evening", "neighbours"],
  ["sharpen the shears", "shears"],
  ["planting potatoes in bags", "potatoes"],
  ["what should we plant for the bees and other pollinators", "bees"],
  ["parts for the irrigation", "water"],
  ["when do we dig the beds", "weekends"],
  ["is the greenhouse too hot for the basil", "basil"],
];

const NOTHING_HERE = ["quarterly tax filing", "who won the football", "how do I reset my password", "the and of what", "what's the quarterly tax deadline", "I can\u2019t reset my password", "they don't say who's won"];

const OUTDATED = "Water the beds every morning before work";
const CURRENT = "Water the beds every evening after sunset";

let file: SpaceFile;
const idOf = new Map<string, string>();

beforeAll(() => {
  let entries: EntryFile[] = [];
  let ids = 0;
  const write = (input: Write): string => {
    const outcome = applyWrite(entries, input, { now: at, newId: (prefix) => `${prefix}-${(++ids).toString(16).padStart(12, "0")}` });
    if (!outcome.ok) throw new Error(JSON.stringify(outcome));
    const changed = new Map(outcome.changed.map((entry) => [entry.id, entry]));
    entries = [...entries.filter((entry) => !changed.has(entry.id)), ...changed.values()];
    return outcome.entryId;
  };
  for (const [name, [kind, text]] of Object.entries(ENTRIES)) idOf.set(name, write({ type: "record", by: ana, space: "garden", kind, text, evidence: [] }));
  const watering = write({ type: "record", by: ana, space: "garden", kind: "decision", text: OUTDATED, evidence: [] });
  write({ type: "correct", by: ana, entryId: watering, base: 1, text: CURRENT, evidence: [] });
  const sources = Object.entries(SOURCES).map(([name, [title, text]]) => {
    const url = `https://example.com/${name}`;
    idOf.set(name, sourceIdOf(url));
    return { id: sourceIdOf(url), url, title, addedBy: ana, at, notes: [{ by: ana, at, text }], tags: [] };
  });
  file = { name: "garden", sources, entries, withdrawn: [], routes: [], occurrences: [], erased: [], texts: [] };
});

describe("the golden questions", () => {
  it("finds the item that answers each question in the top three", () => {
    const missed = QUESTIONS.filter(([question, needs]) => {
      const found = search(file, question, 3);
      return ![...found.entries, ...found.sources].some((hit) => hit.id === idOf.get(needs));
    });
    expect(missed.map(([question]) => question)).toEqual([]);
  });

  it("puts the item that answers it first among everything context adds for the task", () => {
    const first = QUESTIONS.filter(([question, needs]) => {
      const result = context(file, { task: question, budget: 4_000 });
      const added = result.status === "ok" ? result.included.filter((item) => !item.required) : [];
      return added[0]?.ref.split("@")[0] === idOf.get(needs);
    });
    expect(first.length).toBeGreaterThanOrEqual(QUESTIONS.length - 2);
  });

  it("finds nothing for a question the space can't answer", () => {
    for (const question of NOTHING_HERE) expect({ question, ...search(file, question) }).toEqual({ question, sources: [], entries: [], history: [] });
  });

  it("answers from the correction, and gives the old text only as history", () => {
    const found = search(file, "when do we water the beds");
    expect(found.entries.map((entry) => entry.text)).toContain(CURRENT);
    expect(found.entries.map((entry) => entry.text)).not.toContain(OUTDATED);
    expect(found.history).toContainEqual(expect.objectContaining({ past: "replaced", text: OUTDATED }));
    const task = JSON.stringify(context(file, { task: "when do we water the beds", budget: 4_000 }));
    expect(task).toContain(CURRENT);
    expect(task).not.toContain(OUTDATED);
  });
});
