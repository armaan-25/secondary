// `secondary browse` as a collaborator without the app runs it: the real CLI in a real
// pseudo-terminal (through `script`, as the launch smoke does), against the real space server on
// loopback. No app answers, so the viewer shows only the shared spaces and never tries to start one.
// A stand-in `open` on PATH records any attempt to open anything. Two invented people, Ana and Ben,
// Ben's agent, and invented links only. Every write Ana makes is checked on the server afterwards.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));

const SERVER = join(here, "main.ts");
const CLI = join(here, "..", "..", "..", "packages", "cli", "dist", "index.js");
const ADMIN = "terminal-admin-token-0123456789abcdef";

const sandbox = mkdtempSync(join(tmpdir(), "space-terminal-"));
let server: ChildProcess | undefined;
const terminals: ChildProcess[] = [];
let url = "";

afterAll(() => {
  server?.kill("SIGKILL");
  /** The whole group: sh, cat and script. The CLI under script's terminal gets a hangup when script goes. */
  for (const terminal of terminals) if (terminal.pid && terminal.exitCode === null) process.kill(-terminal.pid, "SIGKILL");
  rmSync(sandbox, { recursive: true, force: true });
});

async function startServer(): Promise<void> {
  const child = spawn(process.execPath, ["--import", "tsx", SERVER], { cwd: join(here, ".."), env: { ...process.env, HOME: sandbox, SECONDARY_SERVER_DATA: join(sandbox, "data"), SECONDARY_ADMIN_TOKEN: ADMIN, PORT: "0" }, stdio: ["ignore", "pipe", "inherit"] });
  server = child;
  for await (const line of createInterface({ input: child.stdout ?? process.stdin })) {
    const match = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(line);
    if (match?.[1]) {
      url = match[1];
      return;
    }
  }
  throw new Error("The server exited before listening.");
}

