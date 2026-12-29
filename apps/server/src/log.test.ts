// The change log and reads pinned to one of its changes: the log names what changed and who did it,
// never what it says, and a pinned read shows the space as it was, without anything withdrawn since.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { hashToken, type Principal } from "./access";
import { createApp } from "./api";
import { addSource, context, entryView, exchangeOf, readSource, search, withdrawSource, write } from "./spaces";
import { openStore } from "./sqlite-node";
import { type Occurrence, SCHEMA_VERSION, type SpaceReader, type Store } from "./store";

const ADMIN = "admin-secret-for-tests-only-0123456789";
const by = { kind: "person", id: "ana" } as const;
const ana: Principal = { kind: "person", tokenId: "t-000000000001", person: "ana", spaces: ["garden"], author: by };
/** The n-th minute of an invented morning. */
const minute = (n: number) => new Date(Date.UTC(2026, 11, 1, 9, n)).toISOString();

const open: { close: () => void }[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const opened of open.splice(0)) opened.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function garden() {
  const dir = mkdtempSync(join(tmpdir(), "log-"));
  dirs.push(dir);
  const store = openStore(dir);
  open.push(store);
  store.createSpace("garden");
  return { dir, store };
}

function must<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  if (!result.ok) throw new Error(`refused: ${JSON.stringify(result)}`);
  return result as Extract<T, { ok: true }>;
}

const message = (n: number, source: string, text: string, at: string): Occurrence => ({ id: `e-${String(n).padStart(24, "0")}`, route: "r-000000000001", kind: "link", author: "ana", submittedBy: "ana", at, receivedAt: at, text, links: [], sources: [source], revision: 0 });

function pinned(store: Store, seq: number): SpaceReader {
  const reader = store.pinned("garden", seq);
  if (!reader) throw new Error(`no change ${seq}`);
  return reader;
}

