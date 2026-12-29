// Tags, a source's text, the tags a link's kind gives it, and the related sources an add answers with.
// Everything runs on invented spaces in temporary folders.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type SharedEvent, sharedEventId } from "@secondary/knowledge";
import { afterEach, describe, expect, it } from "vitest";
import { hashToken } from "./access";
import { createApp } from "./api";
import { openStore } from "./sqlite-node";
import { SCHEMA_VERSION } from "./store";

const ADMIN = "admin-secret-for-tests-only-0123456789";
const dirs: string[] = [];
const open: { close: () => void }[] = [];
afterEach(() => {
  for (const opened of open.splice(0)) opened.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Body = Record<string, unknown>;
type SourceBody = { id: string; url: string; title: string; tags: string[]; text?: string; textBy?: unknown; textAt?: string; snippet?: string };

function server(dataDir = mkdtempSync(join(tmpdir(), "tags-"))) {
  if (!dirs.includes(dataDir)) dirs.push(dataDir);
  const store = openStore(dataDir);
  open.push(store);
  const app = createApp(store, { adminHash: hashToken(ADMIN), version: "test" });
  const call = async (method: string, path: string, token: string, body?: unknown) => {
    const response = await app.request(path, { method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: (await response.json()) as Body };
  };
  return { store, dataDir, call };
}

/** Ana and Ben share "garden"; Ben's agent works in it. */
async function seeded() {
  const s = server();
  await s.call("POST", "/admin/spaces", ADMIN, { name: "garden" });
  for (const [id, name] of [["ana", "Ana"], ["ben", "Ben"]]) await s.call("POST", "/admin/people", ADMIN, { id, name });
  const issue = async (input: object) => ((await s.call("POST", "/admin/tokens", ADMIN, input)).body as { token: string }).token;
  const ana = await issue({ person: "ana", spaces: ["garden"] });
  const ben = await issue({ person: "ben", spaces: ["garden"] });
  const agent = await issue({ person: "ben", agent: "ben-claude", spaces: ["garden"] });
  const add = async (token: string, input: Body) => {
    const added = await s.call("POST", "/v1/spaces/garden/sources", token, input);
    if (added.status !== 200) throw new Error(`refused: ${JSON.stringify(added.body)}`);
    return added.body as { status: string; source: SourceBody; related: { id: string; url: string; title: string; tags: string[] }[] };
  };
  const search = async (query: string, token = ana) => (await s.call("GET", `/v1/spaces/garden/search?${query}`, token)).body as { sources: SourceBody[]; entries: unknown[]; history: unknown[] };
  return { ...s, ana, ben, agent, add, search };
}

describe("tags", () => {
  it("are normalized, kept without repeats, and refused past 40 characters, 20 a source, or when not a word", async () => {
    const s = await seeded();
    const added = await s.add(s.ana, { url: "https://example.com/soil", tags: ["  Soil Testing ", "soil_testing", "PH"] });
    expect(added.source.tags).toEqual(["soil-testing", "ph"]);

    for (const bad of ["c++", "", "-lead", "x".repeat(41), "émigré"]) {
      const refused = await s.call("POST", "/v1/spaces/garden/sources", s.ana, { url: "https://example.com/other", tags: [bad] });
      expect(refused, bad).toMatchObject({ status: 400, body: { code: "invalid_tag" } });
    }
    const many = Array.from({ length: 19 }, (_, n) => `t${n}`);
    expect((await s.call("POST", `/v1/spaces/garden/sources/${added.source.id}/tags`, s.ana, { add: many })).body).toMatchObject({ code: "invalid_tag" });
    const full = await s.call("POST", `/v1/spaces/garden/sources/${added.source.id}/tags`, s.ana, { add: many.slice(0, 18) });
    expect((full.body.source as SourceBody).tags).toHaveLength(20);
    expect(await s.call("POST", `/v1/spaces/garden/sources/${added.source.id}/tags`, s.ana, { add: ["one-more"] })).toMatchObject({ status: 400, body: { code: "invalid_tag" } });
    expect((await s.call("POST", `/v1/spaces/garden/sources/${added.source.id}/tags`, s.ana, { add: ["one-more"], remove: ["t0"] })).body).toMatchObject({ status: "tagged" });
    expect(await s.call("POST", "/v1/spaces/garden/sources/s-000000000000/tags", s.ana, { add: ["x"] })).toMatchObject({ status: 404, body: { code: "not_found" } });
  });

  it("are added and removed by an agent, logged with who changed them, and renamed only by a person", async () => {
    const s = await seeded();
    const soil = (await s.add(s.ana, { url: "https://example.com/soil", tags: ["soil"] })).source.id;
    const beds = (await s.add(s.ben, { url: "https://example.com/beds", tags: ["raised-beds", "soil"] })).source.id;
    const before = (await s.call("GET", "/v1/spaces/garden/log", s.ana)).body as { last: number };

    const tagged = await s.call("POST", `/v1/spaces/garden/sources/${soil}/tags`, s.agent, { add: ["Compost"], remove: ["soil"] });
    expect(tagged.body).toMatchObject({ ok: true, status: "tagged", source: { id: soil, tags: ["compost"] } });
    expect((await s.call("POST", `/v1/spaces/garden/sources/${soil}/tags`, s.agent, { add: ["compost"] })).body).toMatchObject({ status: "unchanged" });

    const refused = await s.call("POST", "/v1/spaces/garden/tags/rename", s.agent, { from: "soil", to: "earth" });
    expect(refused).toMatchObject({ status: 403, body: { code: "agents_propose" } });
    const renamed = await s.call("POST", "/v1/spaces/garden/tags/rename", s.ben, { from: "raised-beds", to: "compost" });
    expect(renamed.body).toMatchObject({ ok: true, status: "renamed", sources: 1 });
    expect((await s.call("POST", "/v1/spaces/garden/tags/rename", s.ben, { from: "absent", to: "other" })).body).toMatchObject({ status: "unchanged", sources: 0 });
    expect((await s.call("GET", `/v1/spaces/garden/sources/${beds}`, s.ana)).body.source).toMatchObject({ tags: ["compost", "soil"] });
    expect((await s.call("GET", "/v1/spaces/garden/tags", s.agent)).body).toEqual({ tags: [{ tag: "compost", count: 2 }, { tag: "soil", count: 1 }] });

    const log = (await s.call("GET", `/v1/spaces/garden/log?since=${before.last}`, s.ana)).body as { changes: { actor: string; op: string; kind: string; id: string }[] };
    expect(log.changes.map(({ actor, op, kind, id }) => [actor, op, kind, id])).toEqual([
      ["agent:ben-claude@ben", "put", "source", soil],
      ["person:ben", "put", "source", beds],
    ]);
    expect(JSON.stringify(log)).not.toMatch(/compost|raised|soil"/);
  });

  it("filter a search, every tag at once, with or without words", async () => {
    const s = await seeded();
    const both = (await s.add(s.ana, { url: "https://example.com/a", title: "Tomato blight", tags: ["tomato", "disease"] })).source.id;
    const one = (await s.add(s.ana, { url: "https://example.com/b", title: "Tomato staking", tags: ["tomato"] })).source.id;
    await s.add(s.ana, { url: "https://example.com/c", title: "Rose blight", tags: ["disease"] });
    await s.call("POST", "/v1/spaces/garden/writes", s.ana, { type: "record", kind: "lesson", text: "Tomato blight spreads in wet weather", cites: [] });

    const unfiltered = await s.search("q=tomato");
    expect(unfiltered.sources.map((x) => x.id).sort()).toEqual([both, one].sort());
    expect(unfiltered.entries).toHaveLength(1);
    expect((await s.search("q=tomato&tag=tomato&tag=disease")).sources.map((x) => x.id)).toEqual([both]);
    expect(await s.search("q=tomato&tag=tomato&tag=disease")).toMatchObject({ entries: [], history: [] });
    expect((await s.search("q=blight&tag=Tomato")).sources.map((x) => x.id)).toEqual([both]);
    expect((await s.search("tag=tomato")).sources.map((x) => x.id)).toEqual([one, both]);
    expect((await s.search("tag=tomato&tag=absent")).sources).toEqual([]);
    expect(await s.call("GET", "/v1/spaces/garden/search?q=tomato&tag=no!", s.ana)).toMatchObject({ status: 400, body: { code: "invalid_tag" } });
    /** A tag is a word of its source, so it's found without the filter too. */
    expect((await s.search("q=disease")).sources.map((x) => x.id).sort()).toHaveLength(2);
  });

  it("come from the link for papers, repositories, posts, videos and PDFs, however the source arrives", async () => {
    const s = await seeded();
    const kinds: [string, string[]][] = [
      ["https://arxiv.org/abs/2401.00001", ["paper"]],
      ["https://doi.org/10.1000/xyz", ["paper"]],
      ["https://github.com/example/tool", ["repo"]],
      ["https://gitlab.com/group/project/-/issues", ["repo"]],
      ["https://x.com/someone/status/123", ["post"]],
      ["https://bsky.app/profile/someone.example/post/3k", ["post"]],
      ["https://www.youtube.com/watch?v=abc", ["video"]],
      ["https://youtu.be/abc", ["video"]],
      ["https://example.com/files/report.pdf", ["pdf"]],
      ["https://example.com/plain", []],
    ];
    for (const [url, tags] of kinds) expect((await s.add(s.agent, { url, tags: ["mine"] })).source.tags, url).toEqual([...tags, "mine"]);

    /** A link a route shares makes its source the same way. */
    const route = ((await s.call("POST", "/v1/spaces/garden/routes", s.ana, { with: "ben", channel: "messages", label: "Ana and Ben", mode: "links-and-replies" })).body.route as { id: string }).id;
    for (const token of [s.ana, s.ben]) await s.call("POST", `/v1/spaces/garden/routes/${route}/consent`, token, { version: 1 });
    const link = "https://openreview.net/forum?id=abc";
    const event: SharedEvent = { v: 1, id: sharedEventId(route, "messages", "m1"), route, at: new Date(Date.now() + 60_000).toISOString(), kind: "link", author: "ana", text: link, links: [link], revision: 0 };
    expect((await s.call("POST", `/v1/spaces/garden/routes/${route}/events`, s.ana, { events: [event] })).body).toMatchObject({ receipts: [{ status: "accepted" }] });
    expect((await s.search("tag=paper")).sources.map((x) => x.url)).toContain(link);
  });

  it("backfills the first saver on layout 8 without crediting another person's note", async () => {
    const s = await seeded();
    const url = "https://example.com/old";
    const { id } = (await s.add(s.ana, { url, title: "Old soil notes" })).source;
    await s.add(s.ben, { url, note: "Soil sample" });
    open.pop()?.close();
    const db = new DatabaseSync(join(s.dataDir, "spaces.db"));
    db.exec("UPDATE records SET body = json_remove(body, '$.saves') WHERE kind = 'source'; DELETE FROM lookups WHERE term LIKE 'saved:%'; PRAGMA user_version = 8;");
    db.close();
    const again = server(s.dataDir);
    const saved = async (person: string) => (await again.call("GET", "/v1/spaces/garden/search?q=saved:" + person, s.ana)).body.sources;
    expect(await saved("ana")).toMatchObject([{ id }]);
    expect(await saved("ben")).toEqual([]);
    expect((await again.call("GET", "/v1/spaces/garden/search?q=sample", s.ana)).body.sources).toMatchObject([{ id }]);
  });

  it("read as none from a source written before the layout that added them, and work once it's opened", async () => {
    const s = await seeded();
    const id = (await s.add(s.ana, { url: "https://example.com/old", title: "Old soil notes", tags: ["soil"] })).source.id;
    const store = open.pop();
    store?.close();
    const db = new DatabaseSync(join(s.dataDir, "spaces.db"));
    db.exec("UPDATE records SET body = json_remove(body, '$.tags') WHERE kind = 'source'; DROP TABLE source_tags; PRAGMA user_version = 4;");
    db.close();

    const again = server(s.dataDir);
    expect((await again.call("GET", `/v1/spaces/garden/sources/${id}`, s.ana)).body.source).toMatchObject({ id, tags: [] });
    expect((await again.call("GET", "/v1/spaces/garden/search?q=soil", s.ana)).body).toMatchObject({ sources: [{ id, tags: [] }] });
    expect((await again.call("POST", `/v1/spaces/garden/sources/${id}/tags`, s.ana, { add: ["soil"] })).body).toMatchObject({ status: "tagged" });
    expect((await again.call("GET", "/v1/spaces/garden/search?tag=soil", s.ana)).body).toMatchObject({ sources: [{ id }] });
    const check = new DatabaseSync(join(s.dataDir, "spaces.db"));
    expect(check.prepare("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
    check.close();
  });
});

/** A page's worth of invented text with one rare word deep inside it. */
const page = (rare: string) => `${"Mulch keeps the beds damp through the dry months. ".repeat(40)}Gardeners in the valley swear by ${rare} for the heaviest clay. ${"Water early in the morning. ".repeat(40)}`.trim();

describe("a source's text", () => {
  it("is set once, by whoever gave it first, and never overwritten", async () => {
    const s = await seeded();
    const before = ((await s.call("GET", "/v1/spaces/garden/log", s.ana)).body as { last: number }).last;
    const first = await s.add(s.agent, { url: "https://example.com/clay", text: page("gypsum") });
    expect(first.source).toMatchObject({ textBy: { kind: "agent", name: "ben-claude", for: "ben" } });
    expect(first.source.textAt).toEqual(expect.any(String));
    const credited = await s.add(s.ana, { url: "https://example.com/clay", text: "Something else entirely" });
    expect(credited.status).toBe("noted");
    expect(credited.source).toMatchObject({ text: page("gypsum"), saves: [{ by: first.source.textBy }, { by: { id: "ana" } }] });
    const again = await s.add(s.ana, { url: "https://example.com/clay", text: "Something else entirely" });
    expect(again.status).toBe("unchanged");
    const later = await s.add(s.ana, { url: "https://example.com/clay", note: "worked for us", text: "Something else entirely" });
    expect(later.status).toBe("noted");
    const read = (await s.call("GET", `/v1/spaces/garden/sources/${first.source.id}`, s.ana)).body.source as SourceBody;
    expect(read.text).toBe(page("gypsum"));
    expect(read).toMatchObject({ textBy: first.source.textBy, textAt: first.source.textAt });
    const log = (await s.call("GET", `/v1/spaces/garden/log?since=${before}`, s.ana)).body as { changes: { actor: string; kind: string; id: string }[] };
    expect(log.changes.map(({ actor, kind, id }) => [actor, kind, id])).toEqual([
      ["agent:ben-claude@ben", "source", first.source.id],
      ["agent:ben-claude@ben", "text", first.source.id],
      ["person:ana", "source", first.source.id],
      ["person:ana", "source", first.source.id],
    ]);

    /** A source added without text takes it the first time someone gives it, with its secrets scrubbed like a note's. */
    const bare = await s.add(s.ana, { url: "https://example.com/bare" });
    expect(bare.source.text).toBeUndefined();
    const given = await s.add(s.ben, { url: "https://example.com/bare", text: "Ask the nursery. api_key=abc123secret" });
    expect(given).toMatchObject({ status: "noted", source: { text: "Ask the nursery. [REDACTED]", textBy: { kind: "person", id: "ben" } } });
    expect(await s.call("POST", "/v1/spaces/garden/sources", s.ana, { url: "https://example.com/long", text: "x".repeat(32_001) })).toMatchObject({ status: 400 });
  });

  it("is searched, comes back from search as a short snippet around the match, and in full from a read", async () => {
    const s = await seeded();
    const id = (await s.add(s.ana, { url: "https://example.com/clay", title: "Clay soil", text: page("gypsum") })).source.id;
    await s.add(s.ana, { url: "https://example.com/gypsum", title: "Gypsum for clay" });
    const found = await s.search("q=gypsum");
    /** A word of a title counts for more than the same word deep in a text. */
    expect(found.sources.map((x) => x.id)[1]).toBe(id);
    const hit = found.sources.find((x) => x.id === id);
    expect(hit?.text).toBeUndefined();
    expect(hit?.snippet?.length).toBeLessThanOrEqual(300);
    expect(hit?.snippet).toContain("swear by gypsum for the heaviest clay");
    expect((await s.search("q=mulch")).sources[0]?.snippet).toMatch(/^Mulch keeps/);
    expect(((await s.call("GET", `/v1/spaces/garden/sources/${id}`, s.ana)).body.source as SourceBody).text).toBe(page("gypsum"));

    const context = (await s.call("POST", "/v1/spaces/garden/context", s.agent, { task: "gypsum for clay", budget: 2_000 })).body as { included: { ref: string; text: string }[] };
    const item = context.included.find((included) => included.ref === id);
    /** Context never reads page texts: a source matched by its text is listed by its link, title and notes, and read_source has the rest. */
    expect(item?.text).toContain("Clay soil");
    expect(item?.text).not.toContain("Mulch");
  });

  it("shows in a read pinned to a change only if it was given by then", async () => {
    const s = await seeded();
    const id = (await s.add(s.ana, { url: "https://example.com/clay", title: "Clay soil" })).source.id;
    const pin = ((await s.call("GET", "/v1/spaces/garden/log", s.ana)).body as { last: number }).last;
    await s.add(s.ben, { url: "https://example.com/clay", text: page("gypsum") });
    await s.call("POST", `/v1/spaces/garden/sources/${id}/tags`, s.ben, { add: ["clay"] });

    const then = (await s.call("GET", `/v1/spaces/garden/sources/${id}?at=${pin}`, s.ana)).body.source as SourceBody;
    expect(then.text).toBeUndefined();
    expect(then.textBy).toBeUndefined();
    /** Tags are current, even at a pin. */
    expect(then.tags).toEqual(["clay"]);
    expect((await s.search(`q=gypsum&at=${pin}`)).sources).toEqual([]);
    expect((await s.search(`q=clay&tag=clay&at=${pin}`)).sources.map((x) => x.id)).toEqual([id]);
    expect((await s.search("q=gypsum")).sources.map((x) => x.id)).toEqual([id]);
    expect((await s.call("GET", "/v1/spaces/garden/search?q=gypsum&at=999999", s.ana)).status).toBe(404);
  });

  it("is in no read and no file once its source is withdrawn, after a tag change rewrote its row", async () => {
    const s = await seeded();
    const rare = "quorvelanth";
    const id = (await s.add(s.ana, { url: "https://example.com/secret-recipe", title: "Potting mix", text: page(rare), tags: ["mix"] })).source.id;
    await s.add(s.ana, { url: "https://example.com/kept", title: "Kept", text: page("ordinary") });
    expect((await s.search(`q=${rare}`)).sources.map((x) => x.id)).toEqual([id]);
    await s.call("POST", `/v1/spaces/garden/sources/${id}/tags`, s.agent, { add: ["potting"] });
    expect((await s.search(`q=${rare}&tag=potting`)).sources.map((x) => x.id)).toEqual([id]);

    const onDisk = () => readdirSync(s.dataDir).filter((file) => readFileSync(join(s.dataDir, file), "latin1").includes(rare));
    expect(onDisk().length).toBeGreaterThan(0);
    expect((await s.call("DELETE", `/v1/spaces/garden/sources/${id}`, s.ana)).body).toMatchObject({ ok: true, status: "withdrawn" });
    expect(await s.search(`q=${rare}`)).toEqual({ sources: [], entries: [], history: [] });
    expect((await s.call("GET", "/v1/spaces/garden/tags", s.ana)).body).toEqual({ tags: [] });
    expect(onDisk()).toEqual([]);
  });
});

describe("related sources", () => {
  it("are the ones closest to a new source's title, note and text, never itself", async () => {
    const s = await seeded();
    const trellis = (await s.add(s.ana, { url: "https://example.com/trellis", title: "Building a cucumber trellis", note: "cattle panel arch" })).source.id;
    await s.add(s.ana, { url: "https://example.com/roses", title: "Pruning climbing roses" });
    await s.add(s.ana, { url: "https://example.com/compost", title: "Hot compost in winter" });
    const first = await s.add(s.ben, { url: "https://example.com/vertical", title: "Vertical cucumbers", note: "an arch of cattle panel holds them", text: "Train cucumber vines up a trellis to save room." });
    expect(first.related.map((x) => x.id)[0]).toBe(trellis);
    expect(first.related[0]).toEqual({ id: trellis, url: "https://example.com/trellis", title: "Building a cucumber trellis", tags: [] });
    expect(first.related.map((x) => x.id)).not.toContain(first.source.id);
    expect(first.related.length).toBeLessThanOrEqual(3);
    expect((await s.add(s.ben, { url: "https://example.com/nothing-alike", title: "Zzyzx" })).related).toEqual([]);
  });
});
