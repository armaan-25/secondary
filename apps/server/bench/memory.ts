import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { projects } from "../src/projects";
import { SemanticIndex } from "../src/semantic";
import { context, search, sourceIdOf } from "../src/spaces";
import { nodeDriver, openStore } from "../src/sqlite-node";
import { makeStore, readerOf, type Source } from "../src/store";

// Each pair of queries has exactly one relevant source, the title in its own row.
const judgments = [
  ["Repairing a broken bicycle chain", "bicycle chain", "fixing a damaged bike"],
  ["Reducing electricity consumption in apartments", "electricity consumption", "saving energy at home"],
  ["Canine nutrition and feeding schedules", "canine nutrition", "dog food and meal times"],
  ["Railway ticket refund policy", "railway refund", "money back for train fares"],
  ["Encrypted database backups", "encrypted backups", "secure copies of stored data"],
  ["Forecasting heavy rainfall and flooding", "rainfall flooding", "predicting severe wet weather"],
  ["Composting vegetable scraps", "composting scraps", "turn kitchen waste into fertilizer"],
  ["Restoring deleted photographs", "deleted photographs", "recover missing pictures"],
  ["Preventing injury during marathon training", "marathon injury", "avoid getting hurt running"],
  ["Automobile fuel efficiency", "fuel efficiency", "car gas mileage"],
  ["Hiring software engineers", "hiring engineers", "recruiting programmers"],
  ["Affordable rental housing", "rental housing", "cheap apartments for rent"],
  ["Orchard sensor protocol ZQ77", "ZQ77", "fruit tree sensor specification"],
  ["Clock drift incident QX42", "QX42", "time synchronization failure"],
  ["Library lending periods", "library lending", "how long can I borrow books"],
  ["Wind turbine maintenance", "wind turbine", "servicing wind generators"],
] as const;
const unrelated = ["violin concerto", "lunar eclipse", "medieval pottery", "pediatric dentistry", "volcanic eruptions", "knitting socks", "baseball scores", "coral reef ecology", "chain of command", "railway strike dates", "cooking recipes", "planetary orbits"];
const topics = ["railway bridge", "garden design", "software licensing", "data formats", "weather station", "housing survey", "food packaging", "chain stores", "training courses", "photography studio", "energy markets", "bike lanes"];
const by = { kind: "person", id: "ana" } as const;
const at = "2026-12-01T12:00:00.000Z";
function source(i: number): Source {
  const url = `https://example.com/item/${i}`;
  const title = judgments[i]?.[0] ?? `${topics[i % topics.length]} ${["planning", "costs", "case study", "annual report"][Math.floor(i / topics.length) % 4]} district ${i}`;
  return { id: sourceIdOf(url), url, title, at, addedBy: by, notes: [], tags: [] };
}

function classification() {
  const classify = projects(JSON.stringify({ bench: { "Blue Bay": ["lagoon", "delta"], Cedar: ["grove", "delta"] } })).get("bench")!;
  const cases: [string, string?][] = [
    ["Blue Bay schedule", "Blue Bay"], ["LAGOON!", "Blue Bay"], ["Cedar budget", "Cedar"], ["grove review", "Cedar"],
    ["Blue Bay and lagoon", "Blue Bay"], ["lagoon vs grove"], ["delta"], ["cedarwood"], ["blue bayou"], ["https://example.com/cedar"], ["unrelated"], ["the grove of trees"],
  ];
  let correct = 0, assigned = 0, relevant = 0, truePositive = 0;
  for (const [text, expected] of cases) {
    const result = classify(source(0), [{ text }]);
    if (result) assigned++;
    if (expected) relevant++;
    if (result === expected) correct++;
    if (result && result === expected) truePositive++;
  }
  return { cases: cases.length, correct, assigned, relevant, truePositive, precision: truePositive / assigned, recall: truePositive / relevant };
}

