import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { lstatSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { serverBase, spaceRequest, type SpaceTarget } from "../space-client";
import { MAX_TRACE, projectName, providerName, readFinished, traceId, type Archive } from "./trace";

const size = 192 * 1024;
const Feed = z.object({
  person: z.string().regex(/^[a-z0-9-]{1,40}$/),
  changes: z.array(z.object({
    seq: z.number().int().positive(), id: traceId, total: z.number().int().min(0).max(171), removed: z.union([z.literal(0), z.literal(1)]),
  })).max(100),
});

export function createKey(file: string) {
  writeFileSync(file, randomBytes(32), { mode: 0o600, flag: "wx" });
  return { path: file, note: "Keep this private. Transfer the key separately to your other device. The server cannot recover it." };
}

export function readKey(file: string) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== 32 || (stat.mode & 0o077)) throw new Error("Use a private 32-byte trace key with mode 0600.");
  const key = readFinished(file);
  if (key.length !== 32) throw new Error("Invalid trace key.");
  return key;
}

function seal(key: Buffer, context: string, plain: Buffer) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(context));
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), data]).toString("base64");
}

function unseal(key: Buffer, context: string, payload: string) {
  const bytes = Buffer.from(payload, "base64");
  const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
  cipher.setAAD(Buffer.from(context));
  cipher.setAuthTag(bytes.subarray(12, 28));
  try { return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]); }
  catch { throw new Error("Trace authentication failed. Nothing from this snapshot was imported."); }
}

export async function syncTraces(store: Archive, target: SpaceTarget, key: Buffer, options: { apply?: boolean; push?: string; remove?: string; rescan?: boolean }) {
  if (options.push && options.remove) throw new Error("Choose either --push or --remove.");
  if (options.rescan && (options.push || options.remove)) throw new Error("Rescan only applies to a pull.");
  const vault = createHash("sha256").update("secondary-traces-v1").update(key).digest("hex");
  const path = "v1/traces/" + vault;
  const identity = z.object({ person: z.string(), kind: z.literal("person") }).safeParse(await spaceRequest(target, "GET", "v1/me"));
  if (!identity.success) throw new Error("Use a person login for private trace sync.");
  const person = identity.data.person;
  const server = serverBase(target.url);
  const scope = JSON.stringify([server, person, vault]);
  const id = options.push ? store.info(options.push).id : options.remove ? traceId.parse(options.remove) : undefined;
  const action = options.push ? "push" : options.remove ? "remove" : "pull";
  const plan = { person, server, action, ...(id ? { id } : {}), ...(options.rescan ? { rescan: true } : {}) };
  if (!options.apply) return { ...plan, preview: true, note: "Add --apply to sync. Server removal leaves existing device copies intact." };
  const aad = (name: string, part: number, total: number) => JSON.stringify([1, person, vault, name, part, total]);
  if (options.remove && id) {
    const reply = await spaceRequest(target, "DELETE", path + "/" + id);
    return { ...plan, ...z.object({ removed: z.literal(id) }).parse(reply) };
  }
  if (options.push && id) {
    const { raw, ...meta } = store.get(id);
    const payload = Buffer.concat([Buffer.from(JSON.stringify(meta) + "\n"), raw]);
    const total = Math.ceil(payload.length / size);
    let sent = 0;
    for (let part = 0; part < total;) {
      const data = seal(key, aad(id, part, total), payload.subarray(part * size, (part + 1) * size));
      const reply = await spaceRequest(target, "POST", path + "/" + id, { data, total, part });
      part = z.object({ present: z.number().int().min(part + 1).max(total) }).parse(reply).present;
      sent++;
    }
    return { ...plan, total, requests: sent };
  }
  if (options.rescan) store.reset(scope);
  let since = store.checkpoint(scope);
  let imported = 0, removed = 0, unchanged = 0;
  for (;;) {
    const page = Feed.parse(await spaceRequest(target, "GET", path + "?since=" + since));
    if (person !== page.person) throw new Error("Sync login changed.");
    for (const change of page.changes) {
      if (change.seq <= since) throw new Error("Out-of-order trace page.");
      if (change.removed) removed++;
      else if (store.has(change.id)) unchanged++;
      else {
        const chunks: Buffer[] = [];
        for (let part = 0; part < change.total; part++) {
          const reply = await spaceRequest(target, "GET", path + "/" + change.id + "/" + part);
          const { data } = z.object({ data: z.string().min(40).max(262184) }).parse(reply);
          chunks.push(unseal(key, aad(change.id, part, change.total), data));
        }
        const payload = Buffer.concat(chunks);
        const end = payload.indexOf(10);
        if (end < 0 || end > 2048 || payload.length - end - 1 > MAX_TRACE) throw new Error("Invalid snapshot size.");
        const meta = z.object({ provider: providerName, project: projectName }).parse(JSON.parse(payload.subarray(0, end).toString()));
        const record = store.put(payload.subarray(end + 1), meta.provider, meta.project, change.id);
        if (record.unchanged) unchanged++;
        else imported++;
      }
      since = change.seq;
      store.advance(scope, since);
    }
    if (page.changes.length < 100) break;
  }
  return { ...plan, imported, unchanged, removedFromServer: removed, since };
}
