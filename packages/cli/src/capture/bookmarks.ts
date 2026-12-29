// Bookmark exports are data. Parse the selected file locally, never open its links.
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { digest, normalizeTag, normalizeTags, scrubText, scrubUrl } from "@secondary/knowledge";
import { z } from "zod";
import { clean } from "../render/cards";
import { serverBase, spaceRequest, type SpaceTarget } from "../space-client";
import { isPublicHostname } from "./extract";

const Destination = z.object({
  space: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/), title: z.string().transform(clean),
  readers: z.array(z.string()), scope: z.string().length(64),
});
export type BookmarkDestination = z.infer<typeof Destination>;
const Choices = z.object({ person: z.string(), destinations: z.array(Destination) });
const Response = z.object({ results: z.array(z.object({
  status: z.enum(["added", "noted", "unchanged", "refused"]), id: z.string().optional(), code: z.string().optional(),
})) });

export async function destinations(target: SpaceTarget) {
  return Choices.parse(await spaceRequest(target, "GET", "v1/bookmarks"));
}

export type Bookmark = { url: string; title?: string; tags?: string[]; note?: string };

export function publicBookmark(raw: string, title?: string): Bookmark | undefined {
  if (!/^https?:\/\//i.test(raw)) return;
  const url = URL.parse(raw);
  if (!url || url.username || url.password || !isPublicHostname(url.hostname.replace(/\.$/, ""))) return;
  url.hash = "";
  for (const key of [...url.searchParams.keys()]) {
    if (/^(utm_.*|gclid|fbclid)$/i.test(key)) url.searchParams.delete(key);
  }
  const safe = scrubUrl(url.href);
  if (safe.length > 4000 || safe !== url.href) return;
  const label = clean(scrubText(title ?? "")).slice(0, 500);
  return { url: safe, ...(label && { title: label }) };
}

export async function sendBookmarks(target: SpaceTarget, dest: Pick<BookmarkDestination, "space" | "scope">, via: "browser" | "bookmarks", items: Bookmark[]) {
  const body = { scope: dest.scope, via, items };
  const { results } = Response.parse(await spaceRequest(target, "POST", "v1/spaces/" + encodeURIComponent(dest.space) + "/bookmarks", body));
  if (results.length !== items.length) throw new Error("Incomplete bookmark response. Retry the same selection.");
  return results;
}

type Visit = (url: string, title: string, path: readonly string[]) => void;
const entities = new Map([["amp", "&"], ["lt", "<"], ["gt", ">"], ["quot", '"'], ["apos", "'"], ["nbsp", " "]]);
function decode(value: string) {
  return value.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (match, raw: string) => {
    const name = raw.toLowerCase();
    if (!name.startsWith("#")) return entities.get(name) ?? match;
    const code = name.startsWith("#x") ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}

// The old Library's bookmark parser, retaining anchor titles and logical folder paths.
function netscape(html: string, visit: Visit) {
  const tokens = /<h3\b([^>]*)>([^<]*)<\/h3\s*>|<a\b([^>]*)>([^<]*)|<dl\b[^>]*>|<\/dl\s*>/gi;
  const stack: boolean[] = [];
  const path: string[] = [];
  let pending = "";
  for (const [token, attrs, name, link, title] of html.matchAll(tokens)) {
    if (attrs !== undefined) {
      pending = /\b(personal_toolbar_folder|unfiled_bookmarks_folder)\s*=\s*["']?true/i.test(attrs) ? "" : decode(name ?? "").trim();
    } else if (link !== undefined) {
      const href = /(?:^|\s)href\s*=\s*["']([^"']+)["']/i.exec(link)?.[1];
      if (href) visit(decode(href), decode(title ?? ""), path);
    } else if (token.startsWith("</")) {
      if (stack.pop()) path.pop();
    } else {
      stack.push(Boolean(pending));
      if (pending) path.push(pending);
      pending = "";
    }
  }
}

function chromium(text: string, visit: Visit) {
  const node = z.object({ type: z.string().optional(), name: z.string().optional(), url: z.string().optional(), children: z.array(z.unknown()).optional() });
  const { roots } = z.object({ roots: z.record(z.string(), node) }).parse(JSON.parse(text));
  function walk(children: unknown[], path: string[]) {
    if (path.length > 100) throw new Error("Bookmark folders are nested too deeply.");
    for (const child of children) {
      const item = node.parse(child);
      if (item.type === "url" && item.url) visit(item.url, item.name ?? "", path);
      if (item.type === "folder") walk(item.children ?? [], [...path, item.name?.trim() || "Untitled"]);
    }
  }
  for (const root of ["bookmark_bar", "other", "synced"]) walk(roots[root]?.children ?? [], []);
}

export const ImportOptions = z.object({
  folder: z.string().min(1).optional(), folderTags: z.boolean().optional(), tag: z.array(z.string()).default([]),
  apply: z.string().optional(),
});

export function readBookmarks(text: string, options: z.output<typeof ImportOptions>) {
  const tags = normalizeTags(options.tag);
  if (!tags.ok) throw new Error("Choose a valid tag.");
  const wanted = options.folder?.split("/") ?? [];
  const items = new Map<string, Bookmark>();
  let skipped = 0, ignoredTags = 0;
  const parse = text.trimStart().startsWith("{") ? chromium : netscape;
  parse(text, (url, title, path) => {
    if (wanted.some((folder, i) => path[i] !== folder)) return;
    const bookmark = publicBookmark(url, title);
    if (!bookmark) { skipped++; return; }
    const item = items.get(bookmark.url) ?? { ...bookmark, tags: [...tags.tags] };
    if (options.folderTags) {
      for (const folder of path) {
        const tag = normalizeTag(folder);
        if (!tag) ignoredTags++;
        else if (!item.tags!.includes(tag)) item.tags!.push(tag);
      }
    }
    items.set(bookmark.url, item);
  });
  return { items: [...items.values()], skipped, ignoredTags };
}

export async function importBookmarks(target: SpaceTarget, space: string, filename: string, options: z.output<typeof ImportOptions>) {
  const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let text: string;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 64 * 1024 * 1024) throw new Error("Choose a bookmark export file up to 64 MiB.");
    text = await file.readFile("utf8");
  } finally { await file.close(); }
  const { items, skipped, ignoredTags } = readBookmarks(text, options);
  if (!items.length) throw new Error("No eligible public links in this selection. Check the file and folder path.");
  const { person, destinations: choices } = await destinations(target);
  const dest = choices.find(d => d.space === space);
  if (!dest) throw new Error("Choose a space where you can edit.");
  const server = serverBase(target.url);
  const preview = digest([server, dest.scope, items]).slice(0, 12);
  const details = { server, space, person, readers: dest.readers, links: items.length, skipped, ignoredTags };
  if (!options.apply) return { ...details, tags: [...new Set(items.flatMap(item => item.tags ?? []))],
    preview, next: "Review these readers, then repeat with --apply " + preview };
  if (options.apply !== preview) throw new Error("Selection or access changed. Preview again without --apply.");
  const counts = { added: 0, noted: 0, unchanged: 0, refused: 0 };
  const failures: { index: number; code?: string }[] = [];
  for (let i = 0; i < items.length; i += 8) {
    const results = await sendBookmarks(target, dest, "bookmarks", items.slice(i, i + 8));
    results.forEach(({ status, code }, j) => {
      counts[status]++;
      if (status === "refused") failures.push({ index: i + j + 1, code });
    });
  }
  return { ...details, ...counts, failures };
}
