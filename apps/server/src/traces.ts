import { z } from "zod";
import type { LedgerLine, SqlDriver } from "./store";

export const Vault = z.string().regex(/^[0-9a-f]{64}$/);
export const TraceId = z.string().regex(/^tr_[0-9a-f]{64}$/);
export const Chunk = z.object({
  part: z.number().int().min(0).max(170),
  total: z.number().int().min(1).max(171),
  data: z.string().min(40).max(262184).regex(/^[A-Za-z0-9+/]+={0,2}$/),
}).strict().refine(c => c.part < c.total);

const State = z.object({ total: z.number(), present: z.number(), removed: z.number() });

/** Only encrypted chunks live here. Space snapshots, content indexes and agent reads never join these tables. */
export function traceStore(driver: SqlDriver, journal?: (line: LedgerLine) => void) {
  driver.run(`CREATE TABLE IF NOT EXISTS trace_parts (
    person TEXT, vault TEXT, id TEXT, part INTEGER, data TEXT NOT NULL,
    PRIMARY KEY(person,vault,id,part))`);
  driver.run(`CREATE TABLE IF NOT EXISTS trace_files (
    person TEXT, vault TEXT, id TEXT, total INTEGER, present INTEGER, removed INTEGER,
    PRIMARY KEY(person,vault,id))`);
  driver.run(`CREATE TABLE IF NOT EXISTS trace_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, person TEXT, vault TEXT, id TEXT, total INTEGER, removed INTEGER)`);
  driver.run("CREATE INDEX IF NOT EXISTS trace_feed ON trace_events(person,vault,seq)");

  function state(person: string, vault: string, id: string) {
    const raw = driver.all("SELECT total,present,removed FROM trace_files WHERE person=? AND vault=? AND id=?", person, vault, id)[0];
    return raw ? State.parse(raw) : undefined;
  }
  function upload(person: string, vault: string, id: string, chunk: z.infer<typeof Chunk>) {
    return driver.transaction(() => {
      const found = state(person, vault, id);
      if (found?.removed || (found && found.total !== chunk.total)) return null;
      const present = found?.present ?? 0;
      if (chunk.part < present) return { present };
      if (chunk.part !== present) return null;
      driver.run("INSERT INTO trace_parts VALUES(?,?,?,?,?)", person, vault, id, chunk.part, chunk.data);
      driver.run("INSERT OR REPLACE INTO trace_files VALUES(?,?,?,?,?,0)", person, vault, id, chunk.total, present + 1);
      if (present + 1 === chunk.total) {
        driver.run("INSERT INTO trace_events(person,vault,id,total,removed) VALUES(?,?,?,?,0)", person, vault, id, chunk.total);
      }
      return { present: present + 1 };
    });
  }
  function read(person: string, vault: string, id: string, part: number) {
    return driver.all(`SELECT data FROM trace_parts JOIN trace_files USING(person,vault,id)
      WHERE person=? AND vault=? AND id=? AND part=? AND total=present AND removed=0`, person, vault, id, part)[0];
  }
  function changes(person: string, vault: string, since: number) {
    return driver.all(`SELECT e.seq,e.id,e.total,e.removed FROM trace_events e
      JOIN trace_files f USING(person,vault,id) WHERE e.person=? AND e.vault=? AND e.seq>?
      AND e.removed=f.removed ORDER BY e.seq LIMIT 100`, person, vault, since);
  }
  function remove(person: string, vault: string, id: string, replay = false) {
    return driver.transaction(() => {
      const found = state(person, vault, id);
      if (!found && !replay) return false;
      if (!found?.removed) {
        driver.run("DELETE FROM trace_parts WHERE person=? AND vault=? AND id=?", person, vault, id);
        driver.run("INSERT OR REPLACE INTO trace_files VALUES(?,?,?,0,0,1)", person, vault, id);
        driver.run("INSERT INTO trace_events(person,vault,id,total,removed) VALUES(?,?,?,0,1)", person, vault, id);
        if (!replay) journal?.({ op: "remove_trace", person, vault, id, at: new Date().toISOString() });
        driver.markErasure();
      }
      return !replay || !found?.removed;
    });
  }
  const removed = (person: string, vault: string, id: string) => state(person, vault, id)?.removed === 1;
  return { upload, read, changes, remove, removed };
}
