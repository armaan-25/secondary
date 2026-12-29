// CPU per request on invented spaces: a cold open (a fresh store, then the first search), warm
// search and context, both pinned to a change that 100 later notes came after, and the writes and
// reads of tags and text: an add with text and its related sources, a tag change, a search by tag
// and a search whose hits carry long texts to cut snippets from. Cold writes open a fresh store and
// make one write, as a Durable Object that just woke does: a new source, a note on one, a record and
// a proposal. It prints the median of process.cpuUsage over many runs, per size. No timing
// is asserted here or in the tests: it depends on the machine. Run it with
//   apps/server/node_modules/.bin/tsx apps/server/bench/requests.ts
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyWrite, type EntryFile, type Kind } from "@secondary/knowledge";
import type { Principal } from "../src/access";
import { addSource, context, search, sourceIdOf, tagSource, write } from "../src/spaces";
import { openStore } from "../src/sqlite-node";
import type { Occurrence, Source, SourceText } from "../src/store";

const AT = "2026-12-01T12:00:00.000Z";
const ana = { kind: "person", id: "ana" } as const;
const writer: Principal = { kind: "person", tokenId: "t-000000000001", person: "ana", spaces: ["bench"], author: ana };
const agent: Principal = { kind: "agent", tokenId: "t-000000000002", person: "ana", agent: "ana-claude", spaces: ["bench"], author: { kind: "agent", name: "ana-claude", for: "ana" } };
const LATER_NOTES = 100;
/** Every tenth source has a page of text this many words long, about 30,000 characters, near the limit. */
const TEXT_WORDS = 4_000;
const TAGS = ["paper", "repo", "soil", "compost", "tools", "beds", "pests", "water"];

let seed = 7;
const rand = () => {
  seed = (seed * 1103515245 + 12345) % 2 ** 31;
  return seed / 2 ** 31;
};
const SYLLABLES = ["ka", "lo", "mi", "ren", "tu", "sa", "vor", "eli", "pan", "dro", "qui", "zen", "ta", "mo", "fi", "gar"];
const syllable = (n: number) => SYLLABLES[n % SYLLABLES.length] ?? "ka";
const VOCABULARY = Array.from({ length: 5000 }, (_, i) => syllable(i) + syllable(i >> 4) + syllable(i >> 8));
/** A few words are common and most are rare, as in real text. */
const word = () => VOCABULARY[Math.floor(VOCABULARY.length * rand() ** 2.5)] ?? "kaka";
const words = (n: number) => Array.from({ length: n }, word).join(" ");
const hex = (n: number, width: number) => n.toString(16).padStart(width, "0");

function sources(n: number): Source[] {
  return Array.from({ length: n }, (_, i) => {
    const url = `https://example.com/item/${i}`;
    return { id: sourceIdOf(url), url, title: words(6), addedBy: ana, at: AT, notes: [{ by: ana, at: AT, text: words(50) }], tags: TAGS.filter(() => rand() < 0.2) };
  });
}

function texts(of: readonly Source[]): SourceText[] {
  return of.filter((_, i) => i % 10 === 0).map((source) => ({ id: source.id, text: words(TEXT_WORDS).slice(0, 32_000), by: ana, at: AT }));
}

function messages(n: number, about: readonly Source[]): Occurrence[] {
  return Array.from({ length: n }, (_, i) => {
    const source = about[Math.floor(rand() * about.length)];
    return { id: `e-${hex(i, 24)}`, route: "r-000000000001", kind: "link", author: "ana", submittedBy: "ana", at: AT, receivedAt: AT, text: words(20), links: [], sources: source ? [source.id] : [], revision: 0 };
  });
}

