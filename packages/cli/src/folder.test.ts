// The folder copy: its Markdown as pure functions, and `secondary sync` keeping it in step with the
// space through the change log, against the real server. Invented data only.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findBinding } from "./binding";
import { registerCommands } from "./commands";
import { GENERATED, renderEntry, renderSource, renderSpace } from "./folder";
import { createProgram } from "./index";
import { setProject, STATE_FILE, syncCopy } from "./folder-sync";
import { type SpaceTarget, spaceRequest } from "./space-client";
import { spaceConfigPath } from "./space-config";
import { type RealSpace, realSpace } from "./test-server";

const AT = "2026-12-25T10:00:00.000Z";
const ana = { kind: "person", id: "ana" } as const;

describe("rendering", () => {
  it("keeps independent saves and the original author in the same Markdown copy", () => {
    const md = renderSource({
      id: "s-000000000001", url: "https://example.com/soil", title: "Soil", addedBy: ana, at: AT, tags: [], notes: [],
      saves: [{ by: ana, via: "direct", at: AT }, { by: { kind: "person", id: "ben" }, via: "browser", at: AT }],
    }, []);
    expect(md).toContain('added_by: "ana"');
    expect(md).toContain('saved_by:\n  - "ana"\n  - "ben"');
    expect(md).toContain(`- Saved by ben · browser · ${AT}`);
    expect(md).not.toContain("Saved by ana");
  });

  it("writes a source with flat front matter, its notes, exchange and text, and says it's generated", () => {
    const md = renderSource(
      { id: "s-000000000001", url: "https://arxiv.org/abs/2601.00001", title: 'Soil "moisture"', addedBy: ana, at: AT, notes: [{ by: { kind: "agent", name: "claude-code", for: "ben" }, at: AT, text: "cites the rain data" }], tags: ["paper", "soil"], route: "r-000000000001", text: "Abstract.\nSecond line.", textBy: ana, textAt: AT },
      [{ id: "m-1", kind: "reply", author: { kind: "person", id: "ben" }, at: AT, text: "read section 2", replyTo: "m-0" }],
    );
    expect(md).toBe(
      [
        "---",
        'id: "s-000000000001"',
        'url: "https://arxiv.org/abs/2601.00001"',
        'title: "Soil \\"moisture\\""',
        "aliases:",
        '  - "Soil \\"moisture\\""',
        "tags:",
        '  - "paper"',
        '  - "soil"',
        'type: "paper"',
        'added_by: "ana"',
        `added_at: "${AT}"`,
        'route: "r-000000000001"',
        "---",
        `> ${GENERATED}`,
        "",
        '# Soil "moisture"',
        "",
        "<https://arxiv.org/abs/2601.00001>",
        "",
        "## Notes",
        "",
        `- **claude-code for ben**, ${AT}: cites the rain data`,
        "",
        "## Exchange",
        "",
        `- **ben**, ${AT}: read section 2 (reply to m-0)`,
        "",
        "## Text",
        "",
        `_From ana, ${AT}._`,
        "",
        "Abstract.\nSecond line.",
        "",
      ].join("\n"),
    );
  });

  it("writes an entry with its kind, state, version and citations as wikilinks", () => {
    const version = { version: 2, text: "Test the soil first", via: "correct", author: ana, adoptedBy: ana, at: AT, evidence: [{ saveId: "s-000000000001" }] };
    const md = renderEntry({ id: "k-000000000001", kind: "decision", state: "active", version: 2, current: version, history: [{ ...version, version: 1, via: "record", text: "Test the soil" }, version], pending: [] });
    expect(md).toContain('kind: "decision"\nstate: "active"\nversion: 2\nadded_by: "ana"');
    expect(md).toContain('cites:\n  - "[[sources/s-000000000001/source]]"');
    expect(md).toContain(`> ${GENERATED}\n\n# decision: active\n\nTest the soil first\n\n## History\n\n- v1 record by **ana**, ${AT}: Test the soil\n- v2 correct by **ana**, ${AT}: Test the soil first\n`);
  });

  it("indexes the space with links to every file", () => {
    const md = renderSpace({ space: "garden", server: "https://spaces.example.com", last: 4, sources: { "s-000000000002": { title: "Worms", url: "https://example.com/worms", tags: ["soil"] } }, entries: { "k-000000000001": { kind: "decision", state: "active", text: "Test the soil" } } });
    expect(md).toContain("- [[sources/s-000000000002/source|Worms]] #soil");
    expect(md).toContain("- [[entries/k-000000000001|decision: Test the soil]] (active)");
    expect(md).toContain('change: 4');
  });
});

