// The viewer's loading against a server that lists tags, routes and tokens, and one from before them.
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { browsePage, loadShared } from "./data";
import { garden } from "./test-spaces";

afterEach(() => vi.unstubAllGlobals());

const target = { url: new URL("http://127.0.0.1:1/"), token: "tok-ana" };
const { tags, routes, ...all } = garden;

type Line = { seq: number; at: string; actor: string; op: string; kind: string; id: string };
const AT = "2026-12-25T10:00:00.000Z";
const LINES: Line[] = [
  { seq: 2, at: AT, actor: "person:ana", op: "put", kind: "source", id: "s-000000000001" },
  { seq: 4, at: AT, actor: "agent:claude-code@ana", op: "put", kind: "entry", id: "k-000000000001\x1b[2J" },
  { seq: 6, at: AT, actor: "admin", op: "remove", kind: "route", id: "r-000000000001" },
];

function server(current: boolean, snapshot: object = all, lines: Line[] = LINES) {
  const app = new Hono();
  app.get("/v1/me", (c) => c.json({ kind: "person", person: "ana", spaces: ["garden"] }));
  app.get("/v1/spaces/garden/all", (c) => c.json(snapshot));
  app.get("/v1/spaces/garden/routes", (c) => c.json({ routes }));
  if (current) {
    app.get("/v1/spaces/garden/tags", (c) => c.json({ tags }));
    app.get("/v1/spaces/garden/log", (c) => {
      const since = Number(c.req.query("since") ?? 0);
      const limit = Number(c.req.query("limit") ?? 200);
      return c.json({ changes: lines.filter((line) => line.seq > since).slice(0, limit), last: lines.at(-1)?.seq ?? 0 });
    });
    app.get("/v1/tokens", (c) => c.json({ tokens: [{ id: "t-000000000001", kind: "person", person: "ana", spaces: ["garden"], createdAt: "2026-12-25T10:00:00.000Z" }] }));
  }
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => app.fetch(new Request(input, init)));
}