const now = () => performance.now();
const round = (n: number) => +n.toFixed(3);
function stats(times: number[]) {
  times.sort((a, b) => a - b);
  return { p50: round(times[Math.ceil(times.length * .5) - 1]!), p95: round(times[Math.ceil(times.length * .95) - 1]!), perSecond: Math.round(times.length * 1000 / times.reduce((a, b) => a + b)) };
}

async function run(dir: string, size: number, mode: string) {
  const path = process.env.SECONDARY_SPACE_MODEL_DIR;
  if (!path) throw new Error("Set SECONDARY_SPACE_MODEL_DIR");
  const seed = openStore(dir);
  seed.createSpace("bench");
  const sources = Array.from({ length: size }, (_, i) => source(i));
  const start = now();
  seed.updateSpace("bench", file => ({ next: { ...file, sources }, result: null }), { actor: "admin", at });
  const insertMs = now() - start;
  seed.close();
  global.gc?.();
  const cold = now();
  const driver = nodeDriver(dir);
  const semantic = mode === "lexical" ? undefined : SemanticIndex.fromDirectory(driver, path);
  const store = makeStore(driver, { semantic });
  const base = readerOf(store.space("bench")!);
  search(base, judgments[0][1], 10);
  const coldMs = now() - cold;
  async function ready() {
    while (semantic?.state === "warming") await tick();
    if (semantic && semantic.state !== "ready") throw new Error("Index failed");
  }
  await ready();
  const readyMs = now() - cold;
  // Ablation uses the production vector shortlist and hydration with BM25 switched off.
  const reader = mode === "vector" ? { ...base, match: () => [], matchCount: () => 0, matchHistory: () => [] } : base;
  function quality(column: 1 | 2) {
    const ranks = judgments.map((row, i) => search(reader, row[column], size).sources.findIndex(s => s.id === sources[i]!.id) + 1);
    const mean = (value: (r: number) => number) => round(ranks.reduce((sum, r) => sum + value(r), 0) / ranks.length);
    return { r3: mean(r => +(r > 0 && r <= 3)), r10: mean(r => +(r > 0)), mrr: mean(r => r ? 1 / r : 0) };
  }

  const irrelevant = unrelated.filter(q => search(reader, q, 10).sources.length).length;
  const queries = [...judgments.flatMap(row => row.slice(1)), ...unrelated];
  const searches: number[] = [], contexts: number[] = [];
  for (let repeat = 0; repeat <= 8; repeat++) for (const task of queries) {
    const a = now();
    search(reader, task, 10);
    const b = now();
    context(reader, { task, budget: 1000 });
    const c = now();
    if (repeat) { searches.push(b - a); contexts.push(c - b); }
  }
  global.gc?.();
  const rssMiB = round(process.memoryUsage().rss / 2 ** 20);
  const exact = quality(1), paraphrase = quality(2);
  const updates: number[] = [];
  for (let i = 0; i < 32; i++) {
    const a = now();
    store.changeSpace("bench", () => ({ write: { put: { source: [{ ...sources[i]!, title: `Revised orchard plan ${i}` }] } }, result: null }), { actor: "admin", at });
    await ready();
    updates.push(now() - a);
  }
  store.close();
  console.log(JSON.stringify({ size, mode, exact, paraphrase, irrelevant, coldMs: round(coldMs), readyMs: round(readyMs), insertMs: round(insertMs), search: stats(searches), context: stats(contexts), update: stats(updates), rssMiB }));
}

if (process.argv[2]) {
  const dir = mkdtempSync(join(tmpdir(), "memory-bench-"));
  try { await run(dir, Number(process.argv[2]), process.argv[3]!); }
  finally { rmSync(dir, { recursive: true, force: true }); }
} else {
  console.log(JSON.stringify(classification()));
  for (const size of [100, 1000, 10000]) for (const mode of ["lexical", "vector", "hybrid"]) {
    execFileSync(process.execPath, ["--expose-gc", "--import", "tsx", import.meta.filename, String(size), mode], { stdio: "inherit" });
  }
}