async function call(token: string, method: "GET" | "POST", path: string, body?: object): Promise<Record<string, unknown>> {
  const response = await fetch(`${url}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const parsed = (await response.json()) as Record<string, unknown>;
  if (!response.ok) throw new Error(`${method} ${path}: ${JSON.stringify(parsed)}`);
  return parsed;
}

type Version = { version: number; text: string; author: unknown; adoptedBy: unknown; evidence: { saveId: string }[] };
type Entry = { id: string; kind: string; state: string; version: number; current: Version | null; history: Version[]; ended: { reason: string; note?: string } | null };
const entry = async (token: string, id: string) => (await call(token, "GET", `/v1/spaces/garden/entries/${id}`)).entry as Entry;

/** A loopback port nothing listens on, so the CLI finds no app there. */
async function closedPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  if (!address || typeof address === "string") throw new Error("no port");
  return address.port;
}

/** The CLI's environment: a sandboxed home and config, a stand-in `open` first on PATH, and no owner token. */
function cliEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const { NO_COLOR: _color, SECONDARY_TOKEN: _owner, SECONDARY_SPACE_URL: _url, SECONDARY_SPACE_TOKEN: _token, ...env } = process.env;
  return { ...env, PATH: `${join(sandbox, "bin")}:${env.PATH ?? ""}`, HOME: sandbox, SECONDARY_CONFIG: join(sandbox, "cli.json"), SECONDARY_IMAGES: "off", SECONDARY_MOTION: "off", ...extra };
}

/**
 * Built CLI in a 170 by 45 pseudo-terminal. Each key is typed once the screen shows what
 * the step before it should have drawn, so the run doesn't depend on how fast the machine is.
 */
function terminal(env: Record<string, string>, ...args: string[]) {
  const inPty = 'stty cols 170 rows 45 2>/dev/null; exec "$@"';
  /** `script` needs a real pipe on its input, and Node gives a child a socket, so `cat` stands between. */
  const child = spawn("sh", ["-c", 'cat | script -q /dev/null sh -c "$0" sh "$@"', inPty, process.execPath, CLI, ...args], { env: cliEnv(env), stdio: ["pipe", "pipe", "inherit"], detached: true });
  terminals.push(child);
  let screen = "";
  let seen = 0;
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
    screen += chunk;
  });
  const exited = new Promise<void>((resolve) => child.on("close", () => resolve()));
  return {
    screen: () => plain(screen),
    /** Waits until text matching `pattern` appears after everything matched so far. */
    async until(pattern: RegExp): Promise<void> {
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        const found = pattern.exec(plain(screen).slice(seen));
        if (found) {
          seen += found.index + found[0].length;
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(`The screen never showed ${pattern}.\n--- what the terminal showed ---\n${plain(screen).slice(-6000)}`);
    },
    type: (keys: string) => child.stdin?.write(keys),
    /** Ends the input, so `cat` and `script` exit once the CLI has. */
    async closed(): Promise<void> {
      child.stdin?.end();
      await exited;
    },
    async quit(): Promise<void> {
      child.stdin?.end("q");
      await exited;
    },
  };
}

const plain = (screen: string) => screen.replaceAll("\x1b[?1049l", "<leave fullscreen>").replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, "").replaceAll("\r", "");

describe("secondary browse with only shared spaces", { timeout: 120_000 }, () => {
  it("makes every kind of write a person makes, in a real terminal, and the server records each", async () => {
    await startServer();
    mkdirSync(join(sandbox, "bin"));
    for (const name of ["open", "xdg-open"]) {
      writeFileSync(join(sandbox, "bin", name), `#!/bin/sh\necho "$@" >> "${join(sandbox, "opened")}"\n`);
      chmodSync(join(sandbox, "bin", name), 0o755);
    }
    await call(ADMIN, "POST", "/admin/spaces", { name: "garden" });
    await call(ADMIN, "POST", "/admin/people", { id: "ana", name: "Ana" });
    await call(ADMIN, "POST", "/admin/people", { id: "ben", name: "Ben" });
    const ana = String((await call(ADMIN, "POST", "/admin/tokens", { person: "ana", spaces: ["garden"], owner: true })).token);
    const ben = String((await call(ADMIN, "POST", "/admin/tokens", { person: "ben", spaces: ["garden"] })).token);
    const agent = String((await call(ADMIN, "POST", "/admin/tokens", { person: "ben", spaces: ["garden"], agent: "bens-agent" })).token);
    const proposed = await call(agent, "POST", "/v1/spaces/garden/writes", { type: "propose", kind: "lesson", text: "Turn the compost every week", cites: [] });

    const ui = terminal({ SECONDARY_BASE_URL: `http://127.0.0.1:${await closedPort()}/api/v2`, SECONDARY_SPACE_URL: url, SECONDARY_SPACE_TOKEN: ana }, "browse");
    await ui.until(/› garden +1 waiting +0/);
    await ui.until(/Settings/);
    expect(ui.screen()).not.toMatch(/your library|Shared spaces|Capture routes|Your tokens|•/);

    // 1. a adds a source: its link, a title, a note and tags, typed in any form the server normalizes.
    ui.type("a");
    await ui.until(/garden · 2 people · Link  █/);
    ui.type("https://example.com/soil-guide\r");
    await ui.until(/garden · 2 people · Title  █/);
    ui.type("Soil guide\r");
    await ui.until(/garden · 2 people · Note  █/);
    ui.type("the clearest soil testing guide\r");
    await ui.until(/garden · 2 people · Tags \(space separated\)  █/);
    ui.type("#Soil, field_notes\r");
    await ui.until(/Added Soil guide in garden\./);
    const sources = (await call(ana, "GET", "/v1/spaces/garden/sources")).sources as { id: string; title: string; addedBy: unknown; notes: { text: string }[]; tags: string[] }[];
    expect(sources).toMatchObject([{ title: "Soil guide", addedBy: { kind: "person", id: "ana" }, notes: [{ text: "the clearest soil testing guide" }] }]);
    expect(sources[0]?.tags).toEqual(expect.arrayContaining(["soil", "field-notes"]));
    const soil = sources[0]?.id ?? "";

    ui.type(",t");
    await ui.until(/ben +editor/);
    ui.type("e");
    await ui.until(/set ben to viewer\? Type yes/);
    ui.type("yes\r");
    await ui.until(/ben · viewer in garden/);
    const team = async () => (await call(ben, "GET", "/v1/spaces/garden/all?browse=1")).browse;
    expect(await team()).toMatchObject({ viewers: ["ben"] });
    ui.type("eyes\r");
    await ui.until(/ben · editor in garden/);
    expect(await team()).toMatchObject({ viewers: [] });

    ui.type("hjl");
    await ui.until(/b block  x trash/);
    ui.type("b");
    await ui.until(/Blocked in Browse on this device/);
    ui.type("b");
    await ui.until(/Restored in Browse/);
    ui.type("x");
    await ui.until(/In local Trash for 30 days/);
    expect((await call(ben, "GET", "/v1/spaces/garden/sources")).sources).toMatchObject([{ id: soil }]);
    ui.type("hjjl");
    await ui.until(/u restore/);
    ui.type("u");
    await ui.until(/Restored in Browse/);
    ui.type("hhh");
    await ui.until(/› garden +\+1 +1 waiting +1/);

    ui.type("lp");
    await ui.until(/On this device only · garden/);
    ui.type("Check drainage privately\r");
    await ui.until(/Private note saved on this device/);
    expect(JSON.stringify(await call(ben, "GET", "/v1/spaces/garden/all"))).not.toContain("Check drainage privately");
    ui.type("P");
    await ui.until(/Private notes · only on this device/);
    await ui.until(/Check drainage privately/);
    ui.type("s");
    await ui.until(/Share this note with everyone · garden\? type yes/);
    ui.type("yes\r");
    await ui.until(/shared · n-[0-9a-f]{16} · garden/);
    expect(JSON.stringify(await call(ben, "GET", "/v1/spaces/garden/all"))).toContain("Check drainage privately");
    ui.type("u");
    await ui.until(/garden  \/  Catch up/);
    await ui.until(/annotated/);
    ui.type("hh");
    await ui.until(/› garden +1 waiting +1/);

    ui.type("e");
    await ui.until(/New Markdown file for garden/);
    const path = join(sandbox, "garden.md");
    ui.type(path + "\r");
    await ui.until(/Wrote .*garden.md/);
    expect(readFileSync(path, "utf8")).toContain("Check drainage privately");

    // 2. d records a constraint, picked from the kinds, citing that source from the checklist.
    ui.type("d");
    await ui.until(/record in garden: pick a kind/);
    ui.type("j\r");
    await ui.until(/constraint: █/);
    ui.type("Keep the paths clear of compost\r");
    await ui.until(/cite sources for “Keep the paths clear of compost”: 0 chosen/);
    ui.type(" ");
    await ui.until(/\[x\] Soil guide/);
    ui.type("\r");
    await ui.until(/Recorded k-[0-9a-f]{12} v1\./);
    const entries = (await call(ana, "GET", "/v1/spaces/garden/entries")).entries as { id: string; kind: string }[];
    const constraintId = entries.find((e) => e.kind === "constraint")?.id ?? "";
    expect(await entry(ana, constraintId)).toMatchObject({ kind: "constraint", version: 1, current: { text: "Keep the paths clear of compost", author: { kind: "person", id: "ana" }, evidence: [{ saveId: soil }] } });

    // 3. Ben corrects it. After r, Ana sees both of them in its history, newest first, with its citation.
    await call(ben, "POST", "/v1/spaces/garden/writes", { type: "correct", entryId: constraintId, base: 1, text: "Keep the paths clear of compost and tools", cites: [{ source: soil }] });
    ui.type("r");
    await ui.until(/Reloaded\./);
    ui.type("\r");
    await ui.until(/secondary \/ garden +shared/);
    // The two columns center independently. Check both within the same completed frame.
    await ui.until(/space preview/);
    const sourceFrame = ui.screen().split("secondary / garden").at(-1)!;
    expect(sourceFrame).toMatch(/↗ +› Soil guide +│/);
    expect(sourceFrame).toMatch(/│ +Soil guide/);
    expect(sourceFrame).toContain("the clearest soil testing guide");
    ui.type("\x1b[<65;5;4M");
    await ui.until(/› constraint +Keep the paths clear/);
    await ui.until(/space preview/);
    const history = ui.screen().split("secondary / garden").at(-1)!;
    expect(history).toMatch(/v2\s+ben\s+\w+ \d+\s+correct[\s\S]*v1\s+ana\s+\w+ \d+\s+record/);
    expect(history).toContain("cites: Soil guide");

    // 4. Ben corrects again while Ana still sees v2, so her correction from v2 is refused with stale_base and nothing changes.
    await call(ben, "POST", "/v1/spaces/garden/writes", { type: "correct", entryId: constraintId, base: 2, text: "Keep every path clear", cites: [{ source: soil }] });
    ui.type("c");
    await ui.until(/correct v2: Keep the paths clear of compost and tools█/);
    ui.type(" today\r");
    await ui.until(/stale_base: Entry k-[0-9a-f]{12} is at version 3 now, not 2/);
    expect(await entry(ana, constraintId)).toMatchObject({ version: 3, current: { text: "Keep every path clear", author: { kind: "person", id: "ben" } } });

    // 5. After a reload, x retires it from the version now shown, with a reason.
    ui.type("r");
    await ui.until(/Reloaded\./);
    ui.type("x");
    await ui.until(/retire v3, why \(optional\): █/);
    ui.type("the path plan covers it\r");
    await ui.until(/Retired k-[0-9a-f]{12} v3\./);
    expect(await entry(ana, constraintId)).toMatchObject({ state: "retired", version: 3, ended: { reason: "retired", note: "the path plan covers it" } });

    // 6. Review from the directory, then accept the agent's proposal.
    ui.type("w");
    await ui.until(/proposal {2}Turn the compost every week/);
    await ui.until(/y\/n review/);
    ui.type("y");
    await ui.until(/Accepted k-[0-9a-f]{12} v1\./);

    // 7. Return to the directory, select the source, check contextual keys and withdraw.
    ui.type("hk?");
    await ui.until(/x withdraw/);
    ui.type("x");
    await ui.until(/erase “Soil guide” for everyone, for good\? type yes: █/);
    ui.type("yes\r");
    await ui.until(/Withdrawn and erased\./);
    expect((await call(ben, "GET", "/v1/spaces/garden/sources")).sources).toEqual([]);
    await ui.quit();

    const revisit = () => terminal({ SECONDARY_SPACE_URL: url, SECONDARY_SPACE_TOKEN: ana }, "browse");
    const next = revisit();
    await next.until(/› garden +\+[1-9]/);
    await next.quit();
    const again = revisit();
    await again.until(/› garden +[0-9]+/);
    again.type("u");
    await again.until(/Turn the compost every week/);
    await again.quit();

    const accepted = await entry(ana, String(proposed.entryId));
    expect(accepted.state).toBe("active");
    expect(accepted.history.map((v) => v.adoptedBy)).toEqual([{ kind: "person", id: "ana" }]);
    expect((await call(ana, "GET", "/v1/spaces/garden/review")).items).toEqual([]);
    expect(existsSync(join(sandbox, "opened")), "browse never opened anything, and never tried to start the app").toBe(false);

    // No keypress between the initial listing and Ben's save arriving.
    const watching = revisit();
    await watching.until(/› garden/);
    await call(ben, "POST", "/v1/spaces/garden/sources", { url: "https://example.org/mint", title: "Mint guide", note: "Use a separate pot" });
    await watching.until(/Saved .*ben/);
    await watching.until(/Mint guide/);
    await watching.until(/Use a separate pot/);
    await watching.quit();
  });

  it("offers hosting on a bare launch when the saved server is offline", async () => {
    const ui = terminal({ SECONDARY_SPACE_URL: `http://127.0.0.1:${await closedPort()}`, SECONDARY_SPACE_TOKEN: "invented-token" });
    await ui.until(/Start local server/);
    await ui.until(/Cannot reach http:\/\/127\.0\.0\.1:\d+/);
    await ui.quit();
  });

  it("says so and exits when the space server can't be reached", async () => {
    const ui = terminal({ SECONDARY_BASE_URL: `http://127.0.0.1:${await closedPort()}/api/v2`, SECONDARY_SPACE_URL: `http://127.0.0.1:${await closedPort()}`, SECONDARY_SPACE_TOKEN: "invented-token" }, "browse");
    await ui.until(/Couldn't reach the space server at http:\/\/127\.0\.0\.1:\d+/);
    await ui.closed();
    expect(existsSync(join(sandbox, "opened"))).toBe(false);
  });

  it("says which variables to set when no space server is configured", () => {
    const run = spawnSync(process.execPath, [CLI, "browse"], { env: cliEnv({}), encoding: "utf8" });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/Set SECONDARY_SPACE_URL to your space server and SECONDARY_SPACE_TOKEN to your token/);
  });

  it("opens Browse on startup and keeps the local server alive after q", async () => {
    const ui = terminal({
      SECONDARY_CONFIG: join(sandbox, "ana", "cli.json"),
      SECONDARY_SPACE_SEMANTIC: "off",
      SECONDARY_SPACE_URL: "http://127.0.0.1:1",
      SECONDARY_SPACE_TOKEN: "invented-unrelated-token",
    }, "serve", "--port", "0", "--name", "Ana", "--space", "garden", "--data", join(sandbox, "local"));
    await ui.until(/secondary +● local +http:\/\/127\.0\.0\.1:\d+/);
    await ui.until(/◆ garden +ana/);
    await ui.until(/⏎ browse +\? setup +ctrl-c stop/);
    expect(ui.screen()).not.toMatch(/listening on|mcp add|admin secret|inv_/);
    const address = /http:\/\/127\.0\.0\.1:\d+/.exec(ui.screen())![0];
    await ui.until(/› garden +0/);
    await ui.until(/Settings/);
    ui.type("\r");
    await ui.until(/secondary \/ garden +private/);
    await ui.until(/No items yet/);
    ui.type("hj\r");
    await ui.until(/secondary \/ Settings/);
    await ui.until(/Sources[\s\S]*Tags[\s\S]*Trash[\s\S]*Log[\s\S]*Team members[\s\S]*Connect an agent[\s\S]*Server settings/);
    expect(ui.screen()).not.toMatch(/Capture routes|Agent access & tokens/);
    ui.type("m");
    await ui.until(/Capture routes/);
    await ui.until(/Agent access & tokens/);
    ui.type("t");
    await ui.until(/ana +you · owner/);
    const copied = join(sandbox, "clipboard");
    for (const tool of ["pbcopy", "wl-copy"]) {
      writeFileSync(join(sandbox, "bin", tool), `#!/bin/sh\ncat > "${copied}"\n`, { mode: 0o755 });
    }
    ui.type("iBen\r");
    await ui.until(/Invite Ben/);
    await ui.until(/This computer only/);
    ui.type("c");
    await ui.until(/Copied install and join command/);
    const install = readFileSync(copied, "utf8");
    expect(install).toContain("git clone --depth 1");
    ui.type("j");
    await ui.until(/Copied join command/);
    const short = readFileSync(copied, "utf8");
    expect(short.startsWith("secondary join " + address + "#inv_")).toBe(true);
    expect(install.endsWith("--join " + short.slice("secondary join ".length))).toBe(true);
    expect(ui.screen()).not.toContain("#inv_");
    ui.type("\x1b");
    await ui.until(/ana +you · owner/);
    ui.type("c");
    await ui.until(/secondary connect codex --apply/);
    ui.type("\t");
    await ui.until(/secondary connect claude-code --apply/);
    ui.type("s");
    await ui.until(/Server settings/);
    await ui.until(/Server controls/);
    ui.type("q");
    await ui.until(/<leave fullscreen>/);
    expect((await fetch(address + "/health")).ok).toBe(true);
    ui.type("?");
    await ui.until(/claude mcp add secondary/);
    ui.type("\r");
    await ui.until(/› garden +0/);
    ui.type("q");
    await ui.until(/<leave fullscreen>/);
    ui.type("\x03");
    await ui.until(/space server stopped/);
    await ui.closed();
    await expect(fetch(address + "/health")).rejects.toThrow();
  });
});
