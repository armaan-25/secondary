// `secondary serve` for real: the CLI starts this checkout's space server as a child process, sets up
// the owner on the first run through the admin routes, and saves the owner's tokens. A second run
// on the same folder sets up nothing. Temp folders and invented names only.
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { personId, serverDataDir, serverEntry, startServer } from "./serve";

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, "..", "dist", "index.js");
const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "serve-")));
/** HOST is set to a name other machines reach, as some shells export it: serve must still listen on loopback only. */
const { SECONDARY_SPACE_URL: _url, SECONDARY_SPACE_TOKEN: _token, SECONDARY_SERVER_DATA: _data, ...inherited } = process.env;
const env = { ...inherited, HOME: sandbox, SECONDARY_CONFIG: join(sandbox, "config", "cli.json"), HOST: "example.com" };
const data = join(sandbox, "server");
const running: ChildProcess[] = [];

/** SIGTERM, so serve stops the server it started and waits for it. */
afterAll(async () => {
  await Promise.all(running.filter((child) => child.exitCode === null && child.signalCode === null).map((child) => new Promise((done) => child.once("exit", done).kill("SIGTERM"))));
  rmSync(sandbox, { recursive: true, force: true });
});

/** Starts `secondary serve` and resolves with what it printed once it's ready. */
async function serve(...args: string[]): Promise<{ child: ChildProcess; out: string; exited: Promise<number | null> }> {
  const child = spawn(process.execPath, [CLI, "serve", "--data", data, "--port", "0", ...args], { cwd: join(here, ".."), env, stdio: ["ignore", "pipe", "inherit"] });
  running.push(child);
  const exited = new Promise<number | null>((done) => child.once("exit", done));
  let out = "";
  for await (const line of createInterface({ input: child.stdout ?? process.stdin })) {
    out += `${line}\n`;
    if (line.startsWith("It listens on this machine only")) return { child, out, exited };
  }
  throw new Error(`serve stopped early:\n${out}`);
}

function secondary(...args: string[]): Promise<{ code: number; stdout: string }> {
  return new Promise((done) => {
    execFile(process.execPath, [CLI, ...args], { cwd: join(here, ".."), env }, (error, stdout) => done({ code: error ? Number(error.code ?? 1) : 0, stdout }));
  });
}

const saved = () => JSON.parse(readFileSync(join(sandbox, "config", "space.json"), "utf8")) as { url: string; token: string; spaces: string[]; agents: Record<string, string> };

describe("secondary serve", () => {
  it("sets up the owner once, saves their tokens, and serves the CLI", async () => {
    const first = await serve("--name", "Ana Lima", "--space", "garden");
    expect(first.out).toMatch(/space server listening on http:\/\/127\.0\.0\.1:\d+/);
    expect(first.out).toContain("Set up Ana Lima as the owner.");
    expect(first.out).toContain("Its owner is Ana Lima (ana-lima), with the space \"garden\".");
    expect(first.out).toContain("secondary invite <name>");
    expect(first.out).toContain("claude mcp add secondary -- secondary mcp --remote --agent claude-code");
    expect(statSync(join(data, "admin-token")).mode & 0o777).toBe(0o600);
    expect(statSync(join(data, "owner.json")).mode & 0o777).toBe(0o600);
    const owner = saved();
    expect(owner).toMatchObject({ url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/$/), spaces: ["garden"] });
    expect(owner.token).toMatch(/\S{20,}/);
    expect(owner.agents["claude-code"]).toMatch(/\S{20,}/);
    expect(first.out).not.toContain(owner.token);
    expect(first.out).not.toContain(readFileSync(join(data, "admin-token"), "utf8").trim());

    const added = await secondary("--json", "add", "https://example.com/soil", "the clearest guide");
    expect(added.code).toBe(0);
    expect(JSON.parse(added.stdout)).toMatchObject({ data: { status: "added", source: { url: "https://example.com/soil" } } });

    first.child.kill("SIGTERM");
    expect(await first.exited).toBe(0);

    const second = await serve("--name", "Someone Else");
    expect(second.out).not.toContain("Set up");
    expect(second.out).toContain("Its owner is Ana Lima (ana-lima)");
    expect(saved().token).toBe(owner.token);
    second.child.kill("SIGTERM");
    expect(await second.exited).toBe(0);
  }, 60_000);

  it("takes the server down with it when it is killed", async () => {
    const started = await serve();
    const url = /listening on (http:\/\/\S+)/.exec(started.out)?.[1];
    if (!url) throw new Error(`no URL in:\n${started.out}`);
    expect((await fetch(new URL("health", url))).ok).toBe(true);
    started.child.kill("SIGKILL");
    await started.exited;
    const deadline = Date.now() + 15_000;
    let up = true;
    while (up && Date.now() < deadline) {
      up = await fetch(new URL("health", url)).then(
        () => true,
        () => false,
      );
      if (up) await new Promise((wait) => setTimeout(wait, 100));
    }
    expect(up).toBe(false);
  }, 60_000);
});

describe("where serve keeps things", () => {
  it("uses SECONDARY_SERVER_DATA, then XDG_DATA_HOME, then ~/.local/share", () => {
    expect(serverDataDir({ SECONDARY_SERVER_DATA: "/srv/data", XDG_DATA_HOME: "/x" })).toBe("/srv/data");
    expect(serverDataDir({ XDG_DATA_HOME: "/x", HOME: "/h" })).toBe("/x/secondary-server");
    expect(serverDataDir({ HOME: "/h" })).toBe("/h/.local/share/secondary-server");
  });

  it("finds the server in this checkout, and makes ids from names", () => {
    expect(serverEntry().main).toMatch(/apps\/server\/src\/main\.ts$/);
    expect(() => serverEntry("/")).toThrow(/apps\/server isn't there/);
    expect(personId("Ana Lima")).toBe("ana-lima");
    expect(personId("  Zoë O'Brien ")).toBe("zoe-o-brien");
    expect(() => personId("!!!")).toThrow(/no letters/);
  });

  it("names the install command when the server's packages aren't installed, and starts nothing", () => {
    const cwd = join(sandbox, "cli-only", "apps", "server");
    const entry = { main: join(cwd, "src", "main.ts"), cwd };
    expect(() => startServer({ dataDir: join(sandbox, "unused"), secret: "invented", port: 0, entry, say: () => {} })).toThrow(/pnpm install --frozen-lockfile --filter "@secondary\/cli\.\.\." --filter "@secondary\/server\.\.\."/);
  });
});
