import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadModel, type Model, REVISION, SHA256 } from "@secondary/knowledge/model";
import { type Hit, numberField, textField, terms } from "./space-index";
import type { SqlDriver } from "./store";
import { document, rankVectors, type Vector } from "./vectors";

const BATCH = 32;
const MAX_ROWS = 50_000;
const MIN_SCORE = 0.45;
export const INDEX_VERSION = `${REVISION}:records-v2`;
export const modelCache = () => join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "secondary", "models", REVISION);

/** The only remote input is a pinned public artifact. Never send a query, document or credential. */
async function download(file: keyof typeof SHA256) {
  let url = new URL(`https://huggingface.co/minishlab/potion-base-8M/resolve/${REVISION}/${file}`);
  const signal = AbortSignal.timeout(90_000);
  for (let i = 0; i < 5; i++) {
    if (url.protocol !== "https:" || (url.hostname !== "huggingface.co" && !url.hostname.endsWith(".hf.co")) || url.username || url.password || url.port) break;
    const response = await fetch(url, { signal, redirect: "manual", credentials: "omit" });
    if (response.status >= 300 && response.status < 400) {
      const next = response.headers.get("location");
      await response.body?.cancel();
      if (!next) break;
      url = new URL(next, url);
      continue;
    }
    if (!response.ok || !response.body) break;
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 32 * 1024 * 1024) throw new Error("Unexpected model size.");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  throw new Error("Could not download the pinned model.");
}

export async function cachedModel(dir: string): Promise<Model> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try { return loadModel(dir, true); }
  catch { /* Check each artifact before replacing missing or corrupt files. */ }
  for (const name of Object.keys(SHA256) as (keyof typeof SHA256)[]) {
    const path = join(dir, name);
    const valid = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex") === SHA256[name];
    const existing = await readFile(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (existing && valid(existing)) continue;
    const data = await download(name);
    if (!valid(data)) throw new Error("Unrecognized model file.");
    const temp = path + "." + randomUUID();
    try {
      await writeFile(temp, data, { mode: 0o600, flag: "wx" });
      await rename(temp, path);
    } finally { await rm(temp, { force: true }); }
  }
  return loadModel(dir, true);
}

// One generation per connection. A batch never crosses an await or holds a read transaction over a yield.
export class SemanticIndex {
  readonly version = INDEX_VERSION;
  private model?: Model;
  private generation: unknown;
  private cursor = 0;
  private pending?: NodeJS.Immediate;
  private dirty = new Set<number>();
  private spaces = new Map<string, Map<number, Vector>>();
  private owners = new Map<number, string>();
  state: "warming" | "ready" | "failed" | "closed" = "warming";

  private loading = false;

  constructor(private driver: SqlDriver, private load: () => Model | Promise<Model>) {
    this.rebuild();
  }

  static fromDirectory(driver: SqlDriver, dir: string) {
    return new SemanticIndex(driver, () => loadModel(dir, true));
  }

  static managed(driver: SqlDriver) {
    return new SemanticIndex(driver, () => cachedModel(modelCache()));
  }

  private clear() {
    this.cursor = 0;
    this.dirty.clear();
    this.owners.clear();
    this.spaces.clear();
    if (this.pending) clearImmediate(this.pending);
    this.pending = undefined;
  }

  close() {
    this.clear();
    this.model = undefined;
    this.state = "closed";
  }

  rebuild() {
    this.clear();
    this.generation = this.driver.dataVersion();
    this.schedule();
  }

  invalidate(seq: number) {
    if (this.state === "failed" || this.state === "closed") return;
    // Inserts beyond the high-water mark are covered by the next forward scan.
    if (seq > this.cursor) return this.schedule();
    this.spaces.get(this.owners.get(seq) ?? "")?.delete(seq);
    this.owners.delete(seq);
    if (this.dirty.size >= 1024) return this.rebuild();
    this.dirty.add(seq);
    this.schedule();
  }

  private fail() {
    this.clear();
    this.state = "failed";
    console.error("Shared semantic index unavailable. Using keyword search.");
  }

  private schedule() {
    this.state = "warming";
    if (this.loading) return;
    this.pending ??= setImmediate(() => {
      this.pending = undefined;
      try {
        if (!this.model) {
          const model = this.load();
          if (model instanceof Promise) {
            this.loading = true;
            void model.then(result => {
              this.loading = false;
              if (this.state === "closed") return;
              this.model = result;
              this.rebuild();
            }, () => {
              this.loading = false;
              if (this.state !== "closed") this.fail();
            });
            return;
          }
          this.model = model;
        }
        if (this.driver.dataVersion() !== this.generation) return this.rebuild();
        const batch = Array.from(this.dirty).slice(0, BATCH);
        for (const seq of batch) this.dirty.delete(seq);
        const select = "SELECT seq, space, kind, body FROM records WHERE kind IN ('source','entry','occurrence','text') AND ";
        const rows = batch.length
          ? this.driver.all(select + "seq IN (SELECT value FROM json_each(?))", JSON.stringify(batch))
          : this.driver.all(select + "seq > ? ORDER BY seq LIMIT ?", this.cursor, BATCH);
        for (const row of rows) {
          const seq = numberField(row, "seq");
          if (!batch.length) this.cursor = seq;
          const doc = document(textField(row, "kind"), textField(row, "body"));
          if (!doc?.text.trim()) continue;
          if (this.owners.size >= MAX_ROWS) return this.fail();
          const space = textField(row, "space");
          const vectors = this.spaces.get(space) ?? new Map<number, Vector>();
          vectors.set(seq, { kind: doc.kind, ids: doc.ids, link: doc.link, explanationOf: doc.explanationOf,
            value: this.model.embed(doc.text.slice(0, 4096)) });
          this.spaces.set(space, vectors);
          this.owners.set(seq, space);
        }
        if (batch.length || rows.length === BATCH) this.schedule();
        else this.state = "ready";
      } catch {
        this.fail();
      }
    });
  }

  candidates(space: string, query: string, allowed?: Set<string>): Hit[] {
    if (this.state !== "ready" || !this.model || !terms(query).length) return [];
    try {
      if (this.driver.dataVersion() !== this.generation) {
        this.rebuild();
        return [];
      }
      const needle = this.model.embed(query.slice(0, 4096));
      return rankVectors(this.spaces.get(space)?.values() ?? [], needle, MIN_SCORE, allowed);
    } catch {
      this.fail();
      return [];
    }
  }
}
