import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realSpace } from "../test-server";
import { importBookmarks, publicBookmark, readBookmarks } from "./bookmarks";

afterEach(() => vi.unstubAllGlobals());

it("keeps the selected folder, titles and decoded web links without leaking sibling names", () => {
  const html = '<DL><H3 PERSONAL_TOOLBAR_FOLDER="true">Bookmarks</H3><DL>' +
    '<H3>Papers</H3><DL><H3>To Read</H3><DL>' +
    '<A HREF="https://example.org/a?x=1&amp;y=2#intro">Ana &amp; Ben &#9733;</A>' +
    '<A HREF="https://example.org/a?x=1&amp;y=2#end">Again</A>' +
    '<A HREF="file:///something">Local</A></DL></DL>' +
    '<H3>Private</H3><DL><A HREF="https://example.org/a?x=1&amp;y=2">Private name</A></DL></DL></DL>';
  const parsed = readBookmarks(html, { tag: ["New"], folder: "Papers", folderTags: true });
  expect(parsed).toEqual({ items: [{ url: "https://example.org/a?x=1&y=2", title: "Ana & Ben ★", tags: ["new", "papers", "to-read"] }], skipped: 1, ignoredTags: 0 });
  expect(readBookmarks(html, { tag: [], folder: "Papers/To Read" }).items[0]?.tags).toEqual([]);
  expect(readBookmarks(html, { tag: [], folder: "Paper" }).items).toEqual([]);
});

it("drops nonweb, local, credential-bearing and signed URLs before sending", () => {
  for (const url of ["file:///tmp/file", "javascript:void(0)", "https://127.0.0.1/a", "http://ana.local./", "https://ana@example.org/", "https://example.org/?token=invented"]) {
    expect(publicBookmark(url)).toBeUndefined();
  }
  expect(publicBookmark("https://example.org/a?utm_source=folder&lang=en#read")).toEqual({ url: "https://example.org/a?lang=en" });
});

it("previews Chromium exports without a write, binds the input and audience, and retries batches safely", async () => {
  const server = await realSpace({ spaces: ["papers"], people: ["ana", "ben"] });
  vi.stubGlobal("fetch", server.fetch);
  const home = mkdtempSync(join(tmpdir(), "sec-bookmarks-"));
  try {
    const path = join(home, "export.json");
    const write = (n: number) => writeFileSync(path, JSON.stringify({ roots: { other: { children: [
      { type: "folder", name: "Ana", children: Array.from({ length: n }, (_, i) => ({ type: "url", name: "Paper " + i, url: "https://example.org/" + i })) },
    ] } } }));
    const target = { url: new URL("http://127.0.0.1:1"), token: server.tokens.ana! };
    const run = (apply?: string) => importBookmarks(target, "papers", path, { tag: ["trial"], apply });
    write(10);
    const plan = await run();
    if (!("preview" in plan)) throw new Error("Expected a preview");
    const { preview } = plan;
    expect(preview).toBeTruthy();
    expect(server.requests).toEqual(["GET /v1/bookmarks"]);
    write(11);
    await expect(run(preview)).rejects.toThrow(/changed/);
    write(10);
    await expect(importBookmarks({ ...target, token: server.tokens.ben! }, "papers", path, { tag: ["trial"], apply: preview })).rejects.toThrow(/changed/);
    expect(server.store.space("papers")?.sources).toHaveLength(0);
    expect(await run(preview)).toMatchObject({ added: 10, refused: 0 });
    expect(await run(preview)).toMatchObject({ added: 0, unchanged: 10 });
    expect(server.requests.filter(r => r.startsWith("POST"))).toHaveLength(4);
    expect(server.store.space("papers")?.sources[0]).toMatchObject({ title: "Paper 0", tags: ["trial"], saves: [{ by: { id: "ana" }, via: "bookmarks" }] });
  } finally {
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
});
