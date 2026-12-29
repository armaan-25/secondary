import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { addPerson, hashToken, issueToken } from "./access";
import { createApp } from "./api";
import { HostedIndex, HOSTED_MODEL, type EmbeddingBinding } from "./hosted";
import { nodeDriver } from "./sqlite-node";
import { makeStore, type Store } from "./store";

const admin = "invented-admin-for-embedding-tests";
const garden = "/v1/spaces/garden";
const other = "/v1/spaces/ana-notes";
const url = "https://example.com/bike";
const open = new Map<string, Store>();
afterEach(() => {
  vi.useRealTimers();
  for (const [dir, store] of open) {
    store.close();
    rmSync(dir, { force: true, recursive: true });
  }
  open.clear();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function response(text: string[]) {
  return { data: text.map(t => {
    const value = Array(384).fill(0);
    value[/bike|bicycle/i.test(t) ? 0 : 1] = 3;
    return value;
  }) };
}

function fixture(names = "garden", dir = mkdtempSync(join(tmpdir(), "sec-embedding-"))) {
  const run = vi.fn<EmbeddingBinding["run"]>(async (_, { text }) => response(text));
  open.get(dir)?.close();
  const db = nodeDriver(dir);
  const index = new HostedIndex(db, { run }, names);
  const store = makeStore(db, { hosted: index });
  open.set(dir, store);
  const app = createApp(store, { adminHash: hashToken(admin), version: "test" });
  if (!store.space("garden")) {
    store.createSpace("garden");
    store.createSpace("ana-notes");
    addPerson(store, { id: "ana", name: "Ana" });
  }
  const issue = (spaces: string[]) => {
    const issued = issueToken(store, { person: "ana", spaces }, new Date().toISOString());
    if (!issued.ok) throw Error(issued.message);
    return issued;
  };
  const person = issue(["garden", "ana-notes"]);
  const call = async (path: string, body?: object, method = body ? "POST" : "GET", token = person.token) => {
    const res = await app.request(path, {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body && JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  const add = async (where = garden, title = "bike") => {
    const result = await call(where + "/sources", { url, title, tags: ["road"] });
    expect(result.status).toBe(200);
    return (result.body.source as { id: string }).id;
  };
  const ready = async () => {
    for (let n = 0; n < 10 && index.status(["garden"]) === "warming"; n++) await index.pump();
    expect(index.status(["garden"])).toBe("ready");
  };
  return { db, dir, index, call, person, issue, run, add, ready };
}

it("indexes the question behind an internal id and removes it from semantic recall on withdrawal", async () => {
  const f = fixture();
  const text = "Which bike should we use?";
  const { id } = (await f.call(garden + "/contributions", { type: "question", text })).body;
  await f.ready();
  expect(f.run).toHaveBeenCalledWith(HOSTED_MODEL, { text: [text] });
  const recall = async () => (await f.call(garden + "/insights", { type: "recall", query: "bicycle" })).body;
  expect(await recall()).toMatchObject({ rows: [{ ref: id, detail: text }] });
  await f.call(garden + "/sources/" + id, undefined, "DELETE");
  expect(await recall()).toMatchObject({ rows: [] });
});

it("requires explicit spaces, backfills only those spaces and respects pins, grants and tags", async () => {
  const off = fixture("");
  const id = await off.add();
  await off.add(other, "private");
  await off.index.pump();
  expect(off.run).not.toHaveBeenCalled();
  const f = fixture("garden", off.dir);
  await f.ready();
  expect(f.run).toHaveBeenCalledExactlyOnceWith(HOSTED_MODEL, { text: ["bike"] });
  expect(f.index.status(["ana-notes"])).toBe("off");
  await f.call(other + "/search?q=private");
  await f.call(garden + "/search?q=bicycle&at=1");
  await f.call(garden + "/search?q=from:ana");
  expect((await f.call(garden + "/search?q=bicycle", undefined, "GET", f.issue(["ana-notes"]).token)).status).toBe(403);
  expect(f.run).toHaveBeenCalledTimes(1);
  expect((await f.call(garden + "/search?q=bicycle&tag=road")).body.sources).toMatchObject([{ id }]);
  expect((await f.call(garden + "/search?q=bicycle&tag=lake")).body.sources).toEqual([]);
  expect((await f.call(garden + "/context", { task: "bicycle", budget: 500 })).body.included).toMatchObject([{ ref: id }]);
  f.db.run("UPDATE embedding_spaces SET model='old',dimensions=32");
  const next = fixture("garden", f.dir);
  expect(next.db.all("SELECT 1 FROM embedding_rows")).toEqual([]);
  await next.ready();
  expect(next.run).toHaveBeenCalledTimes(1);
  const disabled = fixture("", f.dir);
  expect(disabled.db.all("SELECT name FROM sqlite_master WHERE name LIKE 'embedding_%'")).toEqual([]);
  expect((await disabled.call(garden + "/search?q=bicycle")).body.sources).toEqual([]);
});

it("resumes a multi-page backfill after restart and indexes a new write behind its cursor", async () => {
  const off = fixture("");
  for (let i = 0; i < 35; i++) {
    const result = await off.call(garden + "/sources", { url: url + "/" + i, title: "bike" });
    expect(result.status).toBe(200);
  }
  const first = fixture("garden", off.dir);
  const reads = vi.spyOn(first.db, "all");
  await first.index.pump();
  const page = reads.mock.calls.find(([sql]) => sql.includes("FROM records WHERE"));
  if (!page) throw Error("Missing backfill page");
  const [query, ...args] = page;
  expect(first.db.all("EXPLAIN QUERY PLAN " + query, ...args))
    .toEqual([expect.objectContaining({ detail: expect.stringContaining("COVERING INDEX") })]);
  expect(first.run.mock.calls[0]![1].text).toHaveLength(16);
  expect(first.index.status(["garden"])).toBe("warming");
  const [processed] = first.db.all("SELECT json_extract(r.body,'$.url') AS url FROM embedding_rows e JOIN records r ON r.seq=e.seq WHERE e.value IS NOT NULL LIMIT 1") as { url: string }[];
  const next = fixture("garden", off.dir);
  await next.call(garden + "/sources", { url: processed!.url, note: "updated" });
  await next.ready();
  expect(next.db.all("SELECT seq FROM embedding_rows WHERE value IS NOT NULL")).toHaveLength(35);
  const texts = next.run.mock.calls.flatMap(([, input]) => input.text);
  expect(texts.filter(t => t.includes("updated"))).toHaveLength(1);
  expect(texts.length).toBe(20);
});

it("persists failed jobs and cooldown across restart, keeps lexical reads available and rejects invalid vectors", async () => {
  const f = fixture();
  const id = await f.add();
  f.run.mockRejectedValueOnce(Error("quota"));
  await f.index.pump();
  const restarted = fixture("garden", f.dir);
  expect(restarted.index.status(["garden"])).toBe("failed");
  expect(restarted.index.nextAlarm()).toBeGreaterThan(Date.now());
  await restarted.index.pump();
  expect((await restarted.call(garden + "/search?q=bike")).body.sources).toMatchObject([{ id }]);
  expect(restarted.run).not.toHaveBeenCalled();
  vi.useFakeTimers();
  vi.advanceTimersByTime(61_000);
  restarted.run.mockResolvedValueOnce({ data: [[1, 2]] });
  await restarted.index.pump();
  expect(restarted.index.status(["garden"])).toBe("failed");
  vi.advanceTimersByTime(121_000);
  await restarted.ready();
  expect(restarted.index.nextAlarm()).toBe(Infinity);
  restarted.run.mockRejectedValueOnce(Error("quota"));
  expect((await restarted.call(garden + "/search?q=bike")).body.sources).toMatchObject([{ id }]);
  expect(restarted.index.status(["garden"])).toBe("failed");
});

it("discards an old embedding after an edit or withdrawal, during a pending batch", async () => {
  const f = fixture();
  const id = await f.add();
  const blocked = deferred<unknown>();
  f.run.mockReturnValueOnce(blocked.promise);
  const processing = f.index.pump();
  await f.call(garden + "/sources/" + id + "/tags", { add: ["trail"] });
  blocked.resolve(response(["unrelated"]));
  await processing;
  expect(f.db.all("SELECT ticket FROM embedding_rows WHERE value IS NOT NULL")).toEqual([]);
  await f.ready();
  expect((await f.call(garden + "/search?q=bicycle")).body.sources).toMatchObject([{ id }]);
  const pending = deferred<unknown>();
  await f.call(garden + "/sources/" + id + "/tags", { add: ["hill"] });
  f.run.mockReturnValueOnce(pending.promise);
  const updating = f.index.pump();
  expect((await f.call(garden + "/sources/" + id, undefined, "DELETE")).status).toBe(200);
  pending.resolve(response(["bike"]));
  await updating;
  expect(f.db.all("SELECT ticket FROM embedding_rows")).toEqual([]);
  expect((await f.call(garden + "/search?q=bicycle")).body.sources).toEqual([]);
});

it.each(["withdraw", "revoke"])("rechecks the grant and current rows after an in-flight query during %s", async action => {
  const f = fixture();
  const id = await f.add();
  await f.ready();
  expect((await f.call(garden + "/search?q=bicycle")).body.sources).toMatchObject([{ id }]);
  const started = deferred<void>();
  const waiting = deferred<unknown>();
  f.run.mockImplementationOnce(() => { started.resolve(); return waiting.promise; });
  const query = f.call(garden + "/search?q=bicycle");
  await started.promise;
  if (action === "withdraw") await f.call(garden + "/sources/" + id, undefined, "DELETE");
  else await f.call("/admin/tokens/" + f.person.id, undefined, "DELETE", admin);
  waiting.resolve(response(["bike"]));
  const result = await query;
  expect(result.status).toBe(action === "withdraw" ? 200 : 403);
  expect(JSON.stringify(result.body)).not.toContain(id);
});
