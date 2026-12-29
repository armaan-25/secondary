// Every write reads only the records it needs, by id or through the index, so its cost doesn't grow
// with the space; and context answers with a bounded list of what it left out, and the full counts.
// A driver that records each statement shows what a request read.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type SharedEvent, sharedEventId } from "@secondary/knowledge";
import { afterEach, describe, expect, it } from "vitest";
import { hashToken, type Principal } from "./access";
import { createApp } from "./api";
import { addSource, context, sourceIdOf, withdrawSource, write } from "./spaces";
import { nodeDriver } from "./sqlite-node";
import { makeStore, type SqlDriver, type SqlValue } from "./store";

const ADMIN = "admin-secret-for-tests-only-0123456789";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The driver, and every statement run through it since `clear`. */
function recording(driver: SqlDriver) {
  const ran: { sql: string; params: SqlValue[] }[] = [];
  const wrapped: SqlDriver = {
    ...driver,
    all: (sql, ...params) => {
      ran.push({ sql, params });
      return driver.all(sql, ...params);
    },
    run: (sql, ...params) => {
      ran.push({ sql, params });
      return driver.run(sql, ...params);
    },
    transaction: (change) => driver.transaction(change),
  };
  return { driver: wrapped, ran, clear: () => ran.splice(0) };
}

/** Statements that read every record of a kind in a space, or every active entry. People and tokens are the server's, not a space's. */
const whole = (ran: readonly { sql: string; params: SqlValue[] }[]) =>
  ran.filter(
    ({ sql, params }) =>
      (sql.startsWith("SELECT body FROM records WHERE space = ? AND kind = ? ORDER BY seq") && params[0] !== "") ||
      sql === "SELECT id FROM records WHERE space = ? AND kind = 'source' ORDER BY seq" ||
      sql === "SELECT id, kind, version FROM entry_state WHERE space = ? AND state = 'active' ORDER BY id",
  );

