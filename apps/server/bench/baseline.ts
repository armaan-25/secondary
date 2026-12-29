// What a person and an agent wait for, at 100, 1,000, 10,000 and 100,000 sources of invented data.
// Each size runs in its own process, so memory isn't shared between sizes. Requests go through the
// real HTTP app over the real store (node:sqlite, WAL, synchronous FULL) in process, so times are
// the server's own work without sockets. Seven in ten sources arrive as a Messages link, sometimes
// with an explanation or a reply, as capture makes them. The rest are added by hand with a note. A
// space keeps a dozen binding entries at every size, as a team does, so context measures ranking
// rather than the over-budget refusal. A cold start, memory and idle CPU are read from one more process
// that opens the finished database, as a restarted server would, so the generated data isn't counted.
//
//   cd apps/server && node_modules/.bin/tsx bench/baseline.ts [sizes...]
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { digest, type EntryFile, type Event, type Kind } from "@secondary/knowledge";
import { z } from "zod";
import { addPerson, hashToken, issueToken } from "../src/access";
import { createApp } from "../src/api";
import { sourceIdOf } from "../src/spaces";
import { openStore } from "../src/sqlite-node";
import type { Occurrence, Route, Source, Store } from "../src/store";

const SERVER = resolve(import.meta.dirname, "..");
const SIZES = [100, 1_000, 10_000, 100_000];
const SPACE = "bench";
const ROUTE = "r-000000000001";
const AT = "2026-12-01T12:00:00.000Z";
const ROUTE_START = "2026-11-01T00:00:00.000Z";
const ADMIN = "bench-admin-token-invented-0123456789abcdef";
const TAGS = ["paper", "repo", "soil", "compost", "tools", "beds", "pests", "water"];
const BUDGET = 1_800;
const REPS = 40;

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
const person = (id: string) => ({ kind: "person", id }) as const;

function entries(optional: number): EntryFile[] {
  const made: EntryFile[] = [];
  const entry = (kind: Kind, author: string, targets: string[] = []) => {
    const id = `k-${hex(made.length + 1, 12)}`;
    const events: Event[] = [{ type: "record", key: digest(["bench", id]), at: AT, by: person(author), author: person(author), text: words(14), evidence: [] }];
    made.push({ schemaVersion: 1, id, space: SPACE, kind, targets, events });
  };
  for (let i = 0; i < 8; i++) entry("decision", i % 2 ? "ben" : "ana");
  for (let i = 0; i < 3; i++) entry("constraint", "ana");
  entry("objection", "ben", ["k-000000000001"]);
  for (let i = 0; i < optional; i++) entry(i % 2 ? "lesson" : "preference", i % 3 ? "ana" : "ben");
  return made;
}

function seeded(size: number): { sources: Source[]; occurrences: Occurrence[]; entries: EntryFile[]; routes: Route[] } {
  const sources: Source[] = [];
  const occurrences: Occurrence[] = [];
  const said = (kind: Occurrence["kind"], author: string, text: string, links: string[], about: string, replyTo?: string) => {
    const id = `e-${hex(occurrences.length + 1, 24)}`;
    occurrences.push({ id, route: ROUTE, kind, author, submittedBy: "ana", at: AT, receivedAt: AT, text, links, sources: [about], ...(replyTo ? { replyTo } : {}), revision: 0 });
    return id;
  };
  for (let i = 0; i < size; i++) {
    const url = `https://example.com/item/${i}`;
    const id = sourceIdOf(url);
    const author = rand() < 0.5 ? "ana" : "ben";
    const tags = TAGS.filter(() => rand() < 0.2);
    if (rand() < 0.7) {
      sources.push({ id, url, title: `example.com/item/${i}`, addedBy: person(author), at: AT, notes: [], tags, route: ROUTE });
      const link = said("link", author, words(15), [url], id);
      if (rand() < 0.5) said("explanation", author, words(25), [], id, link);
      if (rand() < 0.3) said("reply", author === "ana" ? "ben" : "ana", words(15), [], id, link);
    } else {
      sources.push({ id, url, title: words(6), addedBy: person(author), at: AT, notes: [{ by: person(author), at: AT, text: words(30) }], tags });
    }
  }
  const route: Route = { id: ROUTE, channel: "messages", label: "ana and ben", participants: ["ana", "ben"], publisher: "ana", mode: "with-explanations", explainWithinSeconds: 600, version: 1, audience: ["ana", "ben"], consents: { ana: 1, ben: 1 }, createdAt: ROUTE_START, activeSince: ROUTE_START };
  return { sources, occurrences, entries: entries(Math.round(size / 20)), routes: [route] };
}