function entries(n: number): EntryFile[] {
  let made: EntryFile[] = [];
  let ids = 0;
  const kinds: Kind[] = ["decision", "constraint", "lesson", "preference", "lesson", "preference", "lesson", "preference", "lesson", "preference"];
  for (let i = 0; i < n; i++) {
    const outcome = applyWrite(made, { type: "record", by: ana, space: "bench", kind: kinds[i % kinds.length] ?? "lesson", text: words(12), evidence: [] }, { now: AT, newId: (prefix) => `${prefix}-${hex(++ids, 12)}` });
    if (!outcome.ok) throw new Error(JSON.stringify(outcome));
    made = [...made, ...outcome.changed];
  }
  return made;
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? Number.NaN;
function cpu(run: () => unknown): number {
  const start = process.cpuUsage();
  run();
  const spent = process.cpuUsage(start);
  return (spent.user + spent.system) / 1000;
}

function measure(size: { sources: number; messages: number; entries: number }) {
  const dir = mkdtempSync(join(tmpdir(), "bench-"));
  try {
    const made = sources(size.sources);
    const pages = texts(made);
    const writing = openStore(dir);
    writing.createSpace("bench");
    writing.updateSpace("bench", (file) => ({ next: { ...file, sources: made, texts: pages, occurrences: messages(size.messages, made), entries: entries(size.entries) }, result: null }), { actor: "admin", at: AT });
    /** Searches are a few words. A task for context is a phrase or a sentence, which matches far more. */
    const queries = Array.from({ length: 21 }, () => words(4));
    const tasks = Array.from({ length: 21 }, () => words(12));
    const pin = writing.log("bench", 0, 1).last;
    for (let i = 0; i < LATER_NOTES; i++) {
      const later = new Date(Date.parse(AT) + 60_000 * (i + 1)).toISOString();
      addSource(writing, writer, "bench", { url: made[Math.floor(rand() * made.length)]?.url ?? "https://example.com/item/0", note: words(20) }, later);
    }
    writing.close();

    const cold = queries.map((query) => {
      let fresh: ReturnType<typeof openStore> | undefined;
      const spent = cpu(() => {
        fresh = openStore(dir);
        const file = fresh.space("bench");
        if (file) search(file, query);
      });
      fresh?.close();
      return spent;
    });

    const store = openStore(dir);
    const file = store.space("bench");
    if (!file) throw new Error("The bench space is missing.");
    for (const query of queries) search(file, query);
    for (const task of [...queries, ...tasks]) context(file, { task, budget: 1_800 });
    const warmSearch = queries.map((query) => cpu(() => search(file, query)));
    const warmShortContext = queries.map((task) => cpu(() => context(file, { task, budget: 1_800 })));
    const warmContext = tasks.map((task) => cpu(() => context(file, { task, budget: 1_800 })));
    const then = store.pinned("bench", pin);
    if (!then) throw new Error("The pin is missing.");
    const firstPinnedContext = cpu(() => context(then, { task: tasks[0] ?? "", budget: 1_800 }));
    const pinnedSearch = queries.map((query) => cpu(() => search(then, query)));
    const pinnedContext = tasks.map((task) => cpu(() => context(then, { task, budget: 1_800 })));
    const tagSearch = queries.map((query, n) => cpu(() => search(file, query, 20, [TAGS[n % TAGS.length] ?? "soil"])));
    const tagOnly = TAGS.map((tag) => cpu(() => search(file, "", 20, [tag])));
    /** Searches made of words from the long texts, so their hits carry text to cut a snippet from. */
    const textQueries = pages.slice(0, 21).map((page) => page.text.split(" ").slice(2_000, 2_003).join(" "));
    const textSearch = textQueries.map((query) => cpu(() => search(store.space("bench") ?? file, query)));
    const adds = Array.from({ length: 21 }, (_, n) => cpu(() => addSource(store, writer, "bench", { url: `https://example.com/new/${n}`, title: words(6), note: words(20), text: words(TEXT_WORDS).slice(0, 32_000), tags: ["soil"] }, new Date(Date.parse(AT) + 3_600_000 + n).toISOString())));
    const tagging = Array.from({ length: 21 }, (_, n) => cpu(() => tagSource(store, writer, "bench", made[n * 7]?.id ?? "", { add: [`tag-${n}`] }, new Date(Date.parse(AT) + 7_200_000 + n).toISOString())));
    store.close();
    /** One write on a store just opened. Closing isn't counted: a Durable Object never closes its database. */
    const opened = (n: number, run: (store: ReturnType<typeof openStore>, at: string) => unknown) => {
      let fresh: ReturnType<typeof openStore> | undefined;
      const spent = cpu(() => {
        fresh = openStore(dir);
        run(fresh, new Date(Date.parse(AT) + 10_800_000 + n * 1_000).toISOString());
      });
      fresh?.close();
      return spent;
    };
    const coldAdd = Array.from({ length: 21 }, (_, n) => opened(n, (fresh, at) => addSource(fresh, writer, "bench", { url: `https://example.com/cold/${n}`, title: words(6), note: words(20) }, at)));
    const coldNote = Array.from({ length: 21 }, (_, n) => opened(n, (fresh, at) => addSource(fresh, writer, "bench", { url: made[n * 13]?.url ?? "https://example.com/item/0", note: words(20) }, at)));
    const coldRecord = Array.from({ length: 21 }, (_, n) => opened(n, (fresh, at) => write(fresh, writer, "bench", { type: "record", kind: "lesson", text: words(12), cites: [] }, at)));
    const coldPropose = Array.from({ length: 21 }, (_, n) => opened(n, (fresh, at) => write(fresh, agent, "bench", { type: "propose", kind: "lesson", text: words(12), cites: [] }, at)));
    const coldContext = tasks.map((task, n) => opened(n, (fresh) => {
      const space = fresh.space("bench");
      if (space) context(space, { task, budget: 1_800 });
    }));

    const ms = (value: number) => Number(value.toFixed(2));
    return { ...size, coldOpenAndSearchMs: ms(median(cold)), warmSearchMs: ms(median(warmSearch)), warmContext4WordsMs: ms(median(warmShortContext)), warmContext12WordsMs: ms(median(warmContext)), coldOpenAndContext12WordsMs: ms(median(coldContext)), firstPinnedContextMs: ms(firstPinnedContext), pinnedSearchMs: ms(median(pinnedSearch)), pinnedContext12WordsMs: ms(median(pinnedContext)), tagAndWordsSearchMs: ms(median(tagSearch)), tagOnlySearchMs: ms(median(tagOnly)), searchWithTextHitsMs: ms(median(textSearch)), addWithTextAndRelatedMs: ms(median(adds)), tagOneSourceMs: ms(median(tagging)), coldOpenAndAddMs: ms(median(coldAdd)), coldOpenAndNoteMs: ms(median(coldNote)), coldOpenAndRecordMs: ms(median(coldRecord)), coldOpenAndProposeMs: ms(median(coldPropose)) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const started = Date.now();
for (const size of [
  { sources: 2_000, messages: 5_000, entries: 200 },
  { sources: 10_000, messages: 0, entries: 0 },
]) {
  console.log(JSON.stringify(measure(size)));
}
console.log(`done in ${((Date.now() - started) / 1000).toFixed(1)} s`);