describe("the change log", () => {
  it("writes nothing for a change that was rolled back", () => {
    const { store } = garden();
    const blank = { schemaVersion: 1 as const, id: "k-000000000001", space: "garden", kind: "lesson" as const, targets: [], events: [{ type: "record" as const, key: "0".repeat(64), at: minute(1), by, author: by, text: "   ", evidence: [] }] };
    const source = { id: "s-000000000001", url: "https://example.com/kept", title: "kept", addedBy: by, at: minute(1), notes: [], tags: [] };
    expect(() => store.updateSpace("garden", (file) => ({ next: { ...file, sources: [source], entries: [blank] }, result: null }), { actor: "person:ana" })).toThrow();
    expect(store.log("garden", 0, 100)).toEqual({ changes: [], last: 0 });

    const journaled = openStore(mkdtempSync(join(tmpdir(), "log-")), {
      journal: () => {
        throw new Error("the disk is full");
      },
    });
    open.push(journaled);
    journaled.createSpace("garden");
    const id = must(addSource(journaled, ana, "garden", { url: "https://example.com/paper" }, minute(1))).source.id;
    expect(() => withdrawSource(journaled, ana, "garden", id, minute(2))).toThrow("the disk is full");
    expect(journaled.log("garden", 0, 100).changes.map((change) => change.op)).toEqual(["put"]);
  });

  it.each(["manual", "balanced"] as const)("logs each record without its text, including a withdrawal in %s mode", mode => {
    const { store } = garden();
    store.setMemoryMode("garden", mode, { actor: "person:ana", at: minute(0) });
    const before = store.log("garden", 0, 100).last;
    const paper = must(addSource(store, ana, "garden", { url: "https://example.com/paper", title: "Hydrangea pruning", note: "cut above the bud" }, minute(1))).source.id;
    const agent: Principal = { kind: "agent", tokenId: "t-000000000002", person: "ana", agent: "ana-claude", spaces: ["garden"], author: { kind: "agent", name: "ana-claude", for: "ana" } };
    const proposed = must(write(store, agent, "garden", { type: "propose", kind: "lesson", text: "Prune hydrangeas in March", cites: [{ source: paper, quote: "cut above the bud" }] }, minute(2)));
    must(withdrawSource(store, ana, "garden", paper, minute(3)));

    const { changes, last } = store.log("garden", before, 100);
    expect(changes.map(({ actor, op, kind, id }) => [actor, op, kind, id])).toEqual([
      ["person:ana", "put", "source", paper],
      ["agent:ana-claude@ana", "put", "entry", proposed.entryId],
      ["person:ana", "remove", "source", paper],
      ["person:ana", mode === "manual" ? "put" : "remove", "entry", proposed.entryId],
      ["person:ana", "put", "withdrawn", paper],
    ]);
    expect(changes.map((change) => change.at)).toEqual([minute(1), minute(2), minute(3), minute(3), minute(3)]);
    expect(changes.every((change) => Object.keys(change).sort().join() === "actor,at,id,kind,op,seq")).toBe(true);
    expect(JSON.stringify(changes)).not.toMatch(/hydrangea|bud|example\.com|March/i);
    const retained = store.space("garden")!.entries;
    expect(retained).toHaveLength(mode === "manual" ? 1 : 0);
    expect(JSON.stringify(retained)).not.toContain("cut above the bud");
    expect(last).toBe(changes.at(-1)?.seq);
    expect(store.log("garden", changes[2]?.seq ?? 0, 1).changes).toEqual([changes[3]]);
  });

  it("names each source a message is about when the message arrives, changes or goes, so its exchange is redrawn", () => {
    const { store } = garden();
    const paper = must(addSource(store, ana, "garden", { url: "https://example.com/paper" }, minute(1))).source.id;
    const seeds = must(addSource(store, ana, "garden", { url: "https://example.com/seeds" }, minute(1))).source.id;
    const since = store.log("garden", 0, 100).last;
    const said = message(1, paper, "the beetles came back", minute(2));
    const both = { ...said, sources: [paper, seeds] };
    const lines = (from: number) => store.log("garden", from, 100).changes.map(({ op, kind, id }) => [op, kind, id]);

    store.updateSpace("garden", (file) => ({ next: { ...file, occurrences: [said] }, result: null }), { actor: "person:ana", at: minute(2) });
    expect(lines(since)).toEqual([
      ["put", "occurrence", said.id],
      ["put", "source", paper],
    ]);
    let mark = store.log("garden", 0, 100).last;
    store.updateSpace("garden", (file) => ({ next: { ...file, occurrences: [both] }, result: null }), { actor: "person:ana", at: minute(3) });
    expect(lines(mark)).toEqual([
      ["put", "occurrence", said.id],
      ["put", "source", paper],
      ["put", "source", seeds],
    ]);
    mark = store.log("garden", 0, 100).last;
    store.updateSpace("garden", (file) => ({ next: { ...file, occurrences: [] }, result: null }), { actor: "person:ana", at: minute(4) });
    expect(lines(mark)).toEqual([
      ["remove", "occurrence", said.id],
      ["put", "source", paper],
      ["put", "source", seeds],
    ]);

    /** A withdrawn source is logged as removed, never also as put. */
    store.updateSpace("garden", (file) => ({ next: { ...file, occurrences: [both] }, result: null }), { actor: "person:ana", at: minute(5) });
    mark = store.log("garden", 0, 100).last;
    must(withdrawSource(store, ana, "garden", paper, minute(6)));
    const withdrawal = lines(mark);
    expect(withdrawal).toEqual(expect.arrayContaining([["remove", "source", paper], ["remove", "occurrence", said.id], ["put", "source", seeds]]));
    expect(withdrawal).not.toContainEqual(["put", "source", paper]);
  });

  it("starts empty when a database of the layout before it is opened, and logs from then on", () => {
    const { dir, store } = garden();
    must(addSource(store, ana, "garden", { url: "https://example.com/old" }, minute(1)));
    open.splice(open.indexOf(store), 1);
    store.close();
    const db = new DatabaseSync(join(dir, "spaces.db"));
    db.exec("DROP TABLE changes; PRAGMA user_version = 3;");
    db.close();
    const upgraded = openStore(dir);
    open.push(upgraded);
    expect(upgraded.log("garden", 0, 100)).toEqual({ changes: [], last: 0 });
    must(addSource(upgraded, ana, "garden", { url: "https://example.com/new" }, minute(2)));
    expect(upgraded.log("garden", 0, 100).changes).toHaveLength(1);
    expect(upgraded.space("garden")?.sources).toHaveLength(2);
    const check = new DatabaseSync(join(dir, "spaces.db"));
    expect(check.prepare("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
    check.close();
  });
});

describe("a read pinned to a change", () => {
  /** A garden with something of every kind recorded before the pin, and more of each after it. */
  function history() {
    const { store } = garden();
    const paper = must(addSource(store, ana, "garden", { url: "https://example.com/compost", title: "Compost basics", note: "first note on greens" }, minute(1))).source.id;
    const decision = must(write(store, ana, "garden", { type: "record", kind: "decision", text: "Turn the compost weekly", cites: [{ source: paper }] }, minute(2))).entryId;
    const mulch = must(write(store, ana, "garden", { type: "record", kind: "lesson", text: "Straw mulch saves watering", cites: [] }, minute(3))).entryId;
    const pin = store.log("garden", 0, 1000).last;

    must(addSource(store, ana, "garden", { url: "https://example.com/compost", note: "later note on browns" }, minute(4)));
    const later = must(addSource(store, ana, "garden", { url: "https://example.com/later", title: "Later arrival" }, minute(5))).source.id;
    store.updateSpace("garden", (file) => ({ next: { ...file, occurrences: [message(1, paper, "the beetles came back", minute(6))] }, result: null }), { actor: "person:ana", at: minute(6) });
    must(write(store, ana, "garden", { type: "correct", entryId: decision, base: 1, text: "Turn the compost fortnightly", cites: [] }, minute(7)));
    must(write(store, ana, "garden", { type: "retire", entryId: mulch, base: 1, reason: "We stopped mulching" }, minute(8)));
    const frost = must(write(store, ana, "garden", { type: "record", kind: "lesson", text: "Frost came late in April", cites: [] }, minute(9))).entryId;
    return { store, pin, paper, later, decision, mulch, frost };
  }

  it("hides sources, notes, messages and entry versions recorded after it", () => {
    const { store, pin, paper, later, decision, mulch, frost } = history();
    const then = pinned(store, pin);
    const file = store.space("garden");
    if (!file) throw new Error("no space");

    expect(must(readSource(then, paper)).source.notes.map((note) => note.text)).toEqual(["first note on greens"]);
    expect(must(readSource(file, paper)).source.notes).toHaveLength(2);
    expect(readSource(then, later)).toMatchObject({ ok: false, code: "not_found" });
    expect(exchangeOf(then, [paper]).get(paper)).toEqual([]);
    expect(exchangeOf(file, [paper]).get(paper)).toHaveLength(1);
    expect(entryView(then, decision)).toMatchObject({ version: 1, current: { text: "Turn the compost weekly" } });
    expect(entryView(then, mulch)?.state).toBe("active");
    expect(entryView(then, frost)).toBeUndefined();

    expect(search(then, "later browns beetles").sources).toEqual([]);
    expect(search(file, "later browns beetles").sources.map((source) => source.id).sort()).toEqual([paper, later].sort());
    expect(search(then, "fortnightly").entries).toEqual([]);
    expect(search(then, "weekly")).toMatchObject({ entries: [{ id: decision, version: 1 }], history: [] });
    expect(search(file, "weekly")).toMatchObject({ entries: [], history: [{ entryId: decision, version: 1 }] });
    expect(search(then, "mulch")).toMatchObject({ entries: [{ id: mulch, state: "active" }], history: [] });
    expect(search(file, "mulch")).toMatchObject({ entries: [], history: [{ entryId: mulch, past: "retired" }] });
    expect(search(then, "frost").entries).toEqual([]);

    const task = { task: "compost mulch frost later", budget: 2_000 };
    const pinnedContext = context(then, task);
    if (pinnedContext.status !== "ok") throw new Error(pinnedContext.status);
    const refs = [...pinnedContext.included, ...pinnedContext.omitted].map((item) => item.ref);
    expect(refs.sort()).toEqual([`${decision}@1`, `${mulch}@1`, paper].sort());
    expect(pinnedContext.included.map((item) => item.text).join("\n")).not.toMatch(/fortnightly|later note|beetles|Frost/);
  });

  it("at the newest change answers as the space does now", () => {
    const { store } = history();
    const file = store.space("garden");
    if (!file) throw new Error("no space");
    const newest = pinned(store, store.log("garden", 0, 1000).last);
    for (const query of ["compost", "mulch", "frost later", "beetles", "weekly fortnightly"]) {
      expect(search(newest, query)).toEqual(search(file, query));
      expect(context(newest, { task: query, budget: 500 })).toEqual(context(file, { task: query, budget: 500 }));
    }
  });

  it("never shows a source withdrawn after it", () => {
    const { store, pin, paper } = history();
    must(withdrawSource(store, ana, "garden", paper, minute(10)));
    const then = pinned(store, pin);
    expect(readSource(then, paper)).toMatchObject({ ok: false, code: "withdrawn" });
    expect(search(then, "compost greens").sources).toEqual([]);
    const pinnedContext = context(then, { task: "compost greens", budget: 2_000 });
    expect(JSON.stringify(pinnedContext)).not.toMatch(/greens|example\.com\/compost/);
  });
});

describe("the log and pins over HTTP", () => {
  async function seeded() {
    const dir = mkdtempSync(join(tmpdir(), "log-"));
    dirs.push(dir);
    const store = openStore(dir);
    open.push(store);
    const app = createApp(store, { adminHash: hashToken(ADMIN), version: "test" });
    const call = async (method: string, path: string, token: string, body?: unknown) => {
      const response = await app.request(path, { method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    for (const name of ["garden", "ana-notes"]) await call("POST", "/admin/spaces", ADMIN, { name });
    for (const [id, name] of [["ana", "Ana"], ["ben", "Ben"]]) await call("POST", "/admin/people", ADMIN, { id, name });
    const issue = async (input: object) => String((await call("POST", "/admin/tokens", ADMIN, input)).body.token);
    return { call, ana: await issue({ person: "ana", spaces: ["garden", "ana-notes"] }), ben: await issue({ person: "ben", spaces: ["garden"] }), agent: await issue({ person: "ben", agent: "ben-claude", spaces: ["garden"] }) };
  }
  type Log = { changes: { seq: number; actor: string; kind: string; id: string }[]; last: number };

  it("pins search, sources, entries and context, and refuses a change the space doesn't have", async () => {
    const s = await seeded();
    const paper = (await s.call("POST", "/v1/spaces/garden/sources", s.ana, { url: "https://example.com/compost", note: "greens and browns" })).body.source as { id: string };
    const recorded = await s.call("POST", "/v1/spaces/garden/writes", s.ana, { type: "record", kind: "decision", text: "Turn the compost weekly", cites: [{ source: paper.id }] });
    const entryId = String(recorded.body.entryId);
    const pin = ((await s.call("GET", "/v1/spaces/garden/log", s.ben)).body as Log).last;
    await s.call("POST", "/v1/spaces/garden/sources", s.agent, { url: "https://example.com/compost", note: "add coffee grounds" });
    await s.call("POST", "/v1/spaces/garden/writes", s.ben, { type: "correct", entryId, base: 1, text: "Turn the compost fortnightly", cites: [] });

    const log = (await s.call("GET", "/v1/spaces/garden/log", s.ben)).body as Log;
    expect(log.changes.map((change) => change.actor)).toEqual(["person:ana", "person:ana", "agent:ben-claude@ben", "person:ben"]);
    expect((await s.call("GET", `/v1/spaces/garden/log?since=${pin}&limit=1`, s.ben)).body).toEqual({ changes: [log.changes[2]], last: log.last });

    const source = (await s.call("GET", `/v1/spaces/garden/sources/${paper.id}?at=${pin}`, s.ben)).body.source as { notes: unknown[] };
    expect(source.notes).toHaveLength(1);
    expect((await s.call("GET", `/v1/spaces/garden/entries/${entryId}?at=${pin}`, s.ben)).body).toMatchObject({ entry: { version: 1 } });
    expect((await s.call("GET", `/v1/spaces/garden/search?q=coffee&at=${pin}`, s.ben)).body).toEqual({ sources: [], entries: [], history: [] });
    expect((await s.call("GET", "/v1/spaces/garden/search?q=coffee", s.ben)).body.sources).toHaveLength(1);
    const pinnedContext = await s.call("POST", "/v1/spaces/garden/context", s.ben, { task: "compost", budget: 1_000, at: pin });
    expect(JSON.stringify(pinnedContext.body)).toContain("weekly");
    expect(JSON.stringify(pinnedContext.body)).not.toMatch(/fortnightly|coffee/);

    await s.call("POST", "/v1/spaces/ana-notes/sources", s.ana, { url: "https://example.com/private" });
    const elsewhere = ((await s.call("GET", "/v1/spaces/ana-notes/log", s.ana)).body as Log).last;
    for (const at of [log.last + 100, elsewhere]) {
      expect(await s.call("GET", `/v1/spaces/garden/search?q=compost&at=${at}`, s.ben)).toMatchObject({ status: 404, body: { code: "unknown_change" } });
      expect(await s.call("POST", "/v1/spaces/garden/context", s.ben, { task: "compost", budget: 1_000, at })).toMatchObject({ status: 404, body: { code: "unknown_change" } });
    }
    expect(await s.call("GET", `/v1/spaces/garden/entries/${entryId}?at=soon`, s.ben)).toMatchObject({ status: 400, body: { code: "invalid" } });
    expect(await s.call("GET", "/v1/spaces/garden/log?limit=1001", s.ben)).toMatchObject({ status: 400, body: { code: "invalid" } });
  });

  it("shows a space's log only to tokens that list the space", async () => {
    const s = await seeded();
    await s.call("POST", "/v1/spaces/ana-notes/sources", s.ana, { url: "https://example.com/private" });
    expect((await s.call("GET", "/v1/spaces/ana-notes/log", s.ana)).status).toBe(200);
    for (const token of [s.ben, s.agent]) expect(await s.call("GET", "/v1/spaces/ana-notes/log", token)).toMatchObject({ status: 403, body: { code: "not_granted" } });
    expect((await s.call("GET", "/v1/spaces/ana-notes/log", ADMIN)).status).toBe(403);
  });
});
