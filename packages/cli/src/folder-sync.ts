// `secondary sync` for a project's folder copy: reads the space's change log from where the last sync
// stopped, fetches only the items that changed, pinned to the newest change it read, and rewrites
// only their files. A removed item's files are deleted. Its own progress and the index SPACE.md is
// built from live in <folder>/.secondary-sync.json, so no sync ever reads the whole space. Every file
// is written to a temporary name and renamed into place.
import { randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { BINDING_FILE, type Binding, boundSpace, findBinding } from "./binding";
import { type Change, CopyEntrySchema, CopySourceSchema, ExchangeSchema, indexEntry, indexSource, renderEntry, renderLog, renderSource, renderSpace } from "./folder";
import { SpaceError, type SpaceTarget, serverBase, spaceRequest } from "./space-client";

export const STATE_FILE = ".secondary-sync.json";
const PAGE = 1_000;
const PARALLEL = 8;
/** Ids become file names, so only ids that can't climb out of the folder are written. */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

const StateSchema = z.object({
  server: z.string(),
  space: z.string(),
  last: z.number().int().min(0),
  sources: z.record(z.string().regex(SAFE_ID), z.object({ title: z.string(), url: z.string(), tags: z.array(z.string()) })).default({}),
  entries: z.record(z.string().regex(SAFE_ID), z.object({ kind: z.string(), state: z.string(), text: z.string() })).default({}),
});
type State = z.output<typeof StateSchema>;

const ChangeSchema = z.object({ seq: z.number().int(), at: z.string(), actor: z.string(), op: z.enum(["put", "remove"]), kind: z.string(), id: z.string() });
const LogSchema = z.object({ changes: z.array(ChangeSchema), last: z.number().int().min(0) });

export type CopyReport = { folder: string; space: string; from: number; to: number; written: number; removed: number };

/** The copy's folder, which must be inside the project the binding sits in: anyone can commit a binding. */
export function copyFolder(binding: Binding): string {
  if (!binding.folder) throw new SpaceError(`${binding.file} sets no folder.`, 0, "no_folder");
  const project = dirname(binding.file);
  const folder = resolve(project, binding.folder);
  const inside = relative(project, folder);
  if (!inside || inside.startsWith("..") || isAbsolute(inside)) throw new SpaceError(`${binding.file} names the folder ${binding.folder}, which isn't a folder inside the project.`, 0, "bad_binding");
  return folder;
}

/** An explicit project choice. Only the project file changes. Existing copies stay where they are. */
export async function setProject(target: SpaceTarget, dir: string, space: string, folder?: string | null): Promise<Binding> {
  const current = await findBinding(dir);
  const file = join(dir, BINDING_FILE);
  if (current && current.file !== file) throw new Error(`Open Browse in ${dirname(current.file)} to change this project.`);
  const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (stat && (!current || !stat.isFile())) throw new Error("Expected a regular project file.");
  const server = serverBase(target.url);
  const same = current && current.space === space && serverBase(new URL(current.server)) === server;
  if (folder !== undefined && !same) throw new Error("Set this space as the project default first.");
  const binding: Binding = { file, server, space };
  const next = folder === undefined ? same && current.folder : folder;
  if (next) {
    if (isAbsolute(next) || next.split(sep).includes("..") || next.startsWith("~")) throw new Error("Choose a folder inside this project.");
    binding.folder = next;
    const destination = copyFolder(binding);
    await checkCopyPath(dir, destination);
    const contents = await readdir(destination).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return [];
    });
    if (contents.length && await copiedUpTo(target, binding) === null) throw new Error("Choose an empty folder or a copy of this space.");
  }
  const previous = current ? JSON.parse(await readFile(file, "utf8")) : {};
  const data = JSON.stringify({ ...previous, server, space, folder: binding.folder }, null, 2) + "\n";
  if (stat) await writeAtomic(file, data, stat.mode & 0o777);
  else await writeFile(file, data, { flag: "wx", mode: 0o600 });
  return binding;
}

async function checkCopyPath(dir: string, folder: string) {
  let part = dir;
  for (const name of relative(dir, folder).split(sep)) {
    part = join(part, name);
    const stat = await lstat(part).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!stat) return;
    if (!stat.isDirectory()) throw new Error("Choose a directory inside this project without symbolic links.");
  }
}

export async function writeAtomic(path: string, text: string, mode = 0o444): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(temp, text, { flag: "wx", mode });
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** The state file can be committed with the project, so its ids are checked before any of them names a file to delete. */
async function readState(folder: string): Promise<State | null> {
  const file = join(folder, STATE_FILE);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
  try {
    return StateSchema.parse(JSON.parse(text));
  } catch {
    throw new SpaceError(`${file} isn't a state file secondary sync wrote. Delete it and run sync again to rebuild the copy.`, 0, "bad_copy_state");
  }
}