describe("syncing a folder copy", () => {
  let project = "";
  let server: RealSpace;
  let target: SpaceTarget;
  const folder = () => join(project, "kb");
  const read = (path: string) => readFileSync(join(folder(), path), "utf8");
  const add = async (url: string, title: string, note?: string) => ((await spaceRequest(target, "POST", "v1/spaces/garden/sources", { url, title, ...(note ? { note } : {}) })) as { source: { id: string } }).source.id;
  const last = () => server.store.log("garden", 0, 1).last;

  beforeEach(async () => {
    project = realpathSync(mkdtempSync(join(tmpdir(), "copy-")));
    server = await realSpace({ spaces: ["garden"], people: ["ana"] });
    target = { url: new URL("http://127.0.0.1:1/"), token: server.tokens.ana ?? "" };
    vi.stubGlobal("fetch", server.fetch);
    writeFileSync(join(project, ".secondary.json"), JSON.stringify({ server: "http://127.0.0.1:1", space: "garden", folder: "kb" }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    server.close();
    rmSync(project, { recursive: true, force: true });
  });
  const binding = async () => {
    const found = await findBinding(project);
    if (!found) throw new Error("no binding");
    return found;
  };

  it("sets a destination, changes only the local copy and leaves old files behind on a space switch", async () => {
    const file = join(project, ".secondary.json");
    rmSync(file);
    await setProject(target, project, "garden");
    expect(await binding()).not.toHaveProperty("folder");
    await add("https://example.com/soil", "Soil guide");
    const chosen = await setProject(target, project, "garden", "local/notes");
    await syncCopy(target, chosen);
    const index = join(project, "local/notes/SPACE.md");
    expect(readFileSync(index, "utf8")).toContain("Soil guide");
    await setProject(target, project, "garden", null);
    expect(await binding()).not.toHaveProperty("folder");
    await setProject(target, project, "garden", "local/notes");
    await setProject(target, project, "orchard");
    expect(await binding()).not.toHaveProperty("folder");
    await expect(setProject(target, project, "orchard", "local/notes")).rejects.toThrow(/empty folder/);
    expect(readFileSync(index, "utf8")).toContain("Soil guide");
    expect(readFileSync(file, "utf8")).not.toContain(target.token);
  });

  it("protects unrelated folders, parent bindings and other project file keys", async () => {
    const file = join(project, ".secondary.json");
    const original = JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), extra: 17 });
    writeFileSync(file, original);
    mkdirSync(folder());
    writeFileSync(join(folder(), "notes.md"), "Ana");
    symlinkSync(folder(), join(project, "shortcut"));
    for (const name of [".", "../elsewhere", "kb", "shortcut/notes", "/tmp"]) {
      await expect(setProject(target, project, "garden", name)).rejects.toThrow();
    }
    await expect(setProject(target, folder(), "orchard")).rejects.toThrow(/Open Browse/);
    expect(readFileSync(file, "utf8")).toBe(original);
    await setProject(target, project, "garden", "copy");
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ extra: 17, folder: "copy" });
  });

  it("writes everything once, then only what changed, and deletes a withdrawn source's files", async () => {
    const soil = await add("https://example.com/soil", "Soil guide");
    const worms = await add("https://example.com/worms", "Worm bins");
    const decision = ((await spaceRequest(target, "POST", "v1/spaces/garden/writes", { type: "record", kind: "decision", text: "Test the soil first", cites: [{ source: soil }] })) as { entryId: string }).entryId;
    const made = last();

    const first = await syncCopy(target, await binding());
    expect(first).toMatchObject({ space: "garden", from: 0, to: made, written: 3, removed: 0 });
    expect(readdirSync(folder()).sort()).toEqual([STATE_FILE, "SPACE.md", "entries", "log.jsonl", "sources"]);
    expect(read(`sources/${soil}/source.md`)).toContain('title: "Soil guide"');
    expect(read(`entries/${decision}.md`)).toContain(`"[[sources/${soil}/source]]"`);
    expect(read("SPACE.md")).toContain(`[[sources/${worms}/source|Worm bins]]`);
    expect(statSync(join(folder(), "SPACE.md")).mode & 0o222).toBe(0);
    for (const file of ["SPACE.md", `sources/${soil}/source.md`, `entries/${decision}.md`, "log.jsonl"]) expect(read(file)).toContain(GENERATED);

    await add("https://example.com/worms", "Worm bins", "red wigglers eat the most");
    const asked = server.requests.length;
    const second = await syncCopy(target, await binding());
    expect(second).toMatchObject({ from: made, to: last(), written: 1, removed: 0 });
    expect(server.requests.slice(asked)).toEqual([`GET /v1/spaces/garden/log?since=${made}&limit=1000`, `GET /v1/spaces/garden/sources/${worms}?at=${last()}`]);
    expect(read(`sources/${worms}/source.md`)).toContain("red wigglers eat the most");

    /** A message about a source changes only the message's record; the server also logs the source, so its exchange is redrawn. */
    const sent = new Date().toISOString();
    const message = { id: "e-000000000000000000000001", route: "r-000000000001", kind: "link" as const, author: "ana", submittedBy: "ana", at: sent, receivedAt: sent, text: "the clay test worked", links: [], sources: [soil], revision: 0 };
    server.store.updateSpace("garden", (file) => ({ next: { ...file, occurrences: [message] }, result: null }), { actor: "person:ana", at: sent });
    const heard = await syncCopy(target, await binding());
    expect(heard).toMatchObject({ written: 1, removed: 0 });
    expect(read(`sources/${soil}/source.md`)).toContain(`## Exchange\n\n- **ana**, ${sent}: the clay test worked`);

    const before = last();
    await spaceRequest(target, "DELETE", `v1/spaces/garden/sources/${soil}`);
    const third = await syncCopy(target, await binding());
    expect(third).toMatchObject({ from: before, to: last(), removed: 1 });
    expect(existsSync(join(folder(), "sources", soil))).toBe(false);
    expect(read("SPACE.md")).not.toContain(soil);
    const log = read("log.jsonl").trim().split("\n");
    expect(log.slice(1).map((line) => (JSON.parse(line) as { seq: number }).seq)).toEqual(server.store.log("garden", 0, 1000).changes.map((change) => change.seq));
    expect(log.join("\n")).toContain(`"op":"remove","kind":"source","id":"${soil}"`);
    expect(log.join("\n")).not.toMatch(/clay|wigglers|Soil guide/);

    expect(await syncCopy(target, await binding())).toMatchObject({ from: last(), to: last(), written: 0, removed: 0 });
  });

  it("refuses a folder outside the project, and a binding for another server", async () => {
    writeFileSync(join(project, ".secondary.json"), JSON.stringify({ server: "http://127.0.0.1:1", space: "garden", folder: "../elsewhere" }));
    await expect(syncCopy(target, await binding())).rejects.toMatchObject({ code: "bad_binding" });
    writeFileSync(join(project, ".secondary.json"), JSON.stringify({ server: "https://other.example.com", space: "garden", folder: "kb" }));
    await expect(syncCopy(target, await binding())).rejects.toMatchObject({ code: "other_server" });
    expect(server.requests).toEqual([]);
  });

  it("refuses a state file whose ids climb out of the copy, and deletes nothing", async () => {
    mkdirSync(join(project, "victim"));
    writeFileSync(join(project, "victim", "keep.txt"), "mine");
    writeFileSync(join(project, "victim.md"), "mine");
    mkdirSync(folder());
    const item = { title: "x", url: "https://example.com/x", tags: [] };
    writeFileSync(join(folder(), STATE_FILE), JSON.stringify({ server: "https://other.example.com", space: "garden", last: 0, sources: { "../../victim": item }, entries: { "../../victim": { kind: "decision", state: "active", text: "x" } } }));
    await expect(syncCopy(target, await binding())).rejects.toMatchObject({ code: "bad_copy_state" });
    expect(readFileSync(join(project, "victim", "keep.txt"), "utf8")).toBe("mine");
    expect(readFileSync(join(project, "victim.md"), "utf8")).toBe("mine");
  });

  it("runs from `secondary sync`, which remembers the binding and keeps its copy from any folder", async () => {
    const soil = await add("https://example.com/soil", "Soil guide");
    const config = join(project, "config");
    mkdirSync(config);
    vi.stubEnv("SECONDARY_CONFIG", join(config, "cli.json"));
    vi.stubEnv("SECONDARY_SPACE_URL", undefined);
    vi.stubEnv("SECONDARY_SPACE_TOKEN", undefined);
    vi.stubEnv("SECONDARY_BASE_URL", "http://127.0.0.1:1/api/v2");
    vi.stubEnv("SECONDARY_TOKEN", undefined);
    writeFileSync(spaceConfigPath(), JSON.stringify({ url: "http://127.0.0.1:1/", token: server.tokens.ana, spaces: ["garden"] }));
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const sync = async (cwd: string) => {
      vi.spyOn(process, "cwd").mockReturnValue(cwd);
      const program = new Command();
      registerCommands(program, "0.0.0");
      await program.parseAsync(["node", "secondary", "sync"]);
    };
    await sync(project);
    expect(read(`sources/${soil}/source.md`)).toContain("Soil guide");
    expect(JSON.parse(readFileSync(spaceConfigPath(), "utf8")).copies).toEqual([join(project, ".secondary.json")]);

    const worms = await add("https://example.com/worms", "Worm bins");
    await sync(tmpdir());
    expect(read(`sources/${worms}/source.md`)).toContain("Worm bins");
  });

  it("ignores legacy app credentials and never contacts the desktop API during `secondary sync`", async () => {
    const soil = await add("https://example.com/soil", "Soil guide");
    const config = join(project, "config");
    mkdirSync(config);
    vi.stubEnv("SECONDARY_CONFIG", join(config, "cli.json"));
    vi.stubEnv("SECONDARY_SPACE_URL", undefined);
    vi.stubEnv("SECONDARY_SPACE_TOKEN", undefined);
    vi.stubEnv("SECONDARY_BASE_URL", "http://127.0.0.1:2/api/v2");
    vi.stubEnv("SECONDARY_TOKEN", undefined);
    writeFileSync(join(config, "cli.json"), JSON.stringify({ token: "invented-local" }));
    writeFileSync(spaceConfigPath(), JSON.stringify({ url: "http://127.0.0.1:1/", token: server.tokens.ana, spaces: ["garden"] }));
    const app: string[] = [];
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
      const { port, pathname } = new URL(url instanceof Request ? url.url : url);
      if (port !== "2") return server.fetch(url, init);
      app.push(pathname);
      return pathname.endsWith("/app/info") ? Response.json({}) : new Response("busy", { status: 503 });
    });
    let out = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { out += String(chunk); return true; });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(process, "cwd").mockReturnValue(project);
    await createProgram().parseAsync(["node", "secondary", "--json", "sync"]);
    expect(app).toEqual([]);
    expect(read(`sources/${soil}/source.md`)).toContain("Soil guide");
    const report = JSON.parse(out).data;
    expect(report).not.toHaveProperty("library");
    expect(report.copies).toMatchObject([{ space: "garden", written: 1 }]);
  });
});

