// In-process, invented sessions. Run with pnpm --filter @secondary/cli exec tsx bench/traces.ts [sessions].
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportTrace } from "../src/capture/trace-export";
import { openArchive } from "../src/capture/trace";

const count = Number(process.argv[2] ?? 1);
assert(Number.isInteger(count) && count > 0 && count <= 100);
const size = 6_000;
const fixture = (id: number) => Buffer.from(JSON.stringify({
  provider: "claude", id: "garden-" + id,
  messages: Array.from({ length: size }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    content: i === size - 2 ? "Ana chose mint in orchard" + id : "Ben recorded soil moisture in garden bed " + i,
  })),
}));
function measure(run: () => void) {
  const start = performance.now();
  run();
  return +(performance.now() - start).toFixed(3);
}
function sample(run: () => void) {
  run();
  const times = Array.from({ length: 40 }, () => measure(run)).sort((a,b) => a-b);
  return { p50: times[19], p95: times[37] };
}

const dir = mkdtempSync(join(tmpdir(), "sec-bench-"));
const file = join(dir, "traces", "private.db");
let store = openArchive(file);
try {
  for (let i = 1; i < count; i++) store.put(fixture(i));
  const raw = fixture(0);
  const importMs = measure(() => assert.equal(store.put(raw).turns, size));
  const duplicateMs = measure(() => assert.equal(store.put(raw).unchanged, true));
  store.close();
  store = openArchive(file);
  const id = store.list()[0]!.id;
  assert(store.get(id).raw.equals(raw));
  const rareMs = sample(() => assert.equal(store.list("orchard0")[0]?.id, id));
  const commonMs = sample(() => assert.equal(store.list("soil").length, 30));
  const lastPageMs = sample(() => assert.equal(store.turns(id, size - 29, 30).at(-1)?.ordinal, size));
  const htmlMs = measure(() => assert(exportTrace(store, id, "html").includes("orchard0")));
  console.log({ sessions: count, turns: size * count, bytes: statSync(file).size,
    importMs, duplicateMs, rareMs, commonMs, lastPageMs, htmlMs });
} finally {
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