/** Every change after `since`, a page at a time, and the newest change number. */
async function changesSince(target: SpaceTarget, space: string, since: number): Promise<{ changes: Change[]; last: number }> {
  const changes: Change[] = [];
  let cursor = since;
  for (;;) {
    const page = LogSchema.parse(await spaceRequest(target, "GET", `v1/spaces/${encodeURIComponent(space)}/log?${new URLSearchParams({ since: String(cursor), limit: String(PAGE) })}`));
    changes.push(...page.changes);
    const next = page.changes.at(-1)?.seq;
    if (next === undefined || next >= page.last || page.changes.length < PAGE) return { changes, last: Math.max(page.last, next ?? 0, since) };
    cursor = next;
  }
}

/** Runs `work` over `items`, at most `limit` at a time. */
async function inParallel<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const item = items[next++];
        if (item !== undefined) await work(item);
      }
    }),
  );
}

/** A read that finds nothing: the item was withdrawn, or never was. Anything else is a real failure. */
const gone = (error: unknown) => error instanceof SpaceError && (error.status === 404 || error.status === 410) && error.code !== "unknown_change";

/** How far a binding's folder copy has caught up: the latest change its last sync wrote, or null before its first for this server and space. */
export async function copiedUpTo(target: SpaceTarget, binding: Binding): Promise<number | null> {
  const state = await readState(copyFolder(binding));
  return state && state.server === serverBase(target.url) && state.space === binding.space ? state.last : null;
}

/** Brings one binding's folder copy up to the newest change. */
export async function syncCopy(target: SpaceTarget, binding: Binding): Promise<CopyReport> {
  const space = boundSpace(binding, target);
  const folder = copyFolder(binding);
  await checkCopyPath(dirname(binding.file), folder);
  const server = serverBase(target.url);
  const before = await readState(folder);
  const fresh = !before || before.server !== server || before.space !== space;
  if (before && fresh) {
    for (const id of Object.keys(before.sources)) await rm(join(folder, "sources", id), { recursive: true, force: true });
    for (const id of Object.keys(before.entries)) await rm(join(folder, "entries", `${id}.md`), { force: true });
  }
  const state: State = fresh ? { server, space, last: 0, sources: {}, entries: {} } : before;
  const from = state.last;
  const { changes, last } = await changesSince(target, space, from);

  /** Only the newest change to each item matters. */
  const latest = new Map<string, Change>();
  for (const change of changes) if (SAFE_ID.test(change.id) && (change.kind === "source" || change.kind === "entry")) latest.set(`${change.kind}:${change.id}`, change);
  const at = `?${new URLSearchParams({ at: String(last) })}`;
  const base = `v1/spaces/${encodeURIComponent(space)}`;
  let written = 0;
  let removed = 0;
  const remove = async (change: Change) => {
    if (change.kind === "source") {
      await rm(join(folder, "sources", change.id), { recursive: true, force: true });
      delete state.sources[change.id];
    } else {
      await rm(join(folder, "entries", `${change.id}.md`), { force: true });
      delete state.entries[change.id];
    }
    removed++;
  };
  await inParallel([...latest.values()], PARALLEL, async (change) => {
    if (change.op === "remove") return remove(change);
    try {
      if (change.kind === "source") {
        const read = z.object({ source: CopySourceSchema, exchange: ExchangeSchema }).parse(await spaceRequest(target, "GET", `${base}/sources/${encodeURIComponent(change.id)}${at}`));
        await writeAtomic(join(folder, "sources", change.id, "source.md"), renderSource(read.source, read.exchange));
        state.sources[change.id] = indexSource(read.source);
      } else {
        const read = z.object({ entry: CopyEntrySchema }).parse(await spaceRequest(target, "GET", `${base}/entries/${encodeURIComponent(change.id)}${at}`));
        await writeAtomic(join(folder, "entries", `${change.id}.md`), renderEntry(read.entry));
        state.entries[change.id] = indexEntry(read.entry);
      }
      written++;
    } catch (error) {
      if (!gone(error)) throw error;
      await remove(change);
    }
  });

  if (fresh || changes.length) {
    await writeAtomic(join(folder, "SPACE.md"), renderSpace({ space, server, last, sources: state.sources, entries: state.entries }));
    await writeAtomic(join(folder, "log.jsonl"), renderLog([...(fresh ? [] : await keptLog(folder, from)), ...changes]));
  }
  /** Saved last: a sync that stops partway starts again from the same change, and rewriting a file twice is harmless. */
  await writeAtomic(join(folder, STATE_FILE), `${JSON.stringify({ ...state, last }, null, 2)}\n`);
  return { folder, space, from, to: last, written, removed };
}

/** The log lines already in the copy, up to the change it was synced to. */
async function keptLog(folder: string, upTo: number): Promise<Change[]> {
  let raw = "";
  try {
    raw = await readFile(join(folder, "log.jsonl"), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
  return raw
    .split("\n")
    .map((line) => ChangeSchema.safeParse(json(line)))
    .flatMap((parsed) => (parsed.success && parsed.data.seq <= upTo ? [parsed.data] : []));
}

function json(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}
