import { numberField, terms, textField } from "./space-index";
import type { SqlDriver } from "./store";
import { document, rankVectors, type Vector } from "./vectors";

export interface EmbeddingBinding {
  run(model: string, input: { text: string[] }): Promise<unknown>;
}

export const HOSTED_MODEL = "@cf/baai/bge-small-en-v1.5";
const DIMENSIONS = 384;
const BATCH = 16;
const CACHE_BYTES = 72 * 1024 * 1024;
const MIN_SCORE = 0.70;
const PAIR_BASELINE = 0.6;

function normalized(row: unknown) {
  if (!Array.isArray(row) || row.length !== DIMENSIONS || !row.every(Number.isFinite)) throw Error("Invalid embedding");
  const norm = Math.hypot(...row);
  if (!norm || !Number.isFinite(norm)) throw Error("Invalid norm");
  return Float32Array.from(row, n => n / norm);
}

function quantize(value: Float32Array) {
  let max = 0;
  for (const n of value) max = Math.max(max, Math.abs(n));
  const bytes = Int8Array.from(value, n => Math.round(n * 127 / max));
  return { bytes, scale: 1 / Math.hypot(...bytes) };
}

type State = { space: string; lastKind: string | null; lastId: string; retry: number; pending: number };

/** The object owns the queue and the vectors. SQL writes never wait for inference. */
export class HostedIndex {
  private spaces: Set<string>;
  private cache?: { space: string; rows: Map<number, Vector>; version: unknown; size: number };
  private turn = 0;
  changed = false;

  constructor(private db: SqlDriver, private ai?: EmbeddingBinding, names = "") {
    this.spaces = new Set(ai ? names.split(",").map(s => s.trim()).filter(Boolean) : []);
  }

  start() {
    const db = this.db;
    db.transaction(() => {
      if (!this.spaces.size) {
        db.run("DROP TABLE IF EXISTS embedding_rows");
        db.run("DROP TABLE IF EXISTS embedding_spaces");
        return;
      }
      db.run(`CREATE TABLE IF NOT EXISTS embedding_spaces (
        space TEXT PRIMARY KEY, model TEXT, dimensions INTEGER, lastKind TEXT DEFAULT '', lastId TEXT DEFAULT '',
        failures INTEGER DEFAULT 0, retry INTEGER DEFAULT 0)`);
      db.run(`CREATE TABLE IF NOT EXISTS embedding_rows (
        ticket INTEGER PRIMARY KEY AUTOINCREMENT, space TEXT NOT NULL, seq INTEGER UNIQUE,
        ref TEXT, value BLOB)`);
      db.run("CREATE INDEX IF NOT EXISTS embedding_space ON embedding_rows(space,ticket)");
      db.run("CREATE INDEX IF NOT EXISTS embedding_jobs ON embedding_rows(space,ticket) WHERE value IS NULL");
      for (const row of db.all("SELECT space, model, dimensions FROM embedding_spaces")) {
        const space = textField(row, "space");
        if (this.spaces.has(space) && textField(row, "model") === HOSTED_MODEL && numberField(row, "dimensions") === DIMENSIONS) continue;
        db.run("DELETE FROM embedding_rows WHERE space=?", space);
        db.run("DELETE FROM embedding_spaces WHERE space=?", space);
      }
      for (const space of this.spaces) {
        db.run("INSERT OR IGNORE INTO embedding_spaces(space,model,dimensions) VALUES(?,?,?)", space, HOSTED_MODEL, DIMENSIONS);
      }
      this.changed = true;
    });
  }

  change(space: string, seq: number) {
    if (!this.spaces.has(space)) return;
    this.cache?.rows.delete(seq);
    this.db.run("INSERT OR REPLACE INTO embedding_rows(space,seq) VALUES(?,?)", space, seq);
    this.changed = true;
  }

  remove(space: string, seq: number) {
    if (!this.spaces.has(space)) return;
    this.cache?.rows.delete(seq);
    this.db.run("DELETE FROM embedding_rows WHERE space=? AND seq=?", space, seq);
  }

  private states() {
    if (!this.spaces.size) return [];
    return this.db.all(`SELECT space,lastKind,lastId,retry,EXISTS(
      SELECT 1 FROM embedding_rows r WHERE r.space=s.space AND value IS NULL
    ) AS pending FROM embedding_spaces s ORDER BY space`) as State[];
  }

  status(spaces: readonly string[]) {
    const rows = this.states().filter(row => spaces.includes(row.space));
    if (!rows.length) return "off";
    if (rows.some(r => r.retry > Date.now())) return "failed";
    return rows.some(r => r.lastKind !== null || r.pending) ? "warming" : "ready";
  }

  nextAlarm() {
    return Math.min(...this.states().filter(r => r.lastKind !== null || r.pending).map(r => Math.max(Date.now(), r.retry)));
  }

