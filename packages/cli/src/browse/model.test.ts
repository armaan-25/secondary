import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { hiddenSources, organizeSource } from "../collaboration";
import { actions, directoryName, focus, initial, itemsIn, loaded, reduce, shownItems, type State, treeRows } from "./model";
import { decision, garden, key, launch, lesson, objection, press, proposal, tokens } from "./test-spaces";

const start = () => initial("ana", [garden, launch]);
const inEntries = () => press(start(), "return", "j", "j").state;
const inReview = () => press(start(), "w").state;
const onObjection = () => press(inEntries(), "j").state;

describe("personal organization and space permissions", () => {
  it("renames the selected space for an owner and keeps its ID on reload", () => {
    const browse = { owner: true, people: 2, projects: false, memory: "balanced" };
    const space = { ...garden, browse };
    const state = initial("ana", [space]);
    expect(press(state, ",", "n", '"Paper club"', "return").effect).toEqual({ type: "renameSpace", space: "garden", title: "Paper club" });
    expect(press(state, ",", "s", "n", "escape").state.ask).toBeNull();
    const renamed = loaded(state, { me: "ana", spaces: [{ ...space, browse: { ...browse, title: "Paper club" } }] });
    expect(directoryName(renamed.directories[0]!, renamed.spaces)).toBe("Paper club");
    expect(press(renamed, ",", "s", "n").state.ask).toMatchObject({ kind: "renameSpace", space: "garden", from: "Paper club" });
    const member = initial("ben", [{ ...space, browse: { ...browse, owner: false } }]);
    expect(press(member, ",", "n").state.ask).toBeNull();
  });

  it("keeps block and trash local, supports recovery and expires it exactly at 30 days", () => {
    const folder = mkdtempSync(join(tmpdir(), "personal-"));
    vi.stubEnv("SECONDARY_CONFIG", join(folder, "cli.json"));
    try {
      const target = { url: new URL("http://127.0.0.1:1"), token: "invented-person" };
      const records = (now: number) => hiddenSources(target, "ana", "garden", now);
      const [a, b] = garden.sources.map(s => s.id);
      const now = Date.now(), end = now + 30 * 86400000;
      const sources = press(start(), ",", "j", "return").state;
      expect(press(sources, "b").effect).toMatchObject({ type: "organize", source: a, action: "block" });
      expect(press(sources, "x").effect).toMatchObject({ type: "organize", source: a, action: "trash" });
      organizeSource(target, "ana", "garden", a!, "block", now);
      organizeSource(target, "ana", "garden", b!, "trash", now);
      expect(hiddenSources(target, "ben", "garden").size).toBe(0);
      expect(hiddenSources(target, "ana", "launch").size).toBe(0);
      expect(hiddenSources({ ...target, url: new URL("https://example.com") }, "ana", "garden").size).toBe(0);
      const space = { ...garden, hidden: records(end - 1) };
      const home = initial("ana", [space]);
      expect(home.directories.flatMap(d => d.items).some(i => i.kind === "source")).toBe(false);
      expect(itemsIn(space, "sources")).toHaveLength(1);
      expect(itemsIn(space, "trash")).toHaveLength(1);
      expect(press(home, ",", "j", "j", "j", "return", "u").effect).toMatchObject({ type: "organize", source: b, action: "restore" });
      expect(itemsIn({ ...space, hidden: records(end) }, "trash")).toEqual([]);
      expect(() => organizeSource(target, "ana", "garden", b!, "restore", end)).toThrow(/no longer recoverable/);
      organizeSource(target, "ana", "garden", a!, "restore", end);
      expect(records(end).has(a!)).toBe(false);
      organizeSource(target, "ana", "garden", a!, "trash", now);
      organizeSource(target, "ana", "garden", a!, "restore", end - 1);
      expect(records(end).has(a!)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("creates a tag on the chosen source, and changes a member role only on confirmation", () => {
    const self = { ...garden, browse: { members: ["ana", "ben", "cy"], viewers: ["cy"], owner: true, people: 3, memory: "balanced", projects: false } };
    const state = initial("ana", [self]);
    const team = press(state, ",", "t").state;
    expect(press(team, "e", "return").effect).toBeNull();
    expect(press(team, "e", '"yes"', "return").effect).toMatchObject({ type: "role", member: "ben", role: "viewer" });
    expect(press(team, "right", "e", '"yes"', "return").effect).toMatchObject({ type: "role", member: "cy", role: "editor" });
    const protectedTeam = initial("ana", [{ ...self, browse: { ...self.browse, owners: ["ana", "ben"] } }]);
    expect(press(protectedTeam, ",", "t", "e").state.ask).toMatchObject({ member: "cy" });
    expect(press(state, ",", "j", "j", "return", "a", '"plants"', "return", "j", "return").effect)
      .toMatchObject({ type: "tag", source: garden.sources[1]!.id, add: ["plants"] });
  });

  it("pauses only a route published here", () => {
    const local = { ...garden.routes[0]!, publisher: "ana", local: "on" as const };
    const route = press(initial("ana", [{ ...garden, routes: [local] }]), ",", "m", "j", "j", "j", "j", "j", "return").state;
    expect(press(route, "p").effect).toMatchObject({ type: "capture", action: "pause", route: local.id });
    expect(press({ ...route, me: "ben" }, "p").effect).toBeNull();
  });
});

describe("working together", () => {
  it("binds notes and reports to the selected space and record", () => {
    const state = press(start(), "l").state;
    const source = garden.sources[0]!.id;
    for (const [name, action] of [["p", "private"], ["n", "note"], ["H", "handoff"], ["Q", "question"]] as const) {
      expect(press(state, name, '"Test soil"', "return").effect).toMatchObject({ type: "contribute", space: "garden", action, value: "Test soil" });
    }
    expect(press(state, "g").effect).toEqual({ type: "report", space: "garden", request: { type: "related", source } });
    expect(press(state, "G", '"compost"', "return").effect).toMatchObject({ request: { type: "people", query: "compost" } });
    const panel = press(state, "P").state.panel!;
    const opened = { ...state, panel: { ...panel, result: { rows: [{ ref: "n-test", detail: "Unshared", label: "private" }] } } };
    expect(press(opened, "s", '"no"', "return").effect).toBeNull();
    expect(press(opened, "s", '"yes"', "return").effect).toEqual({
      type: "contribute", space: "garden", source, action: "promote", value: "n-test",
    });
    expect(press(opened, "escape").state.cursor).toEqual(state.cursor);
    expect(loaded(opened, { me: "ben", spaces: [launch] }).panel).toBeUndefined();
  });

  it("requires explicit confirmation for a possible answer and locates the cited source", () => {
    const state = press(start(), "o").state;
    const source = garden.sources[1]!.id;
    const row = { ref: source, detail: "Compost basics", label: "possible answer", question: "s-000000000003" };
    const opened = { ...state, panel: { ...state.panel!, result: { rows: [row] } } };
    expect(press(opened, "y", "escape").effect).toBeNull();
    expect(press(opened, "y", '"yes"', "return").effect).toMatchObject({ type: "contribute", space: "garden", source: row.question, action: "answer", value: source });
    expect(press(opened, "return").state.cursor).toEqual({ at: "list", directory: 0, index: 1 });
  });
});

describe("moving", () => {
  it("opens directly into a mixed directory and returns to the same row", () => {
    const home = start();
    expect(home.directories.map(dir => [dir.space, dir.items.length, dir.pending])).toEqual([[0, 4, 1], [1, 0, 0]]);
    const list = press(home, "return").state;
    expect(focus(list)).toMatchObject({ kind: "item", item: { kind: "source", source: { title: "Soil guide" } } });
    expect(focus(press(list, "j", "j").state)).toMatchObject({ kind: "item", item: { kind: "entry", entry: { id: decision.id } } });
    expect(press(list, "h", "down", "l", "escape").state.cursor).toEqual({ at: "directory", index: 1 });
    expect(press(home, "end").state.cursor).toEqual({ at: "settings" });
    expect(press(list, "w", "h").state.cursor).toEqual(list.cursor);
    expect(press(list, ",", "h").state.cursor).toEqual(list.cursor);
    expect(press(list, "pagedown", "home").state.cursor).toEqual(list.cursor);
    expect(press(list, "end").state.cursor).toMatchObject({ index: 3 });
  });

  it("groups entries only by unanimous citations and regroups after a reload", () => {
    const sources = garden.sources.map((source, index) => ({ ...source, project: index ? "Grove" : "Coast" }));
    const mixed = { ...objection, current: { ...objection.current!, evidence: sources.map(source => ({ saveId: source.id })) } };
    const space = { ...garden, sources, entries: [decision, mixed] };
    const state = initial("ana", [space]);
    expect(state.directories.map(dir => [dir.project, dir.items.map(i => i.kind), dir.pending])).toEqual([
      ["Coast", ["source", "entry"], 0], ["Grove", ["source"], 0], [null, ["entry"], 1],
    ]);
    const list = press(state, "j", "l").state;
    const next = loaded(list, { me: "ana", spaces: [{ ...space, sources: [sources[1]!] }] });
    expect(next.cursor).toEqual({ at: "list", directory: 0, index: 0 });
    expect(next.directories[1]?.items).toHaveLength(2);
    expect(loaded(next, { me: "ana", spaces: [] }).cursor).toEqual({ at: "settings" });
  });

  it("opens a source's link with Enter and nothing else", () => {
    const onSource = press(start(), "l").state;
    expect(reduce(onSource, key("return")).effect).toEqual({ type: "open", url: "https://example.com/soil-guide" });
    expect(reduce(inEntries(), key("return")).effect).toBeNull();
  });

  it("Space is Quick Look, ←→ step through the folder, Space closes it", () => {
    let state = press(inEntries(), "space").state;
    expect(state.look).toBe(true);
    state = press(state, "right").state;
    expect(focus(state)).toMatchObject({ kind: "item", item: { entry: { id: objection.id } } });
    state = press(state, "space").state;
    expect(state.look).toBe(false);
    expect(press(start(), "space").state.look).toBe(false);
  });
});

describe("a adds a source", () => {
  it("asks for the link, then a title, a note and tags, and sends them", () => {
    const { state, effect } = press(start(), "a", '"https://example.com/worms"', "return", '"Worm bins"', "return", '"for the shed"', "return", '"#Worms, compost"', "return");
    expect(effect).toEqual({ type: "addSource", space: "garden", source: { url: "https://example.com/worms", title: "Worm bins", note: "for the shed", tags: ["worms", "compost"] } });
    expect(state.ask).toBeNull();
  });

  it("leaves out a title, note or tags left empty, and needs a link", () => {
    expect(press(start(), "a", "return").state.ask).toMatchObject({ kind: "source", step: "url" });
    expect(press(start(), "a", '"https://example.com/worms"', "return", "return", "return").effect).toBeNull();
    expect(press(start(), "a", '"https://example.com/worms"', "return", "return", "return", "return").effect).toEqual({ type: "addSource", space: "garden", source: { url: "https://example.com/worms" } });
  });

  it("works only in a space", () => {
    expect(press(start(), "end", "a").state.ask).toBeNull();
    expect(press(start(), "l", "a").state.ask).toMatchObject({ kind: "source", space: "garden" });
  });
});

describe("d records", () => {
  it("picks a kind, takes the text, then a checklist of sources to cite", () => {
    let state = press(start(), "d").state;
    expect(state.ask).toMatchObject({ kind: "pickKind", target: null });
    state = press(state, "down", "return").state;
    expect(state.ask).toMatchObject({ kind: "text", record: "constraint" });
    state = press(state, '"No digging after rain"', "return").state;
    expect(state.ask).toMatchObject({ kind: "cites", text: "No digging after rain", picked: [] });
    state = press(state, "space", "j", "space", "space").state;
    expect(state.ask).toMatchObject({ picked: ["s-000000000001"] });
    const { effect } = press(state, "return");
    expect(effect).toEqual({ type: "write", space: "garden", body: { type: "record", kind: "constraint", text: "No digging after rain", cites: [{ source: "s-000000000001" }] } });
  });

  it("offers every kind but an objection when no entry is focused", () => {
    const state = press(start(), "d", "down", "down", "down", "down", "down", "return").state;
    expect(state.ask).toMatchObject({ kind: "text", record: "lesson" });
  });

  it("makes an objection dispute the focused entry", () => {
    const { effect } = press(inEntries(), "d", "down", "down", "down", "down", "return", '"Not in clay"', "return", "return");
    expect(effect).toEqual({ type: "write", space: "garden", body: { type: "record", kind: "objection", text: "Not in clay", cites: [], targets: [decision.id] } });
  });

  it("allows citing nothing, and skips the checklist in a space with no sources", () => {
    expect(press(start(), "d", "return", '"Plant beans"', "return", "return").effect).toMatchObject({ body: { type: "record", kind: "decision", cites: [] } });
    const empty = press(start(), "j", "d", "return", '"Ship it"', "return");
    expect(empty.effect).toEqual({ type: "write", space: "launch", body: { type: "record", kind: "decision", text: "Ship it", cites: [] } });
  });

  it("Esc cancels without writing", () => {
    expect(press(start(), "d", "return", '"half"', "escape")).toMatchObject({ state: { ask: null }, effect: null });
  });
});

describe("c corrects from the version shown", () => {
  it("starts from the current text and sends that version as base, citations kept", () => {
    let state = press(inEntries(), "c").state;
    expect(state.ask).toMatchObject({ kind: "correct", base: 2, draft: decision.current?.text });
    state = press(state, '", in spring"').state;
    const { effect } = press(state, "return");
    expect(effect).toEqual({ type: "write", space: "garden", body: { type: "correct", entryId: decision.id, base: 2, text: "Test the soil and add compost before planting, in spring", cites: [{ source: "s-000000000001" }] } });
  });

  it("keeps the base it showed even when a reload brings a newer version", () => {
    const asked = press(inEntries(), "c").state;
    const v3 = { ...decision, version: 3, current: decision.current ? { ...decision.current, version: 3, text: "Test the soil, add compost, then plant" } : null };
    const reloaded = loaded(asked, { me: "ana", spaces: [{ ...garden, entries: [v3, lesson, objection] }, launch] });
    expect(press(reloaded, "return").effect).toMatchObject({ body: { type: "correct", base: 2 } });
  });

  it("isn't offered off an entry", () => {
    expect(press(inReview(), "c").state.ask).toBeNull();
    expect(actions(inReview())).not.toContain("correct");
  });
});

describe("x retires, v resolves", () => {
  it("x retires the entry at its version, with an optional reason", () => {
    expect(press(inEntries(), "x", '"done"', "return").effect).toEqual({ type: "write", space: "garden", body: { type: "retire", entryId: decision.id, base: 2, reason: "done" } });
    expect(press(inEntries(), "x", "return").effect).toEqual({ type: "write", space: "garden", body: { type: "retire", entryId: decision.id, base: 2 } });
  });

  it("v is offered only on an objection", () => {
    expect(actions(inEntries())).not.toContain("resolve");
    expect(press(inEntries(), "v").state.ask).toBeNull();
    expect(actions(onObjection())).toContain("resolve");
    expect(press(onObjection(), "v", '"we wait a week"', "return").effect).toEqual({ type: "write", space: "garden", body: { type: "resolve", entryId: objection.id, base: 1, note: "we wait a week" } });
  });
});

describe("x on a source withdraws it", () => {
  const onSource = () => press(start(), "l").state;

  it("only once the answer is yes, because nothing brings it back", () => {
    expect(press(onSource(), "x").effect).toBeNull();
    expect(press(onSource(), "x", "return")).toMatchObject({ effect: null, state: { ask: null, status: " Kept. Nothing was withdrawn." } });
    expect(press(onSource(), "x", '"yes"', "return").effect).toEqual({ type: "withdraw", space: "garden", source: "s-000000000001" });
  });

  it("isn't offered on a source someone else added", () => {
    const onBens = press(onSource(), "j").state;
    expect(actions(onSource())).toContain("withdraw");
    expect(actions(onBens)).not.toContain("withdraw");
    expect(press(onBens, "x").state.ask).toBeNull();
  });

  it("leaves a citation of it out of the next correction, which the server would refuse", () => {
    const without = { ...garden, sources: garden.sources.slice(1), withdrawn: [{ id: "s-000000000001", by: { kind: "person" as const, id: "ana" }, at: "2026-12-03T10:00:00.000Z" }] };
    const state = press(initial("ana", [without, launch]), "l", "j").state;
    expect(press(state, "c", '"!"', "return").effect).toMatchObject({ body: { type: "correct", base: 2, cites: [] } });
  });
});

describe("y and n in Review", () => {
  it("y accepts the waiting proposal", () => {
    expect(reduce(inReview(), key("y")).effect).toEqual({ type: "write", space: "garden", body: { type: "accept", entryId: lesson.id, proposalId: proposal.proposalId } });
  });

  it("n rejects with a reason, which it needs", () => {
    const asked = press(inReview(), "n", "return").state;
    expect(asked.ask).toMatchObject({ kind: "reject" });
    expect(press(asked, '"too often"', "return").effect).toEqual({ type: "write", space: "garden", body: { type: "reject", entryId: lesson.id, proposalId: proposal.proposalId, reason: "too often" } });
  });

  it("does nothing on a review item that isn't a proposal", () => {
    const conflict = press(inReview(), "j").state;
    expect(reduce(conflict, key("y")).effect).toBeNull();
    expect(actions(conflict)).not.toContain("review");
  });

  it("keeps the cursor on a row after the accepted proposal leaves Review", () => {
    const last = press(inReview(), "j").state;
    const after = loaded(last, { me: "ana", spaces: [{ ...garden, review: [] }, launch] });
    expect(after.cursor).toEqual({ at: "item", space: 0, folder: "review", index: 0, shortcut: true });
    expect(focus(after).kind).toBe("none");
  });
});

describe("/ searches the visible spaces", () => {
  it("distinguishes a bookmark from a message even when the space title matches the filter", () => {
    const original = garden.sources[0]!;
    const source = { ...original, saves: [{ by: { kind: "person" as const, id: "ben" }, at: original.at, via: "browser" }] };
    const state = initial("ana", [{ ...garden, sources: [source], browse: { people: 2, projects: false, owner: false, memory: "balanced", title: "from:ben" } }]);
    const find = (query: string) => press(state, "/", '"' + query + '"', "return").state.cursor;
    expect(find("saved:ben soil")).toMatchObject({ matches: [{ item: { source: { id: source.id } } }] });
    expect(find("saved:ana")).toMatchObject({ matches: [] });
    expect(find("from:ben")).toMatchObject({ matches: [] });
  });

  it("searches sources, tags and decisions and restores the original selection on Esc", () => {
    const list = press(start(), "l", "j").state;
    let state = press(list, "/", '"compost"').state;
    expect(state.cursor.at === "search" && state.cursor.matches.map(m => m.item.kind)).toEqual(["source", "entry", "entry"]);
    expect(focus(state)).toMatchObject({ kind: "item", item: { source: { title: "Compost basics" } } });
    state = press(state, "return").state;
    expect(state.filter).toBe("compost");
    expect(press(state, "escape").state.cursor).toEqual(list.cursor);
    expect(press(state, "/", "escape").state.cursor).toEqual(list.cursor);
    expect(press(list, "/", '"nomatch"', "return", "a").state.ask).toBeNull();
  });

  it("retains the destination space even for identical URLs, and forgets lost access on reload", () => {
    const other = { ...launch, sources: [{ ...garden.sources[0]!, title: "Coast guide", tags: ["bay"] }] };
    const state = initial("ana", [garden, other]);
    const search = press(state, "/", '"guide"', "return", "j").state;
    expect(focus(search)).toMatchObject({ space: { name: "launch" }, item: { source: { title: "Coast guide" } } });
    expect(press(search, "t").state.ask).toMatchObject({ space: "launch", draft: "bay" });
    expect(focus(loaded(search, { me: "ana", spaces: [garden] }))).toMatchObject({ space: { name: "garden" } });
    expect(focus(press(state, "/", '"bay"').state)).toMatchObject({ space: { name: "launch" } });
    expect(focus(press(state, "/", '"laun"').state)).toMatchObject({ space: { name: "launch" } });
  });

  it("still filters a settings list independently", () => {
    const state = press(start(), ",", "j", "l", "/", '"compost"').state;
    expect(shownItems(state, 0, "sources").map(i => i.kind === "source" && i.source.title)).toEqual(["Compost basics"]);
    expect(shownItems(press(state, "escape").state, 0, "sources")).toHaveLength(2);
  });
});

describe("r and q", () => {
  it("r reloads and q or Ctrl-C quits", () => {
    expect(reduce(start(), key("r")).effect).toEqual({ type: "reload" });
    expect(reduce(start(), key("q")).effect).toEqual({ type: "quit" });
    expect(reduce(start(), { name: "c", ctrl: true }).effect).toEqual({ type: "quit" });
  });

  it("typing in a question never runs a key's action", () => {
    const { state, effect } = press(start(), "d", "return", '"q r y"');
    expect(effect).toBeNull();
    expect(state.ask).toMatchObject({ draft: "q r y" });
  });
});

describe("tags, routes and tokens", () => {
  const withTokens = () => initial("ana", [garden, launch], tokens);
  const inTags = () => press(start(), ",", "j", "j", "l").state;
  const inRoutes = () => press(start(), ",", "m", "j", "j", "j", "j", "j", "l").state;
  /** Down past garden's folders, launch and its folders, to the tokens row. */
  const onTokens = () => press(withTokens(), ",", "m", "end").state;

  it("opens a shared tag, supplies it for a new save and returns to the same tag", () => {
    const opened = press(inTags(), "j", "return").state;
    expect(opened.cursor).toMatchObject({ folder: "sources", collection: "compost" });
    expect(shownItems(opened, 0, "sources")).toMatchObject([{ source: { title: "Compost basics" } }]);
    expect(press(opened, "a", '"https://example.com/worms"', "return", "return", "return").state.ask).toMatchObject({ step: "tags", draft: "compost" });
    expect(focus(press(opened, "escape").state)).toMatchObject({ item: { kind: "tag", tag: { tag: "compost" } } });
    const blocked = { ...garden, hidden: new Map([["s-000000000002", "blocked" as const]]) };
    expect(shownItems({ ...opened, spaces: [blocked] }, 0, "sources")).toHaveLength(0);
  });

  it("m renames the focused tag, starting from its name", () => {
    expect(focus(inTags())).toMatchObject({ kind: "item", item: { kind: "tag", tag: { tag: "soil", count: 2 } } });
    expect(actions(inTags())).toContain("rename");
    let state = press(inTags(), "m").state;
    expect(state.ask).toEqual({ kind: "renameTag", space: "garden", from: "soil", draft: "soil" });
    state = press(state, "backspace", "backspace", "backspace", "backspace", '"earth"').state;
    expect(reduce(state, key("return")).effect).toEqual({ type: "renameTag", space: "garden", from: "soil", to: "earth" });
    expect(press(inTags(), "m", "return").effect).toBeNull();
    expect(press(inEntries(), "m").state.ask).toBeNull();
  });

  it("y consents to a route waiting for this person, at the version shown, and only then", () => {
    expect(actions(inRoutes())).toContain("consent");
    expect(reduce(inRoutes(), key("y")).effect).toEqual({ type: "consent", space: "garden", route: "r-000000000001", version: 2 });
    const route = garden.routes[0];
    if (!route) throw new Error("no route");
    const done = initial("ana", [{ ...garden, routes: [{ ...route, consents: { ben: 2, ana: 2 }, status: "active" }] }, launch]);
    const onIt = press(done, ",", "m", "j", "j", "j", "j", "j", "l").state;
    expect(actions(onIt)).not.toContain("consent");
    expect(reduce(onIt, key("y")).effect).toBeNull();
    expect(actions(initial("ben", [garden], null))).not.toContain("consent");
  });

  it("lists your tokens after the spaces, and x revokes a working one once you type yes", () => {
    expect(treeRows(press(withTokens(), ",", "m").state).at(-1)).toEqual({ at: "tokens" });
    expect(treeRows(start()).some((row) => row.at === "tokens")).toBe(false);
    expect(onTokens().cursor).toEqual({ at: "tokens" });
    let state = press(onTokens(), "l", "j").state;
    expect(focus(state)).toMatchObject({ kind: "token", token: { agent: "claude-code" } });
    expect(actions(state)).toContain("revoke");
    state = press(state, "x").state;
    expect(state.ask).toMatchObject({ kind: "revoke", token: "t-000000000002", label: "claude-code's token" });
    expect(press(state, '"no"', "return").state.status).toBe(" Kept. Nothing was revoked.");
    expect(press(state, '"yes"', "return").effect).toEqual({ type: "revoke", token: "t-000000000002" });
    const revoked = press(onTokens(), "l", "j", "j").state;
    expect(focus(revoked)).toMatchObject({ kind: "token", token: { agent: "codex" } });
    expect(actions(revoked)).not.toContain("revoke");
    expect(press(revoked, "h").state.cursor).toEqual({ at: "tokens" });
  });

  it("goes home after a reload drops token access", () => {
    const state = press(onTokens(), "l", "j").state;
    expect(loaded(state, { me: "ana", spaces: [garden, launch], tokens: null }).cursor).toEqual({ at: "directory", index: 0 });
  });
});

describe("what v1 added: the Log, tags, invites, routes and this project", () => {
  /** Garden's Log folder, the cursor on its newest change. */
  const inLog = () => press(start(), ",", ...Array.from({ length: 4 }, () => "j"), "l").state;
  const onSource = () => press(start(), "l").state;
  const onRoute = () => press(start(), ",", "m", "j", "j", "j", "j", "j", "l").state;
  const project = { space: "launch", folder: "docs/launch", copied: 0 };

  it("lists a space's changes in a Log folder, newest first", () => {
    expect(treeRows(press(start(), ",").state)).toContainEqual({ at: "folder", space: 0, folder: "log" });
    expect(itemsIn(garden, "log").map((item) => (item.kind === "change" ? item.change.seq : 0))).toEqual([11, 8, 7, 5, 3]);
    expect(focus(inLog())).toMatchObject({ kind: "item", folder: "log", item: { kind: "change", change: { seq: 11 } } });
  });

  it("⏎ on a change shows its item while it's there, and says when it's gone", () => {
    expect(actions(inLog())).toContain("follow");
    expect(press(inLog(), "return").state.cursor).toEqual({ at: "item", space: 0, folder: "entries", index: 0 });
    expect(press(inLog(), "j", "j", "j", "return").state.cursor).toEqual({ at: "item", space: 0, folder: "review", index: 0 });
    expect(press(inLog(), "j", "j", "j", "j", "return").state.cursor).toEqual({ at: "item", space: 0, folder: "sources", index: 0 });
    const gone = press(inLog(), "j", "j").state;
    expect(actions(gone)).not.toContain("follow");
    expect(press(gone, "return").state).toMatchObject({ cursor: { at: "item", folder: "log", index: 2 }, status: " That's no longer in the space." });
    expect(press(inLog(), "/", '"ben"', "return", "return").state).toMatchObject({ cursor: { folder: "entries", index: 0 }, filter: "" });
  });

  it("t edits a source's tags from the ones it has, and sends only what changed", () => {
    let state = press(onSource(), "t").state;
    expect(state.ask).toEqual({ kind: "tags", space: "garden", source: "s-000000000001", before: ["soil"], draft: "soil" });
    state = press(state, '" #Worms, compost"').state;
    expect(reduce(state, key("return")).effect).toEqual({ type: "tag", space: "garden", source: "s-000000000001", add: ["worms", "compost"], remove: [] });
    expect(press(onSource(), "t", "backspace", "backspace", "backspace", "backspace", '"loam"', "return").effect).toEqual({ type: "tag", space: "garden", source: "s-000000000001", add: ["loam"], remove: ["soil"] });
    expect(press(onSource(), "t", "return")).toMatchObject({ effect: null, state: { ask: null, status: " The tags didn't change." } });
    /** Tags are compared as the server will store them, so retyping one in another form never removes it. */
    const notes = initial("ana", [{ ...garden, sources: garden.sources.map((source, i) => (i ? source : { ...source, tags: ["field-notes"] })) }], null);
    expect(press(notes, "l", "t", "backspace", "backspace", "backspace", "backspace", "backspace", "backspace", "backspace", "backspace", "backspace", "backspace", "backspace", '"Field_Notes Soil a/b"', "return").effect).toEqual({ type: "tag", space: "garden", source: "s-000000000001", add: ["soil", "a/b"], remove: [] });
    expect(actions(press(onSource(), "j").state)).toContain("tag");
    expect(press(inEntries(), "t").state.ask).toBeNull();
  });

  it("i invites someone by name to the space the cursor is in", () => {
    expect(actions(start())).toContain("invite");
    let state = press(start(), "i").state;
    expect(state.ask).toEqual({ kind: "invite", space: "garden", draft: "" });
    expect(press(state, "return").effect).toBeNull();
    state = press(state, '"Ben Okafor"').state;
    expect(reduce(state, key("return")).effect).toEqual({ type: "invite", space: "garden", name: "Ben Okafor" });
  });

  it("s stops a route you're in, and x withdraws it once you type yes", () => {
    expect(actions(onRoute())).toEqual(expect.arrayContaining(["stop", "withdrawRoute"]));
    expect(reduce(onRoute(), key("s")).effect).toEqual({ type: "stopRoute", space: "garden", route: "r-000000000001" });
    const asked = press(onRoute(), "x").state;
    expect(asked.ask).toEqual({ kind: "withdrawRoute", space: "garden", route: "r-000000000001", label: "garden chat", draft: "" });
    expect(press(asked, '"no"', "return").state.status).toBe(" Kept. Nothing was taken back.");
    expect(press(asked, '"yes"', "return").effect).toEqual({ type: "withdrawRoute", space: "garden", route: "r-000000000001" });
    const route = garden.routes[0];
    if (!route) throw new Error("no route");
    const stopped = press(initial("ana", [{ ...garden, routes: [{ ...route, status: "stopped" }] }], null), ",", "m", "j", "j", "j", "j", "j", "l").state;
    expect(actions(stopped)).not.toContain("stop");
    expect(actions(stopped)).toContain("withdrawRoute");
    const outsider = press(initial("cy", [garden], null), ",", "m", "j", "j", "j", "j", "j", "l").state;
    expect(actions(outsider)).not.toContain("stop");
    expect(actions(outsider)).not.toContain("withdrawRoute");
    expect(reduce(outsider, key("s")).effect).toBeNull();
  });

  it("opens this project's space first, and keeps the project through a reload", () => {
    const state = initial("ana", [garden, launch], null, project);
    expect(state.cursor).toEqual({ at: "directory", index: 1 });
    expect(focus(state)).toMatchObject({ kind: "space", space: { name: "launch" }, project });
    expect(focus(press(state, "k").state)).toMatchObject({ kind: "space", project: null });
    expect(loaded(state, { me: "ana", spaces: [garden, launch], project: { ...project, copied: 3 } }).project).toEqual({ ...project, copied: 3 });
    expect(initial("ana", [garden], null, project).cursor).toEqual({ at: "directory", index: 0 });
  });
});
