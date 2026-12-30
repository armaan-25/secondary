import { createHash } from "node:crypto";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import { serverBase, SpaceError, type SpaceTarget } from "../space-client";
import { projectName, providerName, readFinished, type Archive } from "./trace";
import { syncTraces } from "./trace-sync";

type Transfer = { target: SpaceTarget; key: Buffer };
const digest = (...values: unknown[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");

const end = z.object({
  hook_event_name: z.literal("SessionEnd"), session_id: z.string().min(1),
  cwd: z.string().refine(isAbsolute), transcript_path: z.string().refine(isAbsolute).nullable(),
});

export function finishSession(store: Archive, event: unknown, cwd: string, folder: string, project: string, syncWith?: string) {
  const input = end.parse(event);
  projectName.min(1).parse(project.trim());
  if (!input.transcript_path || realpathSync(input.cwd) !== realpathSync(cwd)) return { skipped: true };
  const root = realpathSync(folder);
  const file = realpathSync(input.transcript_path);
  const child = relative(root, file);
  const stat = lstatSync(input.transcript_path);
  if (!child || child.startsWith(".." + sep) || isAbsolute(child) || !stat.isFile() || stat.nlink !== 1 ||
      !/\.(?:json|jsonl|ndjson)$/i.test(file)) throw new Error("Expected a finished export under the configured session folder.");
  if (syncWith && !lstatSync(syncWith).isDirectory()) throw new Error("Choose a watch directory for encrypted delivery.");
  const raw = readFinished(file);
  if (realpathSync(file) !== file || lstatSync(file).ino !== stat.ino) throw new Error("Session changed during import.");
  return store.put(raw, "", project, undefined, { session: input.session_id, folder: syncWith ? digest(realpathSync(syncWith), project) : undefined });
}

export function watchFolder(folder: string, project: string, provider = "", transfer?: Transfer) {
  projectName.min(1).parse(project.trim());
  if (provider) providerName.parse(provider);
  if (!lstatSync(folder).isDirectory()) throw new Error("Choose a directory of finished exports.");
  const root = realpathSync(folder);
  const dir = lstatSync(root);
  const server = transfer && serverBase(transfer.target.url);
  const scope = transfer && digest(root, project, provider, server, transfer.target.token, transfer.key);
  const names = () => {
    const current = lstatSync(root);
    if (!current.isDirectory() || current.dev !== dir.dev || current.ino !== dir.ino || realpathSync(root) !== root) {
      throw new Error("The watched folder changed. Review it before restarting.");
    }
    return readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isFile() && !entry.name.startsWith(".") && /\.trace\.(?:json|jsonl|ndjson)$/i.test(entry.name))
      .map(entry => entry.name).sort();
  };
  const preview = () => ({ folder: root, project, files: names().length, destination: server ?? "local only",
    note: transfer ? "Apply to archive and upload all current and future .trace files and pull this key's vault."
      : "Apply to archive current and future .trace files locally." });

  async function tick(store: Archive) {
    let imported = 0, uploaded = 0, blocked = 0;
    const skipped: string[] = [];
    for (const name of names()) {
      const file = join(root, name);
      try {
        const st = lstatSync(file, { bigint: true });
        if (!st.isFile() || st.nlink !== 1n) { skipped.push(name); continue; }
        const stamp = digest(file, project, provider, String(st.dev), String(st.ino), String(st.ctimeNs), String(st.size));
        if (scope && store.seenFile(digest(stamp, scope))) continue;
        let id = store.seenFile(stamp);
        if (!id) {
          const bytes = readFinished(file);
          const after = lstatSync(file, { bigint: true });
          if (st.ino !== after.ino || st.dev !== after.dev || st.ctimeNs !== after.ctimeNs || realpathSync(file) !== file) {
            skipped.push(name);
            continue;
          }
          const record = store.put(bytes, provider, project);
          id = record.id;
          if (!record.unchanged) imported++;
          store.rememberFile(stamp, id, scope);
        }
        if (scope) store.rememberFile(digest(stamp, scope), id, scope);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code?.startsWith("ERR_SQLITE")) throw error;
        skipped.push(name);
      }
    }
    if (!transfer || !scope) return { imported, skipped };
    const { key, target } = transfer;
    store.collectFinished(digest(root, project), scope);
    for (const id of store.queued(scope)) {
      try {
        await syncTraces(store, target, key, { apply: true, push: id });
        uploaded++;
      } catch (error) {
        if (!(error instanceof SpaceError) || error.code !== "trace_conflict") throw error;
        blocked++;
      }
      store.sent(scope, id);
    }
    const pull = await syncTraces(store, target, key, { apply: true });
    return { imported, uploaded, blocked, skipped, pull };
  }
  return { preview, tick };
}