describe("loading the spaces", () => {
  it("reads the UI directory and only the requested page without login details", async () => {
    const paths: string[] = [];
    vi.stubGlobal("fetch", async (input: URL) => {
      const url = new URL(input);
      paths.push(url.pathname + url.search);
      if (url.pathname === "/v1/me") return Response.json({ person: "ana", spaces: ["garden"], token: "invented" });
      const page = url.searchParams.has("cursor") ? { name: "garden", sources: [all.sources[1]], next: null }
        : { ...all, sources: [all.sources[0]], next: "11.1" };
      return Response.json(page);
    });
    expect(await browsePage(target, {})).toEqual({ person: "ana", spaces: ["garden"] });
    const first = await browsePage(target, { space: "garden", limit: "1" });
    expect(first).toMatchObject({ name: "garden", next: "11.1", sources: [{ title: "Soil guide" }] });
    expect(await browsePage(target, { space: "garden", limit: "1", cursor: "11.1" })).toEqual({ name: "garden", sources: [all.sources[1]], next: null });
    await expect(browsePage(target, { cursor: "11.1" })).rejects.toThrow(/--space/);
    await expect(browsePage(target, { space: "garden", cursor: "11.1&extra=1" })).rejects.toThrow();
    await expect(browsePage(target, { space: "garden", limit: "1001" })).rejects.toThrow();
    expect(paths).toEqual(["/v1/me", "/v1/spaces/garden/all?limit=1&browse=1", "/v1/spaces/garden/all?limit=1&browse=1&cursor=11.1"]);
  });

  it("discards an interrupted snapshot and cleans messages on subsequent pages", async () => {
    const app = new Hono();
    app.get("/v1/me", c => c.json({ person: "ana", spaces: ["garden"] }));
    const cursors: (string | undefined)[] = [];
    app.get("/v1/spaces/garden/all", c => {
      const cursor = c.req.query("cursor");
      cursors.push(cursor);
      expect(c.req.query("limit")).toBe("1000");
      expect(c.req.query("browse")).toBe("1");
      if (cursors.length === 1) return c.json({ ...all, sources: [{ ...all.sources[0], title: "withdrawn" }], next: "11.2" });
      if (cursor === "11.2") return c.json({ code: "space_changed", message: "Reload" }, 409);
      if (!cursor) return c.json({ ...all, browse: { people: 2, members: ["ana", "ben\x1b[2J"], owner: true, projects: true, memory: "balanced" }, sources: [all.sources[0]], next: "12.2" });
      return c.json({ name: "garden", sources: [{ ...all.sources[1], project: "Coast\x1b[2J", exchange: [{ kind: "link", route: "r1", id: "m1", author: "ben", text: "safe\x1b[2J" }] }], next: null });
    });
    vi.stubGlobal("fetch", async (input: URL, init?: RequestInit) => app.fetch(new Request(input, init)));
    const space = (await loadShared(target)).spaces[0];
    expect(cursors).toEqual([undefined, "11.2", undefined, "12.2"]);
    expect(space?.browse).toMatchObject({ people: 2, members: ["ana", "ben [2J"], owner: true, projects: true });
    expect(space?.sources).toMatchObject([{ title: "Soil guide" }, { title: "Compost basics", project: "Coast [2J", exchange: [{ route: "r1", author: "ben", text: "safe [2J" }] }]);
  });

  it("reads each space's tags and routes and the person's tokens", async () => {
    server(true);
    const loaded = await loadShared(target);
    expect(loaded.spaces[0]).toMatchObject({ name: "garden", tags, routes });
    expect(loaded.tokens).toEqual([{ id: "t-000000000001", person: "ana", spaces: ["garden"], createdAt: "2026-12-25T10:00:00.000Z" }]);
  });

  it("cleans every exchange field and leaves a missing sender unknown", async () => {
    const line = { id: "m1", kind: "link", text: "safe\x1b[2J", submittedBy: "ana\r", at: null };
    server(true, { ...all, sources: [{ ...all.sources[0], exchange: [line] }] });
    const source = (await loadShared(target)).spaces[0]?.sources[0];
    expect(source?.exchange).toEqual([{ ...line, text: "safe [2J", submittedBy: "ana" }]);
    expect(source?.exchange?.[0]?.author).toBeUndefined();
  });

  it("works with a server from before tags and tokens, showing none", async () => {
    server(false);
    const loaded = await loadShared(target);
    expect(loaded.spaces[0]).toMatchObject({ name: "garden", tags: [], routes, log: { changes: [], last: 0 } });
    expect(loaded.tokens).toBeNull();
  });
});

describe("the change log", () => {
  it("reads who made each change, a person, their agent or the server, and cleans every field", async () => {
    server(true);
    const log = (await loadShared(target)).spaces[0]?.log;
    expect(log).toEqual({
      last: 6,
      changes: [
        { seq: 2, at: AT, by: { kind: "person", id: "ana" }, op: "put", kind: "source", id: "s-000000000001" },
        { seq: 4, at: AT, by: { kind: "agent", name: "claude-code", for: "ana" }, op: "put", kind: "entry", id: "k-000000000001 [2J" },
        { seq: 6, at: AT, by: null, op: "remove", kind: "route", id: "r-000000000001" },
      ],
    });
  });

  it("shows the newest 200 of a long log, reading from near the end", async () => {
    const lines = Array.from({ length: 1500 }, (_, i): Line => ({ seq: i + 1, at: AT, actor: "person:ana", op: "put", kind: "source", id: `s-${i + 1}` }));
    server(true, all, lines);
    const log = (await loadShared(target)).spaces[0]?.log;
    expect(log?.last).toBe(1500);
    expect(log?.changes).toHaveLength(200);
    expect(log?.changes[0]?.seq).toBe(1301);
    expect(log?.changes.at(-1)?.seq).toBe(1500);
  });
});