async function seeded() {
  const dir = mkdtempSync(join(tmpdir(), "targeted-"));
  dirs.push(dir);
  const recorder = recording(nodeDriver(dir));
  const store = makeStore(recorder.driver);
  const app = createApp(store, { adminHash: hashToken(ADMIN), version: "test" });
  const call = async (method: string, path: string, token: string, body?: unknown) => {
    const response = await app.request(path, { method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  await call("POST", "/admin/spaces", ADMIN, { name: "garden" });
  for (const [id, name] of [["ana", "Ana"], ["ben", "Ben"]]) await call("POST", "/admin/people", ADMIN, { id, name });
  const issue = async (input: object) => String((await call("POST", "/admin/tokens", ADMIN, input)).body.token);
  const tokens = { ana: await issue({ person: "ana", spaces: ["garden"] }), ben: await issue({ person: "ben", spaces: ["garden"] }), agent: await issue({ person: "ben", agent: "ben-claude", spaces: ["garden"] }) };
  for (let n = 0; n < 12; n++) await call("POST", "/v1/spaces/garden/sources", tokens.ana, { url: `https://example.com/bed/${n}`, title: `Raised bed ${n}`, note: "compost and straw" });
  return { dir, store, call, recorder, ...tokens };
}

describe("browse snapshots", () => {
  it("refuses a snapshot when a second writer commits during the page read", async () => {
    const s = await seeded();
    const other = makeStore(nodeDriver(s.dir));
    const original = s.store.sourcePage;
    try {
      s.store.sourcePage = (...args) => {
        const page = original(...args);
        const ana: Principal = { kind: "person", tokenId: "t-000000000001", person: "ana", spaces: ["garden"], author: { kind: "person", id: "ana" } };
        const removed = withdrawSource(other, ana, "garden", page.sources[0]!.id, "2026-12-25T10:00:00.000Z");
        expect(removed.ok).toBe(true);
        return page;
      };
      const read = await s.call("GET", "/v1/spaces/garden/all?limit=5", s.ben);
      expect(read).toMatchObject({ status: 409, body: { code: "space_changed" } });
      expect(read.body).not.toHaveProperty("sources");
    } finally {
      other.close();
      s.store.close();
    }
  });

  it("keeps a late send after the first two thousand sources and after higher ranked non-senders", async () => {
    const s = await seeded();
    const at = "2026-12-01T09:00:00.000Z";
    const sources = Array.from({ length: 2_001 }, (_, i) => {
      const url = `https://example.com/river/${i}`;
      return { id: sourceIdOf(url), url, title: "River beds", at, addedBy: { kind: "person" as const, id: "ana" }, notes: [], tags: [] };
    }).sort((a, b) => a.id.localeCompare(b.id));
    const last = sources.at(-1)!;
    last.title += ' 🌱\n"}],"exchange":[{"text":"quoted"';
    const link = { id: "e-000000000000000000000001", route: "r-000000000001", kind: "link" as const, author: "ben", submittedBy: "ana", at, receivedAt: at, text: 'guide "A" \\ "B"\n🌱', links: [last.url], sources: [last.id], revision: 0 };
    s.store.changeSpace("garden", () => ({ write: { put: { source: sources, occurrence: [link] } }, result: null }), { actor: "admin", at });
    const path = "/v1/spaces/garden";
    const full = await s.call("GET", path + "/all", s.ben);
    expect(full.body.sources).toHaveLength(2_013);
    const expected = { ...last, exchange: [{ id: link.id, route: link.route, kind: "link", author: "ben", submittedBy: "ana", at, text: link.text }] };
    expect((full.body.sources as unknown[]).at(-1)).toEqual(expected);
    const first = await s.call("GET", path + "/all?limit=1000", s.ben);
    const second = await s.call("GET", path + "/all?cursor=" + first.body.next, s.ben);
    const end = await s.call("GET", path + "/all?cursor=" + second.body.next, s.ben);
    expect(end.body.next).toBeNull();
    expect((end.body.sources as unknown[]).at(-1)).toEqual(expected);
    s.recorder.clear();
    const match = await s.call("GET", path + "/search?q=from%3Aben%20river&limit=1", s.agent);
    expect(match.body.sources).toMatchObject([{ id: last.id }]);
    expect(s.recorder.ran.some(row => row.sql.includes("ORDER BY json_extract(r.body, '$.at')"))).toBe(false);
    s.store.close();
  });

  it("keeps the full response and walks sources in order without loading every source", async () => {
    const s = await seeded();
    const path = "/v1/spaces/garden/all";
    const source = sourceIdOf("https://example.com/bed/11");
    await s.call("POST", "/v1/spaces/garden/writes", s.ana, { type: "record", kind: "decision", text: "Water every bed", cites: [{ source }] });
    s.recorder.clear();
    const first = await s.call("GET", path + "?limit=5", s.ben);
    expect(first.status).toBe(200);
    expect(first.body.sources).toHaveLength(5);
    expect(first.body.entries).toHaveLength(1);
    expect(first.body.review).toEqual([]);
    expect(whole(s.recorder.ran).some(row => row.params[1] === "source")).toBe(false);
    const next = (cursor: unknown) => s.call("GET", path + `?limit=5&cursor=${cursor}`, s.ben);
    const second = await next(first.body.next);
    const third = await next(second.body.next);
    expect(second.body.sources).toHaveLength(5);
    expect(second.body).not.toHaveProperty("entries");
    expect(third.body.sources).toHaveLength(2);
    expect(third.body.next).toBeNull();
    const { next: cursor, ...snapshot } = first.body;
    const sources = [snapshot, second.body, third.body].flatMap(page => page.sources);
    const full = await s.call("GET", path, s.ben);
    expect(full.body).toEqual({ ...snapshot, sources });
    expect(sources.map(item => (item as { url: string }).url)).toEqual(Array.from({ length: 12 }, (_, i) => `https://example.com/bed/${i}`));
    await s.call("DELETE", `/v1/spaces/garden/sources/${source}`, s.ana);
    expect(await next(cursor)).toMatchObject({ status: 409, body: { code: "space_changed" } });
    const fresh = await s.call("GET", path + "?limit=5", s.ben);
    expect(fresh.body.review).toMatchObject([{ type: "stale_evidence", evidence: [{ saveId: source, status: "removed" }] }]);
    expect(await next("bad")).toMatchObject({ status: 400 });
    expect(await s.call("GET", path + "?limit=0", s.ben)).toMatchObject({ status: 400 });
    expect(await s.call("GET", path + "?limit=1001", s.ben)).toMatchObject({ status: 400 });
    s.store.close();
  });
});

describe("writes", () => {
  it("read only the records they need, never a whole kind of a space", async () => {
    const s = await seeded();
    /** Runs one request, checks it did what it should, and returns what it read. */
    const step = async (label: string, method: string, path: string, token: string, body?: unknown, status = 200) => {
      s.recorder.clear();
      const answer = await s.call(method, path, token, body);
      expect(answer.status, `${label}: ${JSON.stringify(answer.body)}`).toBe(status);
      expect(whole(s.recorder.ran).map(({ sql }) => sql), label).toEqual([]);
      return answer.body;
    };
    const ids = (await s.call("GET", "/v1/spaces/garden/search?q=raised", s.ana)).body.sources as { id: string }[];
    const [first, second] = ids.map((source) => source.id);

    const added = await step("add", "POST", "/v1/spaces/garden/sources", s.ana, { url: "https://example.com/soil", title: "Soil test", note: "test before planting", tags: ["soil"], text: "Take ten cores from each bed." });
    const soil = String((added.source as { id: string }).id);
    await step("note", "POST", "/v1/spaces/garden/sources", s.ben, { url: "https://example.com/soil", note: "the kit is in the shed" });
    await step("tag", "POST", `/v1/spaces/garden/sources/${soil}/tags`, s.agent, { add: ["kit"] });
    await step("rename a tag", "POST", "/v1/spaces/garden/tags/rename", s.ana, { from: "kit", to: "tools" });

    const decision = String((await step("record", "POST", "/v1/spaces/garden/writes", s.ana, { type: "record", kind: "decision", text: "Test the soil in every bed before planting", cites: [{ source: soil, quote: "ten cores" }] })).entryId);
    await step("back", "POST", "/v1/spaces/garden/writes", s.ben, { type: "record", kind: "decision", text: "Test the soil in every bed before planting", cites: [] });
    const proposed = await step("propose", "POST", "/v1/spaces/garden/writes", s.agent, { type: "propose", kind: "decision", text: "Test the soil in every raised bed before planting", cites: [], revise: { entryId: decision, version: 1 } });
    expect(proposed).toMatchObject({ status: "proposed" });
    await step("accept", "POST", "/v1/spaces/garden/writes", s.ana, { type: "accept", entryId: decision, proposalId: proposed.proposalId });
    const another = await step("propose again", "POST", "/v1/spaces/garden/writes", s.agent, { type: "propose", kind: "lesson", text: "Straw mulch keeps beds damp", cites: [{ source: first }] });
    await step("reject", "POST", "/v1/spaces/garden/writes", s.ana, { type: "reject", entryId: another.entryId, proposalId: another.proposalId, reason: "Not tried yet" });
    expect(await step("propose what was rejected", "POST", "/v1/spaces/garden/writes", s.agent, { type: "propose", kind: "lesson", text: "straw mulch keeps beds damp.", cites: [] }, 409)).toMatchObject({ code: "already_rejected" });
    await step("correct", "POST", "/v1/spaces/garden/writes", s.ben, { type: "correct", entryId: decision, base: 2, text: "Test the soil of each bed every spring", cites: [{ source: soil }] });
    expect(await step("correct from an old version", "POST", "/v1/spaces/garden/writes", s.ana, { type: "correct", entryId: decision, base: 2, text: "Test it twice", cites: [] }, 409)).toMatchObject({ code: "stale_base" });
    const objection = String((await step("object", "POST", "/v1/spaces/garden/writes", s.ben, { type: "record", kind: "objection", text: "Spring is too late for the first beds", cites: [], targets: [decision] })).entryId);
    await step("resolve", "POST", "/v1/spaces/garden/writes", s.ana, { type: "resolve", entryId: objection, base: 1 });
    const lesson = String((await step("record a lesson", "POST", "/v1/spaces/garden/writes", s.ana, { type: "record", kind: "lesson", text: "Beds dry out by noon", cites: [{ source: second }] })).entryId);
    await step("retire", "POST", "/v1/spaces/garden/writes", s.ana, { type: "retire", entryId: lesson, base: 1, reason: "We water at dawn now" });

    const route = String(((await step("route", "POST", "/v1/spaces/garden/routes", s.ana, { with: "ben", channel: "messages" })).route as { id: string }).id);
    await step("consent", "POST", `/v1/spaces/garden/routes/${route}/consent`, s.ben, { version: 1 });
    const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
    const event = (local: string, fields: Partial<SharedEvent> & Pick<SharedEvent, "kind" | "author">): SharedEvent => ({ v: 1, id: sharedEventId(route, "messages", local), route, at: at(1), text: "", links: [], revision: 0, ...fields });
    const link = event("m1", { kind: "link", author: "ana", text: "https://example.com/tidepools", links: ["https://example.com/tidepools"] });
    const reply = event("m2", { kind: "reply", author: "ben", text: "worth copying", replyTo: link.id, at: at(2) });
    expect(await step("deliver", "POST", `/v1/spaces/garden/routes/${route}/events`, s.ana, { events: [link, reply] })).toMatchObject({ receipts: [{ status: "accepted" }, { status: "accepted" }] });
    await step("withdraw a message", "DELETE", `/v1/spaces/garden/messages/${reply.id}`, s.ben);
    expect(await step("withdraw a route", "DELETE", `/v1/spaces/garden/routes/${route}`, s.ana)).toMatchObject({ status: "withdrawn", messages: [link.id], sources: [expect.stringMatching(/^s-/)] });
    expect(await step("withdraw a source", "DELETE", `/v1/spaces/garden/sources/${soil}`, s.ana)).toMatchObject({ status: "withdrawn", citedBy: [decision] });

    const entry = (await s.call("GET", `/v1/spaces/garden/entries/${decision}`, s.ana)).body.entry as { history: { evidence: { quote?: string }[] }[] };
    expect(JSON.stringify(entry)).not.toContain("ten cores");
    expect(entry.history[0]?.evidence).toEqual([{ saveId: soil, sourceVersion: expect.any(String) }]);
  });
});

describe("a database of the layout before lookups", () => {
  it("gets them when it's opened, so writes find what they look up", () => {
    const dir = mkdtempSync(join(tmpdir(), "targeted-"));
    dirs.push(dir);
    const ana: Principal = { kind: "person", tokenId: "t-000000000001", person: "ana", spaces: ["garden"], author: { kind: "person", id: "ana" } };
    const before = makeStore(nodeDriver(dir));
    before.createSpace("garden");
    const added = addSource(before, ana, "garden", { url: "https://example.com/soil", title: "Soil test" }, "2026-12-01T09:00:00.000Z");
    if (!added.ok) throw new Error(added.code);
    const recorded = write(before, ana, "garden", { type: "record", kind: "decision", text: "Test the soil first", cites: [{ source: added.source.id, quote: "ten cores" }] }, "2026-12-01T09:01:00.000Z");
    if (!recorded.ok) throw new Error(recorded.code);
    before.close();
    const db = new DatabaseSync(join(dir, "spaces.db"));
    db.exec("DROP TABLE search_vocab; DROP TABLE lookups; DROP TABLE search_items; PRAGMA user_version = 5;");
    db.close();

    const after = makeStore(nodeDriver(dir));
    expect(write(after, ana, "garden", { type: "record", kind: "decision", text: "test the soil FIRST", cites: [{ source: added.source.id, quote: "ten cores" }] }, "2026-12-01T09:02:00.000Z")).toMatchObject({ ok: true, status: "unchanged", entryId: recorded.entryId });
    expect(withdrawSource(after, ana, "garden", added.source.id, "2026-12-01T09:03:00.000Z")).toMatchObject({ ok: true, citedBy: [recorded.entryId] });
    after.close();
  });
});

describe("context", () => {
  const ana: Principal = { kind: "person", tokenId: "t-000000000001", person: "ana", spaces: ["garden"], author: { kind: "person", id: "ana" } };
  const at = (n: number) => new Date(Date.UTC(2026, 11, 1, 9, 0, n)).toISOString();

  function garden(sources: number) {
    const dir = mkdtempSync(join(tmpdir(), "targeted-"));
    dirs.push(dir);
    const store = makeStore(nodeDriver(dir));
    store.createSpace("garden");
    for (let n = 0; n < sources; n++) addSource(store, ana, "garden", { url: `https://example.com/bed/${n}`, title: `Bed ${n} compost`, note: n % 2 ? "straw mulch and compost" : "compost only" }, at(n));
    return store;
  }

  it("lists at most twenty left-out items, those that didn't fit first, and counts them all", () => {
    const store = garden(60);
    for (let n = 0; n < 5; n++) addSource(store, ana, "garden", { url: `https://example.com/kitchen/${n}`, title: `Kitchen ${n}`, note: "dinner" }, at(100 + n));
    const file = store.space("garden");
    if (!file) throw new Error("no space");
    const result = context(file, { task: "straw mulch", budget: 200 });
    if (result.status !== "ok") throw new Error(result.status);
    expect(result.omitted).toHaveLength(20);
    expect(result.omitted.every((item) => item.reason === "over_budget")).toBe(true);
    const included = result.included.length;
    expect(result.omittedCount).toEqual({ over_budget: 30 - included, no_match: 35 });

    const wide = context(file, { task: "straw mulch", budget: 50_000 });
    if (wide.status !== "ok") throw new Error(wide.status);
    expect(wide.included).toHaveLength(30);
    expect(wide.omittedCount).toEqual({ over_budget: 0, no_match: 35 });
    expect(wide.omitted).toHaveLength(20);
    expect(wide.omitted.every((item) => item.reason === "no_match")).toBe(true);
    /** No-match sources come oldest first: the even beds, then the kitchen. */
    expect(wide.omitted.slice(0, 2).map((item) => item.ref)).toEqual([sourceIdOf("https://example.com/bed/0"), sourceIdOf("https://example.com/bed/2")]);
  });

  it("puts what didn't fit before what didn't match when both fit in the list", () => {
    const store = garden(4);
    for (let n = 0; n < 3; n++) addSource(store, ana, "garden", { url: `https://example.com/kitchen/${n}`, title: `Kitchen ${n}`, note: "dinner" }, at(100 + n));
    const file = store.space("garden");
    if (!file) throw new Error("no space");
    /** Each matching bed is about 26 tokens, so one of the two fits. */
    const result = context(file, { task: "straw mulch", budget: 30 });
    if (result.status !== "ok") throw new Error(result.status);
    expect(result.included).toHaveLength(1);
    expect(result.omitted.map((item) => item.reason)).toEqual(["over_budget", "no_match", "no_match", "no_match", "no_match", "no_match"]);
    expect(result.omittedCount).toEqual({ over_budget: 1, no_match: 5 });
  });

  it("drops a word most of the index has, unless it's the only one or the index is small", () => {
    const store = garden(64);
    addSource(store, ana, "garden", { url: "https://example.com/rare", title: "Comfrey tea", note: "a liquid feed" }, at(200));
    const file = store.space("garden");
    if (!file) throw new Error("no space");
    /** Every bed has "compost"; only one source has "comfrey". */
    const both = context(file, { task: "compost comfrey", budget: 50_000 });
    if (both.status !== "ok") throw new Error(both.status);
    expect(both.included.map((item) => item.ref)).toEqual([expect.stringMatching(/^s-/)]);
    expect(both.included[0]?.text).toContain("Comfrey");
    expect(both.omittedCount).toEqual({ over_budget: 0, no_match: 64 });
    const only = context(file, { task: "compost", budget: 50_000 });
    if (only.status !== "ok") throw new Error(only.status);
    expect(only.included).toHaveLength(64);

    const small = garden(4);
    addSource(small, ana, "garden", { url: "https://example.com/rare", title: "Comfrey tea", note: "a liquid feed" }, at(200));
    const few = small.space("garden");
    if (!few) throw new Error("no space");
    const kept = context(few, { task: "compost comfrey", budget: 50_000 });
    if (kept.status !== "ok") throw new Error(kept.status);
    expect(kept.included).toHaveLength(5);
  });

  it("loads the binding entries by kind, not every active entry", () => {
    const dir = mkdtempSync(join(tmpdir(), "targeted-"));
    dirs.push(dir);
    const recorder = recording(nodeDriver(dir));
    const store = makeStore(recorder.driver);
    store.createSpace("garden");
    addSource(store, ana, "garden", { url: "https://example.com/bed", title: "Bed compost" }, at(1));
    write(store, ana, "garden", { type: "record", kind: "decision", text: "Compost every bed", cites: [] }, at(2));
    write(store, ana, "garden", { type: "record", kind: "lesson", text: "Beds dry by noon", cites: [] }, at(3));
    const file = store.space("garden");
    if (!file) throw new Error("no space");
    recorder.clear();
    const result = context(file, { task: "compost", budget: 1_000 });
    expect(result).toMatchObject({ status: "ok", omittedCount: { over_budget: 0, no_match: 1 } });
    expect(whole(recorder.ran).map(({ sql }) => sql)).toEqual([]);
  });
});
