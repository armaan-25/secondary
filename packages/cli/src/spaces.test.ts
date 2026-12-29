import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerCommands } from "./commands";

const terminal = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  if (terminal) Object.defineProperty(process.stdout, "isTTY", terminal);
  else Reflect.deleteProperty(process.stdout, "isTTY");
});

/** Runs `secondary …` as a person at a terminal would see it, against one canned answer. */
async function shown(answer: unknown, ...args: string[]): Promise<string> {
  vi.stubEnv("SECONDARY_SPACE_URL", "http://127.0.0.1:1");
  vi.stubEnv("SECONDARY_SPACE_TOKEN", "invented-token");
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify(answer)));
  Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
  let out = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    out += String(chunk);
    return true;
  });
  const program = new Command();
  registerCommands(program, "0.0.0");
  await program.parseAsync(["node", "secondary", ...args]);
  return out;
}

const ESCAPE = "\u001b]0;owned\u0007\u001b[2J";

describe("withdrawing on a host that keeps its own history", () => {
  it("says what the host keeps instead of claiming the text is erased", async () => {
    const answer = { ok: true, status: "withdrawn", id: "s-000000000001", citedBy: [], messages: 0, retained: "host history, up to 30 days" };
    const out = await shown(answer, "space", "withdraw", "garden", "s-000000000001");
    expect(out).toContain("withdrawn s-000000000001");
    expect(out).toContain("host history, up to 30 days");
  });

  it("says it for a withdrawn route and an unsent message too", async () => {
    const retained = "host history, up to 30 days";
    expect(await shown({ ok: true, status: "withdrawn", messages: ["e-1"], sources: ["s-000000000001"], retained }, "space", "route", "withdraw", "garden", "r-000000000001")).toContain(retained);
    expect(await shown({ ok: true, status: "withdrawn", messages: ["e-1"], sources: [], retained }, "space", "route", "unsend", "garden", "e-1")).toContain(retained);
  });
});

describe("what another person or an agent wrote", () => {
  it("reaches the terminal without its escape codes", async () => {
    const source = { id: "s-000000000001", url: "https://example.com/soil", title: `Soil${ESCAPE}`, notes: [{ by: { kind: "person", id: "ben" }, text: `look${ESCAPE}here` }] };
    const sources = await shown({ sources: [source] }, "space", "sources", "garden");
    const context = await shown({ status: "ok", included: [{ text: `source s-1: Soil\n  note by ben: ${ESCAPE}` }], omitted: [], omittedCount: { over_budget: 0, no_match: 0 }, usedTokens: 1, budget: 100 }, "context", "soil", "--space", "garden");
    expect(sources).toContain("Soil");
    expect(context).toContain("note by ben");
    for (const text of [sources, context]) expect(text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
  });
});

describe("which space a verb uses", () => {
  let project = "";
  let sent: string[] = [];
  beforeEach(() => {
    project = realpathSync(mkdtempSync(join(tmpdir(), "binding-")));
  });
  afterEach(() => rmSync(project, { recursive: true, force: true }));

  /** Runs `secondary …` from `cwd` and returns the paths it asked the server for. */
  async function asked(cwd: string, env: Record<string, string | undefined>, ...args: string[]): Promise<string[]> {
    for (const [key, value] of Object.entries({ SECONDARY_CONFIG: join(project, "config", "cli.json"), ...env })) vi.stubEnv(key, value);
    vi.spyOn(process, "cwd").mockReturnValue(cwd);
    const paths: string[] = [];
    sent = paths;
    vi.stubGlobal("fetch", async (url: URL) => {
      paths.push(`${url.pathname}${url.search}`);
      return new Response(JSON.stringify({ sources: [], entries: [], history: [] }));
    });
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const program = new Command();
    registerCommands(program, "0.0.0");
    await program.parseAsync(["node", "secondary", ...args]);
    return paths;
  }
  const person = { SECONDARY_SPACE_URL: "http://127.0.0.1:1", SECONDARY_SPACE_TOKEN: "invented-token" };
  const bind = (binding: object) => writeFileSync(join(project, ".secondary.json"), JSON.stringify(binding));

  it("finds the project's .secondary.json from a folder inside it", async () => {
    bind({ server: "http://127.0.0.1:1/", space: "garden" });
    const deep = join(project, "notes", "2026");
    mkdirSync(deep, { recursive: true });
    expect(await asked(deep, person, "search", "soil")).toEqual(["/v1/spaces/garden/search?q=soil"]);
  });

  it("lets --space win over the binding", async () => {
    bind({ server: "http://127.0.0.1:1", space: "garden" });
    expect(await asked(project, person, "search", "soil", "--space", "orchard")).toEqual(["/v1/spaces/orchard/search?q=soil"]);
  });

  it("never sends the token to a server the binding names but the token isn't for", async () => {
    bind({ server: "https://elsewhere.example.com", space: "garden" });
    await expect(asked(project, person, "search", "soil")).rejects.toMatchObject({ code: "other_server" });
    expect(sent).toEqual([]);
  });

  it("falls back to the only space saved with the person's token, and asks when there are more", async () => {
    mkdirSync(join(project, "config"));
    const saved = (spaces: string[]) => writeFileSync(join(project, "config", "space.json"), JSON.stringify({ url: "http://127.0.0.1:1/", token: "invented-token", spaces }));
    const own = { SECONDARY_SPACE_URL: undefined, SECONDARY_SPACE_TOKEN: undefined };
    saved(["garden"]);
    expect(await asked(project, own, "search", "soil")).toEqual(["/v1/spaces/garden/search?q=soil"]);
    saved(["garden", "orchard"]);
    await expect(asked(project, own, "search", "soil")).rejects.toThrow(/--space.*garden, orchard/);
  });
});