describe("syncing a folder copy, with tags", () => {
  let project = "";
  let server: RealSpace;
  let target: SpaceTarget;
  beforeEach(async () => {
    project = realpathSync(mkdtempSync(join(tmpdir(), "copy-")));
    server = await realSpace({ spaces: ["garden"], people: ["ana"] });
    target = { url: new URL("http://127.0.0.1:1/"), token: server.tokens.ana ?? "" };
    vi.stubGlobal("fetch", server.fetch);
    writeFileSync(join(project, ".secondary.json"), JSON.stringify({ server: "http://127.0.0.1:1", space: "garden", folder: "kb" }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    server.close();
    rmSync(project, { recursive: true, force: true });
  });

  it("redraws a source when it's tagged", async () => {
    const worms = ((await spaceRequest(target, "POST", "v1/spaces/garden/sources", { url: "https://example.com/worms", title: "Worm bins" })) as { source: { id: string } }).source.id;
    const found = await findBinding(project);
    if (!found) throw new Error("no binding");
    const first = server.store.log("garden", 0, 1000).last;
    expect(await syncCopy(target, found)).toMatchObject({ from: 0, to: first, written: 1 });
    await spaceRequest(target, "POST", `v1/spaces/garden/sources/${worms}/tags`, { add: ["compost"] });
    const tagged = server.store.log("garden", 0, 1000).last;
    expect(tagged).toBeGreaterThan(first);
    const asked = server.requests.length;
    expect(await syncCopy(target, found)).toMatchObject({ from: first, to: tagged, written: 1, removed: 0 });
    expect(server.requests.slice(asked)).toEqual([`GET /v1/spaces/garden/log?since=${first}&limit=1000`, `GET /v1/spaces/garden/sources/${worms}?at=${tagged}`]);
    expect(readFileSync(join(project, "kb", "sources", worms, "source.md"), "utf8")).toContain('tags:\n  - "compost"');
  });
});
