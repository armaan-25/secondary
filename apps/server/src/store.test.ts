// The store's own promises, below the HTTP API: it never saves what it can't read back, and text it
// said it erased is in no file, even when the erasing was cut short.
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Principal } from "./access";
import { addSource, context, exchangeOf, search, withdrawSource, write } from "./spaces";
import { openStore } from "./sqlite-node";
import { type Occurrence, SCHEMA_VERSION, type Store } from "./store";

const AT = "2026-12-01T00:00:00.000Z";
const by = { kind: "person", id: "ana" } as const;
const ana: Principal = { kind: "person", tokenId: "t-000000000001", person: "ana", spaces: ["garden"], author: by };

const open: { close: () => void }[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const opened of open.splice(0)) opened.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function garden() {
  const dir = mkdtempSync(join(tmpdir(), "store-"));
  dirs.push(dir);
  const store = openStore(dir);
  open.push(store);
  store.createSpace("garden");
  return { dir, store };
}

function reopen(store: Store, dir: string): Store {
  open.splice(open.indexOf(store), 1);
  store.close();
  const next = openStore(dir);
  open.push(next);
  return next;
}

const onDisk = (dir: string, word: string) => readdirSync(dir).some((file) => readFileSync(join(dir, file), "latin1").includes(word));

function add(store: Store, word: string, padding = 0): string {
  const added = addSource(store, ana, "garden", { url: `https://example.com/${word}`, title: word, note: `${word}${" pad".repeat(padding)}${word}` }, AT);
  if (!added.ok) throw new Error(added.message);
  return added.source.id;
}

describe("what the store saves", () => {
  it("is refused when it couldn't be read back, so one bad write can't make a space unreadable", () => {
    const { dir, store } = garden();
    add(store, "kept");
    const blank = { schemaVersion: 1 as const, id: "k-000000000001", space: "garden", kind: "lesson" as const, targets: [], events: [{ type: "record" as const, key: "0".repeat(64), at: AT, by, author: by, text: "   ", evidence: [] }] };
    expect(() => store.updateSpace("garden", (file) => ({ next: { ...file, entries: [blank] }, result: null }), { actor: "admin" })).toThrow();
    expect(store.space("garden")?.entries).toEqual([]);
    expect(reopen(store, dir).space("garden")?.sources).toHaveLength(1);
  });
});

describe("what the store erases", () => {
  /**
   * SQLite can leave a copy of a row in a page's unused space when it moves rows between pages. These
   * histories make it do that. Each one syncs the disk and rebuilds the file about 20 times, which
   * takes over a second alone and several times that while other suites share the disk.
   */
  it.each([222, 255, 182, 173])("is in no file after any withdrawal in history %i", { timeout: 30_000 }, (seed) => {
    const { dir, store } = garden();
    let state = seed * 7919 + 1;
    const next = () => {
      state = (state * 48271) % 2147483647;
      return state / 2147483647;
    };
    const live: { id: string; word: string }[] = [];
    const gone: string[] = [];
    for (let i = 0; i < 60; i++) {
      if (next() < 0.62 || !live.length) {
        const word = `mk${String(i).padStart(6, "0")}z`;
        live.push({ id: add(store, word, Math.floor(next() * next() * 950)), word });
        continue;
      }
      const [found] = live.splice(Math.floor(next() * live.length), 1);
      if (!found) continue;
      expect(withdrawSource(store, ana, "garden", found.id, AT)).toMatchObject({ status: "withdrawn" });
      gone.push(found.word);
      expect(gone.filter((word) => onDisk(dir, word)), `step ${i + 1}`).toEqual([]);
    }
    expect(gone.length).toBeGreaterThan(5);
  });

  it("is reported as still erasing while something else reads the file, and finished when asked again", { timeout: 30_000 }, () => {
    const { dir, store } = garden();
    const id = add(store, "leftover");
    const reader = new DatabaseSync(join(dir, "spaces.db"));
    open.push(reader);
    reader.exec("BEGIN; SELECT count(*) FROM records;");

    expect(withdrawSource(store, ana, "garden", id, AT)).toMatchObject({ ok: true, status: "erasing" });
    expect(store.space("garden")?.sources).toEqual([]);
    expect(onDisk(dir, "leftover")).toBe(true);

    reader.exec("COMMIT");
    expect(withdrawSource(store, ana, "garden", id, AT)).toMatchObject({ ok: true, status: "unchanged" });
    expect(onDisk(dir, "leftover")).toBe(false);
  });

  it("is finished at the next start when the server stopped right after the withdrawal was saved", () => {
    const { dir, store } = garden();
    const id = add(store, "leftover");
    store.updateSpace("garden", (file) => ({ next: { ...file, sources: [], withdrawn: [{ id, by, at: AT }] }, result: null }), { actor: "admin" });
    /** Closing the store would tidy its log. A copy of the open files is what a killed server leaves. */
    const killed = mkdtempSync(join(tmpdir(), "store-"));
    dirs.push(killed);
    for (const file of readdirSync(dir)) copyFileSync(join(dir, file), join(killed, file));
    expect(onDisk(killed, "leftover")).toBe(true);
    open.push(openStore(killed));
    expect(onDisk(killed, "leftover")).toBe(false);
  });
});