function token(store: Store, input: Parameters<typeof issueToken>[1]): string {
  const issued = issueToken(store, input, AT);
  if (!issued.ok) throw new Error(issued.message);
  return issued.token;
}

const quantile = (xs: readonly number[], q: number) => [...xs].sort((a, b) => a - b)[Math.max(0, Math.ceil(xs.length * q) - 1)] ?? Number.NaN;
const round = (n: number) => Number(n.toFixed(2));
const mib = (bytes: number) => round(bytes / 2 ** 20);

async function walls(n: number, run: (i: number) => Promise<unknown>): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const started = performance.now();
    await run(i);
    out.push(performance.now() - started);
  }
  return out;
}

const Receipts = z.object({ receipts: z.array(z.object({ status: z.string() })) });
const Found = z.object({ sources: z.array(z.object({ id: z.string() })) });

function caller(app: ReturnType<typeof createApp>) {
  return async (as: string, method: "GET" | "POST", path: string, body?: unknown) => {
    const init: RequestInit = { method, headers: { authorization: `Bearer ${as}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
    const response = await app.fetch(new Request(`http://127.0.0.1/v1/spaces/${SPACE}${path}`, init));
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${text.slice(0, 200)}`);
    return text;
  };
}

async function measure(size: number): Promise<Record<string, number>> {
  const dir = mkdtempSync(join(tmpdir(), "secondary-baseline-"));
  const store = openStore(dir);
  try {
    const started = performance.now();
    store.createSpace(SPACE);
    const data = seeded(size);
    store.updateSpace(SPACE, (file) => ({ next: { ...file, ...data }, result: null }), { actor: "admin", at: AT });
    addPerson(store, { id: "ana", name: "Ana" });
    addPerson(store, { id: "ben", name: "Ben" });
    const ana = token(store, { person: "ana", spaces: [SPACE], owner: true });
    token(store, { person: "ben", spaces: [SPACE] });
    const agent = token(store, { person: "ben", agent: "ben-codex", spaces: [SPACE] });
    const seedSeconds = (performance.now() - started) / 1_000;

    const call = caller(createApp(store, { adminHash: hashToken(ADMIN), version: "bench" }));
    const search = (q: string) => call(agent, "GET", `/search?q=${encodeURIComponent(q)}`);
    const context = (task: string) => call(agent, "POST", "/context", { task, budget: BUDGET });

    const queries = Array.from({ length: REPS + 3 }, () => words(3));
    const tasks = Array.from({ length: REPS + 3 }, () => words(12));
    for (const q of queries.slice(0, 3)) await search(q);
    for (const t of tasks.slice(0, 3)) await context(t);
    const searchWalls = await walls(REPS, (i) => search(queries[i + 3] ?? ""));
    const senderWalls = await walls(REPS, (i) => search(`from:ben ${word()}${i % 2 ? ` ${word()}` : ""}`));
    const contextWalls = await walls(REPS, (i) => context(tasks[i + 3] ?? ""));

    let fresh = 0;
    let second = 0;
    const event = (kind: "link" | "explanation", author: string, text: string, links: string[], replyTo?: string) => ({
      v: 1, id: `e-${hex(0x800000 + ++fresh, 24)}`, route: ROUTE, kind, author, at: new Date(Date.parse("2026-12-02T00:00:00.000Z") + 5_000 * ++second).toISOString(), text, links, ...(replyTo ? { replyTo } : {}), revision: 0,
    });
    const deliver = async (events: ReturnType<typeof event>[]) => {
      const receipts = Receipts.parse(JSON.parse(await call(ana, "POST", `/routes/${ROUTE}/events`, { events }))).receipts;
      const refused = receipts.find((receipt) => receipt.status !== "accepted");
      if (refused) throw new Error(`A delivered event was ${refused.status}.`);
    };
    const pairs = (n: number, batch: number) => Array.from({ length: n }, (_, i) => {
      const author = i % 2 ? "ana" : "ben";
      const link = event("link", author, words(15), [`https://example.com/delivered/${batch}/${i}`]);
      return [link, event("explanation", author, words(25), [], link.id)];
    }).flat();
    const batches = Array.from({ length: 20 }, (_, b) => pairs(25, b));
    const beforeBatches = process.cpuUsage();
    const ingestWalls = await walls(batches.length, (b) => deliver(batches[b] ?? []));
    const batchCpu = process.cpuUsage(beforeBatches);

    let found = 0;
    const marker = (i: number) => `qz${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}vex`;
    const searchableWalls = await walls(20, async (i) => {
      const url = `https://example.com/fresh/${i}`;
      await deliver([event("link", "ben", `${words(10)} ${marker(i)}`, [url])]);
      const hits = Found.parse(JSON.parse(await search(marker(i)))).sources;
      if (hits.some((hit) => hit.id === sourceIdOf(url))) found++;
    });

    let allBytes = 0;
    const allWalls = await walls(3, async () => {
      allBytes = (await call(agent, "GET", "/all")).length;
    });
    store.close();
    const restart = (mode: "--open" | "--pages") => {
      const out = execFileSync(process.execPath, ["--import", "tsx", import.meta.filename, mode, dir], { cwd: SERVER, encoding: "utf8", env: { ...process.env, BENCH_TOKEN: agent }, stdio: ["ignore", "pipe", "inherit"] });
      return Row.parse(JSON.parse(out.trim().split("\n").at(-1) ?? "{}"));
    };
    const restarted = restart("--open");
    const paged = restart("--pages");

    const disk = readdirSync(dir).reduce((sum, name) => sum + statSync(join(dir, name)).size, 0);
    const events = batches.reduce((sum, batch) => sum + batch.length, 0);
    return {
      sources: size,
      messages: data.occurrences.length,
      entries: data.entries.length,
      seedSeconds: round(seedSeconds),
      searchP50Ms: round(quantile(searchWalls, 0.5)),
      searchP95Ms: round(quantile(searchWalls, 0.95)),
      senderSearchP50Ms: round(quantile(senderWalls, 0.5)),
      senderSearchP95Ms: round(quantile(senderWalls, 0.95)),
      contextP50Ms: round(quantile(contextWalls, 0.5)),
      contextP95Ms: round(quantile(contextWalls, 0.95)),
      ingestEventsPerSecond: Math.round(events / (ingestWalls.reduce((a, b) => a + b, 0) / 1_000)),
      ingestBatchP50Ms: round(quantile(ingestWalls, 0.5)),
      ingestCpuMsPerBatch: round((batchCpu.user + batchCpu.system) / 1_000 / batches.length),
      messageToSearchableP50Ms: round(quantile(searchableWalls, 0.5)),
      messageToSearchableP95Ms: round(quantile(searchableWalls, 0.95)),
      messageSearchableFound: found,
      allP50Ms: round(quantile(allWalls, 0.5)),
      allMiB: mib(allBytes),
      ...restarted,
      ...paged,
      diskMiB: mib(disk),
    };
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Run as `--open dir`, in a new process. It times a first search on a cold open, reads memory after warm searches and context and again after one `/all`, then measures idle CPU. */
async function served(dir: string, token: string): Promise<Record<string, number>> {
  const opened = performance.now();
  const store = openStore(dir);
  try {
    const call = caller(createApp(store, { adminHash: hashToken(ADMIN), version: "bench" }));
    await call(token, "GET", `/search?q=${encodeURIComponent(words(3))}`);
    const coldFirstSearchMs = performance.now() - opened;
    for (let i = 0; i < REPS; i++) {
      await call(token, "GET", `/search?q=${encodeURIComponent(words(3))}`);
      await call(token, "POST", "/context", { task: words(12), budget: BUDGET });
    }
    const rss = process.memoryUsage().rss;
    await call(token, "GET", "/all");
    const rssAfterAll = process.memoryUsage().rss;
    /** V8 finishes compiling and collecting on its own threads after a burst; that isn't the server's idle cost. */
    await sleep(2_000);
    const idle = process.cpuUsage();
    await sleep(3_000);
    const spent = process.cpuUsage(idle);
    return { coldFirstSearchMs: round(coldFirstSearchMs), rssMiB: mib(rss), rssAfterAllMiB: mib(rssAfterAll), idleCpuMsPerSecond: round((spent.user + spent.system) / 1_000 / 3) };
  } finally {
    store.close();
  }
}

/** A separate process keeps the paged read out of the original single-response measurements. */
async function pages(dir: string, token: string) {
  const store = openStore(dir);
  try {
    const call = caller(createApp(store, { adminHash: hashToken(ADMIN), version: "bench" }));
    const expected = z.object({ sources: z.number() }).parse(JSON.parse(await call(token, "GET", ""))).sources;
    let cursor: string | null = null;
    let count = 0;
    let firstPageMs = 0;
    let maxPageBytes = 0;
    const started = performance.now();
    do {
      const text = await call(token, "GET", "/all?limit=1000" + (cursor ? "&cursor=" + cursor : ""));
      if (!count) firstPageMs = performance.now() - started;
      maxPageBytes = Math.max(maxPageBytes, Buffer.byteLength(text));
      const page = JSON.parse(text) as { sources: unknown[]; next: string | null };
      count += page.sources.length;
      if (page.sources.length > 1000 || count > expected || (page.next && !page.sources.length)) throw new Error("Invalid browse page.");
      cursor = page.next;
    } while (cursor);
    if (count !== expected) throw new Error(`Read ${count} of ${expected} sources.`);
    return { firstPageMs: round(firstPageMs), allPagesMs: round(performance.now() - started), maxPageMiB: mib(maxPageBytes), rssAfterPagesMiB: mib(process.memoryUsage().rss) };
  } finally {
    store.close();
  }
}

/** The installed command's start: `secondary --version` from the built CLI, in an empty home folder. */
function cliStartup(): Record<string, number | string> {
  const cli = join(SERVER, "../../packages/cli/dist/index.js");
  if (!existsSync(cli)) return { cliStartup: "skipped: run pnpm --filter @secondary/cli build first" };
  const home = mkdtempSync(join(tmpdir(), "secondary-baseline-home-"));
  try {
    const env = { PATH: process.env.PATH ?? "", HOME: home, SECONDARY_CONFIG: join(home, "config.json") };
    const times = Array.from({ length: 17 }, () => {
      const started = performance.now();
      const run = spawnSync(process.execPath, [cli, "--version"], { env, encoding: "utf8" });
      if (run.status !== 0) throw new Error(`secondary --version exited ${run.status}: ${run.stderr}`);
      return performance.now() - started;
    }).slice(1);
    return { cliVersionP50Ms: round(quantile(times, 0.5)), cliVersionP95Ms: round(quantile(times, 0.95)) };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const Row = z.record(z.string(), z.number());
const COLUMNS: [string, string][] = [
  ["sources", "sources"], ["seedSeconds", "seed s"], ["searchP50Ms", "search p50"], ["searchP95Ms", "p95"], ["senderSearchP50Ms", "from: p50"], ["senderSearchP95Ms", "p95"],
  ["contextP50Ms", "context p50"], ["contextP95Ms", "p95"], ["ingestEventsPerSecond", "events/s"], ["messageToSearchableP50Ms", "msg→found p50"], ["allP50Ms", "/all ms"], ["allMiB", "/all MiB"],
  ["coldFirstSearchMs", "cold search"], ["rssMiB", "RSS MiB"], ["rssAfterAllMiB", "after /all"], ["diskMiB", "disk MiB"], ["idleCpuMsPerSecond", "idle cpu ms/s"],
];

if (process.argv[2] === "--size") {
  console.log(JSON.stringify(await measure(Number(process.argv[3]))));
} else if (process.argv[2] === "--open") {
  console.log(JSON.stringify(await served(process.argv[3] ?? "", process.env.BENCH_TOKEN ?? "")));
} else if (process.argv[2] === "--pages") {
  console.log(JSON.stringify(await pages(process.argv[3] ?? "", process.env.BENCH_TOKEN ?? "")));
} else {
  const asked = process.argv.slice(2).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  const rows = (asked.length ? asked : SIZES).map((size) => {
    const out = execFileSync(process.execPath, ["--import", "tsx", import.meta.filename, "--size", String(size)], { cwd: SERVER, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 16 * 2 ** 20 });
    const row = Row.parse(JSON.parse(out.trim().split("\n").at(-1) ?? "{}"));
    console.log(JSON.stringify(row));
    return row;
  });
  console.log(JSON.stringify(cliStartup()));
  console.log(`\n| ${COLUMNS.map(([, label]) => label).join(" | ")} |\n|${COLUMNS.map(() => "---|").join("")}`);
  for (const row of rows) console.log(`| ${COLUMNS.map(([key]) => String(row[key] ?? "")).join(" | ")} |`);
}
