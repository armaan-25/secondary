// Invented spaces for the viewer's pure tests: Ana and Ben in a garden, and Ben's agent.
import type { SharedSpace, SpaceEntry, SpaceToken } from "./data";
import { type Effect, type Key, reduce, type State } from "./model";

export const AT = "2026-12-02T10:00:00.000Z";
export const NOW = Date.parse("2026-12-03T12:00:00Z");
export const ana = { kind: "person", id: "ana" } as const;
export const ben = { kind: "person", id: "ben" } as const;
export const agent = { kind: "agent", name: "bens-agent", for: "ben" } as const;

export const decision: SpaceEntry = {
  id: "k-000000000001",
  kind: "decision",
  state: "active",
  version: 2,
  targets: [],
  current: { version: 2, text: "Test the soil and add compost before planting", evidence: [{ saveId: "s-000000000001" }], author: ben, adoptedBy: ben, at: AT, via: "correct", backers: [] },
  history: [
    { version: 1, text: "Test the soil before planting", evidence: [{ saveId: "s-000000000001" }], author: ana, adoptedBy: ana, at: AT, via: "record", backers: [] },
    { version: 2, text: "Test the soil and add compost before planting", evidence: [{ saveId: "s-000000000001" }], author: ben, adoptedBy: ben, at: AT, via: "correct", backers: [] },
  ],
  pending: [],
  rejected: [{ proposalId: "p-000000000009", text: "Skip the soil test", evidence: [], by: agent, at: AT, reason: "we test first" }],
  ended: null,
};
export const objection: SpaceEntry = {
  id: "k-000000000003",
  kind: "objection",
  state: "active",
  version: 1,
  targets: [decision.id],
  current: { version: 1, text: "Compost first burns the seedlings", evidence: [], author: ben, adoptedBy: ben, at: AT, via: "record", backers: [] },
  history: [{ version: 1, text: "Compost first burns the seedlings", evidence: [], author: ben, adoptedBy: ben, at: AT, via: "record", backers: [] }],
  pending: [],
  rejected: [],
  ended: null,
};
export const proposal = { proposalId: "p-000000000001", text: "Turn the compost every week", evidence: [], by: agent, at: AT };
export const lesson: SpaceEntry = { id: "k-000000000002", kind: "lesson", state: "proposed", version: 0, targets: [], current: null, history: [], pending: [proposal], rejected: [], ended: null };

export const garden: SharedSpace = {
  name: "garden",
  sources: [
    { id: "s-000000000001", url: "https://example.com/soil-guide", title: "Soil guide", addedBy: ana, at: AT, notes: [{ by: ana, at: AT, text: "the clearest soil testing guide" }], tags: ["soil"] },
    { id: "s-000000000002", url: "https://example.com/compost", title: "Compost basics", addedBy: ben, at: AT, notes: [], tags: ["soil", "compost"] },
  ],
  entries: [decision, lesson, objection],
  review: [
    { type: "proposal", entryId: lesson.id, kind: "lesson", version: 0, proposal, newEntry: true },
    { type: "conflict", entryId: objection.id, version: 1, targets: [{ entryId: decision.id, version: 2 }] },
  ],
  withdrawn: [{ id: "s-000000000009", by: ben, at: AT }],
  tags: [
    { tag: "soil", count: 2 },
    { tag: "compost", count: 1 },
  ],
  routes: [{ id: "r-000000000001", channel: "messages", label: "garden chat", participants: ["ben", "ana"], publisher: "ben", version: 2, audience: ["ana", "ben"], consents: { ben: 2 }, status: "waiting_for_consent" }],
  /** Oldest first, as the server sends it. Change numbers count every space on the server, so they skip. */
  log: {
    last: 11,
    changes: [
      { seq: 3, at: AT, by: ana, op: "put", kind: "source", id: "s-000000000001" },
      { seq: 5, at: AT, by: agent, op: "put", kind: "entry", id: lesson.id },
      { seq: 7, at: AT, by: ben, op: "remove", kind: "source", id: "s-000000000009" },
      { seq: 8, at: AT, by: null, op: "put", kind: "occurrence", id: "m-000000000001" },
      { seq: 11, at: AT, by: ben, op: "put", kind: "entry", id: decision.id },
    ],
  },
};
export const launch: SharedSpace = { name: "launch", sources: [], entries: [], review: [], withdrawn: [], tags: [], routes: [], log: { changes: [], last: 0 } };
export const tokens: SpaceToken[] = [
  { id: "t-000000000001", person: "ana", spaces: ["garden", "launch"], createdAt: AT },
  { id: "t-000000000002", person: "ana", agent: "claude-code", spaces: ["garden"], createdAt: AT },
  { id: "t-000000000003", person: "ana", agent: "codex", spaces: ["garden"], createdAt: AT, revokedAt: AT },
];

/** A key as `parseInput` reads it: names for special keys, and a character for anything typed. */
export function key(name: string): Key {
  if (name === "space") return { name, text: " " };
  if (["return", "escape", "backspace", "up", "down", "left", "right"].includes(name)) return { name };
  return { name, text: name };
}

/** Presses keys in turn and keeps the last effect, as run.ts would see them. Text in quotes is typed a character at a time. */
export function press(state: State, ...keys: string[]): { state: State; effect: Effect | null } {
  let now = state;
  let effect: Effect | null = null;
  for (const name of keys) {
    const typed = name.startsWith('"') ? [...name.slice(1, -1)].map((c) => (c === " " ? "space" : c)) : [name];
    for (const one of typed) {
      const step = reduce(now, key(one));
      now = step.state;
      effect = step.effect ?? effect;
    }
  }
  return { state: now, effect };
}
