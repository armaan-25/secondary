import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import type { Principal } from "./access";
import { cachedModel, SemanticIndex } from "./semantic";
import { clock, context, search, sourceIdOf, withdrawSource, write } from "./spaces";
import { nodeDriver, openStore } from "./sqlite-node";
import { makeStore, type Source } from "./store";

const ana = { kind: "person", id: "ana" } as const;
const person: Principal = { kind: "person", tokenId: "t-000000000001", person: "ana", spaces: ["garden"], author: ana };
const model = {
  dim: 2, tokenize: (text: string) => [text],
  embed: (text: string) => Float32Array.from(/bike|bicycle/.test(text) ? [1, 0] : [0, 1]),
};
function source(i: number, title = "bicycle"): Source {
  const url = `https://example.com/${i}`;
  return { url, id: sourceIdOf(url), title, tags: i ? ["road"] : ["road", "red"], at: clock(), addedBy: ana, notes: [] };
}

function setup(load: () => typeof model | Promise<typeof model> = () => model) {
  const dir = mkdtempSync(join(tmpdir(), "vectors-"));
  const driver = nodeDriver(dir);
  const semantic = new SemanticIndex(driver, load);
  const store = makeStore(driver, { semantic });
  store.createSpace("garden");
  const file = () => store.space("garden")!;
  const ready = async () => {
    while (semantic.state === "warming") await tick();
    expect(semantic.state).toBe("ready");
  };
  const put = (...sources: Source[]) => store.changeSpace("garden", () => ({ write: { put: { source: sources } }, result: null }), { actor: "admin", at: clock() });
  return { dir, semantic, store, file, put, ready, close() { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

it("falls back while warming, excludes other spaces and pins, and invalidates edits and removals across connections", async () => {
  const s = setup();
  try {
    const original = source(0);
    s.put(original);
    const pin = s.store.log("garden", 0, 20).last;
    s.store.createSpace("other");
    s.store.changeSpace("other", () => ({ write: { put: { source: [source(9)] } }, result: null }), { actor: "admin" });
    expect(search(s.file(), "bicycle").sources).toHaveLength(1);
    expect(search(s.file(), "bike").sources).toEqual([]);
    await s.ready();
    expect(search(s.file(), "bike").sources.map(x => x.id)).toEqual([original.id]);
    expect(search(s.store.pinned("garden", pin)!, "bike").sources).toEqual([]);
    expect(search(s.file(), "bike", 1, ["road", "blue"]).sources).toEqual([]);
    expect(search(s.file(), "bike", 1, ["road", "red"]).sources).toHaveLength(1);
    s.put(source(0, "orchard"));
    expect(search(s.file(), "bike").sources).toEqual([]);
    await s.ready();
    expect(search(s.file(), "bike").sources).toEqual([]);
    s.put(original);
    await s.ready();
    s.store.rebuildIndex();
    expect(search(s.file(), "bike").sources).toEqual([]);
    await s.ready();
    expect(search(s.file(), "bike").sources).toHaveLength(1);
    const second = openStore(s.dir);
    expect(withdrawSource(second, person, "garden", original.id, clock())).toMatchObject({ status: "withdrawn" });
    second.close();
    expect(search(s.file(), "bike").sources).toEqual([]);
    await s.ready();
    expect(search(s.file(), "bike").sources).toEqual([]);
    expect(search(s.store.pinned("garden", pin)!, "bicycle").sources).toEqual([]);
  } finally { s.close(); }
});

it("keeps binding knowledge first, counts the union once and never promotes past versions", async () => {
  const s = setup();
  try {
    const first = source(0);
    s.put(first, ...Array.from({ length: 80 }, (_, i) => source(i + 1)));
    await tick();
    s.put(source(1, "orchard"));
    const recorded = write(s.store, person, "garden", { type: "record", kind: "decision", text: "Use a bicycle", cites: [{ source: first.id }] }, clock());
    if (!recorded.ok) throw new Error(recorded.message);
    await s.ready();
    expect(search(s.file(), "bike").entries).toHaveLength(1);
    expect(write(s.store, person, "garden", { type: "correct", entryId: recorded.entryId, base: 1, text: "Visit the orchard", cites: [{ source: first.id }] }, clock())).toMatchObject({ status: "corrected" });
    await s.ready();
    expect(search(s.file(), "bike").entries).toEqual([]);
    expect(search(s.file(), "bicycle").history).toMatchObject([{ past: "replaced" }]);
    for (const task of ["bike", "bicycle"]) {
      const result = context(s.file(), { task, budget: 120 });
      if (result.status !== "ok") throw new Error(result.status);
      expect(result.included[0]?.text).toContain("Visit the orchard");
      expect(result.citations.map(x => x.id)).toContain(first.id);
      expect(result.usedTokens).toBeLessThanOrEqual(120);
      expect(result.omittedCount).toEqual({ no_match: 1, over_budget: 81 - result.included.length });
    }
    expect(context(s.file(), { task: "bike", budget: 1 }).status).toBe("required_exceeds_budget");
  } finally { s.close(); }
});

it("removes message vectors on revision and withdrawal without losing attribution or duplicating the source", async () => {
  const s = setup();
  try {
    const item = source(1, "orchard");
    s.put(item);
    const message = { id: "e-000000000000000000000001", route: "r-000000000001", kind: "reply" as const, author: "ben", submittedBy: "ana", sources: [item.id], links: [], at: clock() };
    const edit = (revision: number, text: string) => s.store.changeSpace("garden", () => ({
      write: { put: { occurrence: [{ ...message, receivedAt: clock(), revision, text }] } }, result: null,
    }), { actor: "admin", at: clock() });
    edit(0, "bicycle");
    await s.ready();
    expect(search(s.file(), "bike").sources).toMatchObject([{ id: item.id, exchange: [{ author: "ben", id: message.id }] }]);
    expect(JSON.stringify(context(s.file(), { task: "bike", budget: 500 }))).toContain(message.id);
    edit(1, "orchard");
    expect(search(s.file(), "bike").sources).toEqual([]);
    await s.ready();
    expect(search(s.file(), "bike").sources).toEqual([]);
    edit(2, "bicycle");
    await s.ready();
    expect(withdrawSource(s.store, person, "garden", item.id, clock())).toMatchObject({ status: "withdrawn", messages: 1 });
    await s.ready();
    expect(s.semantic.candidates("garden", "bike")).toEqual([]);
  } finally { s.close(); }
});

it("combines weak signals only for a link and its own explanation, even after reindexing out of order", async () => {
  const s = setup(() => ({ ...model, embed(text: string) {
    if (text === "travel") return Float32Array.of(1, 0);
    const x = text === "cycling" ? 0.35 : text === "pedals" ? 0.25 : 0;
    return Float32Array.of(x, Math.sqrt(1 - x * x));
  } }));
  try {
    const item = source(1, "orchard");
    s.put(item);
    const at = clock();
    const base = { route: "r-000000000001", author: "ben", submittedBy: "ana", at, receivedAt: at, sources: [item.id], revision: 0 };
    const link = { ...base, kind: "link" as const, id: "e-000000000000000000000001", text: "cycling", links: [item.url] };
    const other = { ...link, id: "e-000000000000000000000002", text: "orchard" };
    const explanation = { ...base, id: "e-000000000000000000000003", kind: "explanation" as const, text: "pedals", replyTo: link.id, links: [] };
    s.store.changeSpace("garden", () => ({ write: { put: { occurrence: [
      link, other, { ...explanation, id: "e-000000000000000000000004", kind: "reply" },
      { ...explanation, id: "e-000000000000000000000005", replyTo: other.id },
    ] } }, result: null }), { actor: "admin", at });
    const hits = () => search(s.file(), "travel").sources.map(x => x.id);
    await s.ready();
    expect(hits()).toEqual([]);
    s.store.changeSpace("garden", () => ({ write: { put: { occurrence: [explanation] } }, result: null }), { actor: "admin", at });
    await s.ready();
    expect(hits()).toEqual([item.id]);
    for (const [revision, text] of ["orchard", "cycling"].entries()) {
      s.store.changeSpace("garden", () => ({ write: { put: { occurrence: [{ ...link, text, revision: revision + 1 }] } }, result: null }), { actor: "admin", at });
      await s.ready();
      expect(hits()).toEqual(revision ? [item.id] : []);
    }
    s.store.changeSpace("garden", () => ({ write: { remove: { occurrence: [explanation.id] } }, result: null }), { actor: "admin", at });
    await s.ready();
    expect(hits()).toEqual([]);
  } finally { s.close(); }
});

it("keeps keyword reads working during model setup and indexes writes made during the wait", async () => {
  let finish!: (value: typeof model) => void;
  const pending = new Promise<typeof model>(resolve => { finish = resolve; });
  const s = setup(() => pending);
  try {
    await tick();
    s.put(source(0));
    await tick();
    expect(s.store.semanticState).toBe("warming");
    expect(search(s.file(), "bicycle").sources).toHaveLength(1);
    expect(search(s.file(), "bike").sources).toEqual([]);
    finish(model);
    await s.ready();
    expect(s.store.semanticState).toBe("ready");
    expect(search(s.file(), "bike").sources).toHaveLength(1);
  } finally { s.close(); }
});

it("never installs unverified model bytes or follows a redirect to another host", async () => {
  const dir = mkdtempSync(join(tmpdir(), "model-"));
  const request = vi.fn().mockResolvedValueOnce(new Response("bad bytes"))
    .mockResolvedValueOnce(Response.redirect("https://example.com/model"));
  vi.stubGlobal("fetch", request);
  try {
    await expect(cachedModel(dir)).rejects.toThrow("Unrecognized model");
    await expect(cachedModel(dir)).rejects.toThrow("Could not download");
    expect(request).toHaveBeenCalledTimes(2);
    expect(readdirSync(dir)).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("uses lexical results on model failure", async () => {
  const s = setup(() => { throw new Error("missing"); });
  try {
    s.put(source(0));
    await tick();
    expect(s.semantic.state).toBe("failed");
    expect(search(s.file(), "bicycle").sources).toHaveLength(1);
  } finally { s.close(); }
});