  private async embed(space: string, texts: string[], timeout: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        this.ai!.run(HOSTED_MODEL, { text: texts.map(t => t.slice(0, 1500)) }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error("Embedding timeout")), timeout); }),
      ]);
      const data = (result as { data?: unknown })?.data;
      if (!Array.isArray(data) || data.length !== texts.length) throw Error("Invalid batch");
      const values = data.map(normalized);
      this.db.run("UPDATE embedding_spaces SET failures=0,retry=0 WHERE space=? AND failures>0", space);
      return values;
    } catch {
      this.db.run(`UPDATE embedding_spaces SET failures=min(7,failures+1),
        retry=?+min(3600000,60000*(1 << failures)) WHERE space=?`, Date.now(), space);
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  /** One bounded page per alarm. A fresh ticket on each put guards against late results and reused record ids. */
  async pump() {
    const due = this.states().filter(r => (r.lastKind !== null || r.pending) && r.retry <= Date.now());
    if (!due.length) return;
    const { space, lastKind, lastId } = due[this.turn++ % due.length]!;
    const db = this.db;
    const jobs = db.transaction(() => {
      if (lastKind !== null) {
        // Seek in the existing (space, kind, id) index. New writes queue themselves, even before this cursor.
        const page = db.all(`SELECT seq,kind,id FROM records WHERE space=? AND (kind,id)>(?,?)
          ORDER BY kind,id LIMIT ?`, space, lastKind, lastId, BATCH);
        for (const row of page) {
          if (["source", "occurrence", "entry", "text"].includes(textField(row, "kind"))) {
            db.run("INSERT OR IGNORE INTO embedding_rows(space,seq) VALUES(?,?)", space, numberField(row, "seq"));
          }
        }
        const last = page.length === BATCH ? page.at(-1) : undefined;
        db.run("UPDATE embedding_spaces SET lastKind=?,lastId=? WHERE space=?",
          last ? textField(last, "kind") : null, last ? textField(last, "id") : "", space);
      }
      const pending = db.all(`SELECT e.ticket,e.seq,r.kind,r.body FROM embedding_rows e
        JOIN records r ON r.seq=e.seq AND r.space=e.space
        WHERE e.space=? AND e.value IS NULL ORDER BY e.ticket LIMIT ?`, space, BATCH);
      return pending.flatMap(row => {
        const ticket = numberField(row, "ticket");
        const doc = document(textField(row, "kind"), textField(row, "body"));
        if (doc?.text.trim() && doc.ids.length) {
          const { text, ...ref } = doc;
          return [{ ticket, seq: numberField(row, "seq"), text, ref }];
        }
        db.run("DELETE FROM embedding_rows WHERE ticket=?", ticket);
        return [];
      });
    });
    if (!jobs.length) return;
    const values = await this.embed(space, jobs.map(j => j.text), 15_000);
    if (!values) return;
    db.transaction(() => {
      jobs.forEach(({ ref, seq, ticket }, i) => {
        const { bytes, scale } = quantize(values[i]!);
        const metadata = JSON.stringify({ ...ref, scale });
        const published = db.run("UPDATE embedding_rows SET ref=?,value=? WHERE ticket=?", metadata, new Uint8Array(bytes.buffer), ticket);
        if (published && this.cache?.space === space) {
          this.cache.size += DIMENSIONS + 224 + metadata.length * 2;
          if (this.cache.size > CACHE_BYTES) this.cache = undefined;
          else this.cache.rows.set(seq, { ...ref, scale, value: bytes });
        }
      });
    });
  }

  enabled(space: string) {
    return this.spaces.has(space);
  }

  async query(space: string, query: string) {
    if (!this.enabled(space) || !terms(query).length || this.status([space]) === "failed") return;
    if (!this.db.all("SELECT 1 FROM embedding_rows WHERE space=? AND value IS NOT NULL LIMIT 1", space).length) return;
    return (await this.embed(space, [query], 2_000))?.[0];
  }

  private *rows(space: string): Generator<Vector> {
    const version = this.db.dataVersion();
    if (this.cache?.space === space && this.cache.version === version) return yield* this.cache.rows.values();
    this.cache = undefined;
    const rows = new Map<number, Vector>();
    let size = 0;
    let after = 0;
    for (;;) {
      const page = this.db.all(`SELECT ticket,seq,ref,value FROM embedding_rows
        WHERE space=? AND ticket>? AND value IS NOT NULL ORDER BY ticket LIMIT 256`, space, after);
      for (const row of page) {
        after = numberField(row, "ticket");
        const bytes = (row as { value: ArrayBuffer | Uint8Array }).value;
        if (bytes.byteLength !== DIMENSIONS) continue;
        const value = bytes instanceof Uint8Array ? new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new Int8Array(bytes);
        const ref = textField(row, "ref");
        const vector: Vector = { ...JSON.parse(ref), value };
        size += DIMENSIONS + 224 + ref.length * 2;
        if (size <= CACHE_BYTES) rows.set(numberField(row, "seq"), vector);
        else if (rows.size) rows.clear();
        yield vector;
      }
      if (page.length < 256) break;
    }
    if (size <= CACHE_BYTES) this.cache = { space, rows, version, size };
  }

  candidates(space: string, needle: Float32Array, allowed?: Set<string>) {
    return rankVectors(this.rows(space), needle, MIN_SCORE, allowed, PAIR_BASELINE);
  }
}