describe("the search index", () => {
  /** A space with every kind of searched text: titles, links, notes, messages, current entries, corrected and rejected ones, and a withdrawal. */
  function filled() {
    const { dir, store } = garden();
    const ids = ["compost", "tomato", "frost", "slugs"].map((word) => add(store, word));
    const message = (n: number, source: string, text: string): Occurrence => ({ id: `e-${String(n).padStart(24, "0")}`, route: "r-000000000001", kind: "link", author: "ana", submittedBy: "ana", at: AT, receivedAt: AT, text, links: [], sources: [source], revision: 0 });
    store.updateSpace("garden", (file) => ({ next: { ...file, occurrences: [message(1, ids[1] ?? "", "the greenhouse tomatoes need pinching"), message(2, ids[3] ?? "", "beer traps worked")] }, result: null }), { actor: "admin" });
    const recorded = write(store, ana, "garden", { type: "record", kind: "decision", text: "Turn the compost every week", cites: [{ source: ids[0] ?? "" }] }, AT);
    if (!recorded.ok) throw new Error(recorded.message);
    write(store, ana, "garden", { type: "correct", entryId: recorded.entryId, base: 1, text: "Turn the compost every fortnight", cites: [] }, AT);
    write(store, ana, "garden", { type: "record", kind: "lesson", text: "Frost came late in April", cites: [{ source: ids[2] ?? "" }] }, AT);
    withdrawSource(store, ana, "garden", ids[3] ?? "", AT);
    return { dir, store, ids };
  }
  const answers = (store: Store, ids: readonly string[]) => {
    const file = store.space("garden");
    if (!file) throw new Error("no space");
    const queries = ["compost week", "tomato greenhouse", "frost april", "beer traps", "fortnight", "example"];
    return {
      search: queries.map((query) => search(file, query)),
      context: queries.map((task) => context(file, { task, budget: 400 })),
      exchange: [...exchangeOf(file, ids)],
    };
  };

  it("answers the same after it's rebuilt from the records", () => {
    const { store, ids } = filled();
    const live = answers(store, ids);
    expect(live.search[1]?.sources.map((s) => s.id)).toEqual([ids[1]]);
    expect(live.search[3]?.sources).toEqual([]);
    expect(live.search[4]?.entries.map((e) => e.text)).toEqual(["Turn the compost every fortnight"]);
    expect(live.search[0]?.history.map((h) => h.text)).toEqual(["Turn the compost every week"]);
    store.rebuildIndex();
    expect(answers(store, ids)).toEqual(live);
  });

  it("is rebuilt when it's missing, or the database is of an older layout", () => {
    const { dir, store, ids } = filled();
    const live = answers(store, ids);
    /** Changes the file behind the store's back, then opens it again. */
    const reopenAfter = (before: Store, sql: string): Store => {
      open.splice(open.indexOf(before), 1);
      before.close();
      const db = new DatabaseSync(join(dir, "spaces.db"));
      db.exec(sql);
      db.close();
      const next = openStore(dir);
      open.push(next);
      return next;
    };
    const rebuilt = reopenAfter(store, "DROP TABLE search_text");
    expect(answers(rebuilt, ids)).toEqual(live);
    const upgraded = reopenAfter(rebuilt, "DROP TABLE search_text; DROP TABLE history_text; DROP TABLE refs; DROP TABLE entry_state; PRAGMA user_version = 2;");
    expect(answers(upgraded, ids)).toEqual(live);
    const check = new DatabaseSync(join(dir, "spaces.db"));
    expect(check.prepare("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
    check.close();
  });
});
