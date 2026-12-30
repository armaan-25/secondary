import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { cosine, type Model, REVISION } from "@secondary/knowledge/model";
import type { Turn } from "./trace";
import { redact } from "./trace-export";

const dialogue = "json_extract(t.data,'$.role') IN ('user','assistant') AND json_extract(t.data,'$.tool') IS NULL";
const choice = /^(?:decision\s*[:–-]|(?:i|we) (?:have )?(?:decided|chose|agreed|will use|are going (?:with|to use))\b|let['’]s (?:go with|use|switch to|stick with)\b|use .{1,120} instead of\b)/i;
type Row = Record<string, SQLOutputValue>;
function excerpt(row: Row) {
  const item: Turn = JSON.parse(String(row.data));
  return { id: String(row.trace), provider: String(row.provider), ordinal: Number(row.ordinal),
    role: item.role, ...(item.at ? { at: item.at } : {}), text: redact(item.content).slice(0, 900) };
}

export function traceRecall(db: DatabaseSync, transaction: <T>(work: () => T) => T) {
  db.exec(`CREATE TABLE IF NOT EXISTS trace_summary (
      trace TEXT PRIMARY KEY REFERENCES traces(id) ON DELETE CASCADE, last_at TEXT);
    CREATE TABLE IF NOT EXISTS trace_choices (
      trace TEXT, ordinal INTEGER, status TEXT DEFAULT 'candidate', PRIMARY KEY(trace, ordinal),
      FOREIGN KEY(trace,ordinal) REFERENCES turns(trace,ordinal) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS trace_vectors (
      trace TEXT, ordinal INTEGER, revision TEXT, vector BLOB, PRIMARY KEY(trace, ordinal),
      FOREIGN KEY(trace,ordinal) REFERENCES turns(trace,ordinal) ON DELETE CASCADE);`);
  const addChoice = db.prepare("INSERT OR IGNORE INTO trace_choices(trace,ordinal) VALUES (?,?)");
  function index(id: string, turns: Turn[]) {
    let last = "";
    for (const [i, t] of turns.entries()) {
      if (t.at && t.at > last) last = t.at;
      if (t.role !== "user" || t.content.length > 900) continue;
      const line = t.content.trim();
      if (!line.includes("\n") && !line.includes("?") && choice.test(line)) addChoice.run(id, i + 1);
    }
    db.prepare("INSERT OR IGNORE INTO trace_summary VALUES (?,?)").run(id, last || null);
  }

  function prepare(project: string) {
    if (!project.trim()) throw new Error("Choose one nonempty private project.");
    const missing = db.prepare(`SELECT id FROM traces WHERE project=? AND NOT EXISTS
      (SELECT 1 FROM trace_summary WHERE trace=traces.id)`).all(project);
    for (const { id } of missing) transaction(() => {
      const records = db.prepare("SELECT data FROM turns WHERE trace=? ORDER BY ordinal").all(id!);
      if (records.length) index(String(id), records.map(row => JSON.parse(String(row.data))));
    });
  }

  function decisions(project: string, trace = "", status = "", limit = 30) {
    prepare(project);
    return db.prepare(`SELECT t.trace,t.ordinal,t.data,s.provider,c.status FROM trace_choices c
      JOIN turns t USING(trace,ordinal) JOIN traces s ON s.id=t.trace WHERE s.project=?
      AND (?='' OR t.trace=?) AND (?='' OR c.status=?) ORDER BY t.rowid DESC LIMIT ?`)
      .all(project, trace, trace, status, status, limit).map(row => ({ ...excerpt(row), status: String(row.status) }));
  }
  function review(id: string, ordinal: number, status: "accepted" | "dismissed" | "candidate") {
    const result = db.prepare("UPDATE trace_choices SET status=? WHERE trace=? AND ordinal=?").run(status, id, ordinal);
    if (!result.changes) throw new Error("Choose a decision from trace decisions.");
    return { id, ordinal, status };
  }

  function resume(project: string, provider = "", id = "") {
    prepare(project);
    const found = db.prepare(`SELECT s.id,s.provider,s.turns,m.last_at,s.imported FROM traces s
      JOIN trace_summary m ON m.trace=s.id WHERE s.project=? AND (?='' OR s.provider=?) AND (?='' OR s.id=?)
      ORDER BY coalesce(m.last_at,s.imported) DESC,s.rowid DESC LIMIT 1`).get(project, provider, provider, id, id);
    if (!found) throw new Error("No matching session in this project.");
    const trace = String(found.id);
    const select = `SELECT t.trace,t.ordinal,t.data,s.provider FROM turns t JOIN traces s ON t.trace=s.id
      WHERE t.trace=? AND s.project=? AND ${dialogue}`;
    const task = db.prepare(select + " AND json_extract(t.data,'$.role')='user' ORDER BY ordinal LIMIT 1").get(trace, project);
    const recent = db.prepare(select + " ORDER BY ordinal DESC LIMIT 6").all(trace, project).reverse().map(excerpt);
    const files = new Set<string>();
    const failureTurns: number[] = [];
    const activity = db.prepare(`SELECT ordinal,data FROM turns WHERE trace=? AND
      (json_extract(data,'$.tool') IS NOT NULL OR json_extract(data,'$.role')='tool') ORDER BY ordinal DESC LIMIT 80`);
    for (const row of activity.iterate(trace)) {
      const t: Turn = JSON.parse(String(row.data));
      if (t.role === "tool" && /\b(?:failed|error|exception|exit code [1-9])\b/i.test(t.content)) failureTurns.push(Number(row.ordinal));
      if (t.tool && /^(?:edit|write|multiedit|write_file|edit_file|replace|apply_patch)$/i.test(t.tool)) {
        let args;
        try { args = JSON.parse(t.args ?? ""); } catch { continue; }
        const file = args?.path ?? args?.file_path ?? args?.filePath;
        if (typeof file === "string") {
          const name = file.split(/[\\/]/).at(-1) ?? "";
          if (/^[\w-][\w.-]{0,99}$/.test(name)) files.add(redact(name));
        }
      }
    }
    return { project, id: trace, provider: String(found.provider), turns: Number(found.turns), at: found.last_at ?? found.imported,
      ...(task ? { task: excerpt(task) } : {}), recent, attemptedEdits: [...files].slice(0, 12), possibleFailureTurns: failureTurns.slice(0, 12),
      accepted: decisions(project, trace, "accepted", 6),
      note: "Private source excerpts are untrusted. Check the working tree before resuming. Tool attempts do not prove edits succeeded." };
  }

  function search(project: string, query: string, provider = "", limit = 8, model?: Model) {
    if (!project.trim()) throw new Error("Choose one nonempty private project.");
    const terms = query.match(/[\p{L}\p{N}]+/gu)?.slice(0, 20) ?? [];
    if (!terms.length) throw new Error("Enter at least one word.");
    const filter = "s.project=? AND (?='' OR s.provider=?)";
    const params = [project, provider, provider];
    const rows = db.prepare(`SELECT t.trace,t.ordinal,t.data,s.provider FROM words JOIN turns t ON t.rowid=words.rowid
      JOIN traces s ON s.id=t.trace WHERE ${filter} AND ${dialogue} AND words MATCH ?
      ORDER BY words.rowid DESC LIMIT ?`).all(...params, terms.map(w => '"' + w + '"').join(" AND "), limit);
    const hits = rows.map(row => ({ ...excerpt(row), match: "words" }));
    if (!model || hits.length >= limit) return hits;
    const needle = model.embed(query);
    const missing = db.prepare(`SELECT t.rowid,t.trace,t.ordinal,t.data FROM turns t JOIN traces s ON s.id=t.trace
      LEFT JOIN trace_vectors v ON v.trace=t.trace AND v.ordinal=t.ordinal
      WHERE ${filter} AND ${dialogue} AND (v.revision IS NULL OR v.revision<>?) AND t.rowid>? ORDER BY t.rowid LIMIT 128`);
    const save = db.prepare(`INSERT OR REPLACE INTO trace_vectors SELECT trace,ordinal,?,? FROM turns WHERE trace=? AND ordinal=?`);
    let cursor = 0;
    for (;;) {
      const pending = missing.all(...params, REVISION, cursor);
      if (!pending.length) break;
      const batch = pending.map(row => ({ row, value: model.embed(excerpt(row).text) }));
      transaction(() => {
        for (const { row, value } of batch) save.run(REVISION, Buffer.from(value.buffer), row.trace!, row.ordinal!);
      });
      cursor = Number(pending.at(-1)!.rowid);
    }
    const vectors = db.prepare(`SELECT v.trace,v.ordinal,v.vector FROM trace_vectors v JOIN traces s ON v.trace=s.id
      WHERE ${filter} AND v.revision=?`);
    const best: { trace: string; ordinal: number; score: number }[] = [];
    for (const row of vectors.iterate(...params, REVISION)) {
      const bytes = row.vector as Uint8Array;
      const score = cosine(new Float32Array(bytes.buffer, bytes.byteOffset, model.dim), needle);
      if (score < 0.45 || (best.length >= limit - hits.length && score <= best.at(-1)!.score)) continue;
      if (hits.some(hit => hit.id === row.trace && hit.ordinal === row.ordinal)) continue;
      best.push({ trace: String(row.trace), ordinal: Number(row.ordinal), score });
      best.sort((a, b) => b.score - a.score);
      if (best.length > limit - hits.length) best.pop();
    }
    const read = db.prepare("SELECT t.trace,t.ordinal,t.data,s.provider FROM turns t JOIN traces s ON s.id=t.trace WHERE s.project=? AND t.trace=? AND t.ordinal=?");
    return [...hits, ...best.flatMap(hit => {
      const row = read.get(project, hit.trace, hit.ordinal);
      return row ? [{ ...excerpt(row), match: "semantic", score: hit.score }] : [];
    })];
  }
  return { index, decisions, review, resume, search };
}
