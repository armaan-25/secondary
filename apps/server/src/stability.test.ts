// What keeps the server steady around its files and its process: erasing that was cut short is
// finished without anyone asking twice, starts that race on one folder don't fail, an older data
// folder is pointed out, and a server started by another process stops with it. Invented data only.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { type SharedEvent, sharedEventId } from "@secondary/knowledge";
import { afterEach, describe, expect, it } from "vitest";
import type { Principal } from "./access";
import { consentRoute, createRoute, receiveEvents, withdrawMessage, withdrawRoute } from "./routes";
import { addSource, withdrawSource } from "./spaces";
import { openStore, retryErasing } from "./sqlite-node";
import type { Store } from "./store";

const here = dirname(fileURLToPath(import.meta.url));
const SERVER = join(here, "main.ts");
const ADMIN = "stability-admin-token-0123456789abcdef";
const AT = "2026-12-01T00:00:00.000Z";
const LATER = "2026-12-01T00:05:00.000Z";

const person = (id: string): Principal => ({ kind: "person", tokenId: `t-00000000000${id === "ana" ? 1 : 2}`, person: id, spaces: ["garden"], author: { kind: "person", id } });
const ana = person("ana");
const ben = person("ben");

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const undo of cleanup.splice(0).reverse()) undo();
});

function sandbox(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function garden(): { dir: string; store: Store } {
  const dir = sandbox("stable-");
  const store = openStore(dir);
  cleanup.push(() => store.close());
  store.createSpace("garden");
  store.updateAccess((access) => ({
    next: { ...access, people: [{ id: "ana", name: "Ana" }, { id: "ben", name: "Ben" }], tokens: [ana, ben].map((p) => ({ id: p.tokenId, hash: p.tokenId.slice(2).padStart(64, "0"), kind: "person" as const, person: p.person, spaces: ["garden"], createdAt: AT })) },
    result: null,
  }));
  return { dir, store };
}

const onDisk = (dir: string, word: string) => readdirSync(dir).some((file) => readFileSync(join(dir, file), "latin1").includes(word));

/** Something else reading the database, which keeps the erasing from finishing until it lets go. */
function reader(dir: string): { release: () => void } {
  const db = new DatabaseSync(join(dir, "spaces.db"));
  db.exec("BEGIN; SELECT count(*) FROM records;");
  const release = () => {
    if (db.isOpen) {
      db.exec("COMMIT");
      db.close();
    }
  };
  cleanup.push(release);
  return { release };
}

/** A route between Ana and Ben that both agreed to, with one message from Ana about one link. */
function shared(store: Store, word: string): { route: string; message: string } {
  const created = createRoute(store, ana, "garden", { with: "ben", channel: "messages", label: "", mode: "links-and-replies", explainWithinSeconds: 120 }, AT);
  if (!created.ok) throw new Error(created.message);
  const route = created.route.id;
  consentRoute(store, ben, "garden", route, 1, AT);
  const message: SharedEvent = { v: 1, id: sharedEventId(route, "messages", word), route, kind: "link", author: "ana", at: LATER, text: `${word} is worth a look`, links: [`https://example.com/link-${word.length}`], revision: 0 };
  const received = receiveEvents(store, ana, "garden", route, [message], LATER);
  if (!received.ok || received.receipts[0]?.status !== "accepted") throw new Error(JSON.stringify(received));
  return { route, message: message.id };
}

describe("erasing cut short", () => {
  /** A withdrawal that finds the file busy waits out the lock before it answers `erasing`. */
  it("is finished when a message is withdrawn again, the way a source is", { timeout: 30_000 }, () => {
    const { dir, store } = garden();
    const { message } = shared(store, "quillwort");
    const busy = reader(dir);
    expect(withdrawMessage(store, ana, "garden", message, LATER)).toMatchObject({ ok: true, status: "erasing" });
    busy.release();
    expect(onDisk(dir, "quillwort")).toBe(true);
    expect(withdrawMessage(store, ana, "garden", message, LATER)).toMatchObject({ ok: true, status: "unchanged" });
    expect(onDisk(dir, "quillwort")).toBe(false);
  });

  it("is finished when a route is withdrawn again", { timeout: 30_000 }, () => {
    const { dir, store } = garden();
    const { route } = shared(store, "zygomorph");
    const busy = reader(dir);
    expect(withdrawRoute(store, ben, "garden", route, LATER)).toMatchObject({ ok: true, status: "erasing" });
    busy.release();
    expect(withdrawRoute(store, ben, "garden", route, LATER)).toMatchObject({ ok: true, status: "unchanged" });
    expect(onDisk(dir, "zygomorph")).toBe(false);
  });

  it("is retried on a timer until it's done, with no request asking again", { timeout: 30_000 }, async () => {
    const { dir, store } = garden();
    const added = addSource(store, ana, "garden", { url: "https://example.com/leftover", note: "hornwort leftover" }, AT);
    if (!added.ok) throw new Error(added.message);
    const busy = reader(dir);
    expect(withdrawSource(store, ana, "garden", added.source.id, AT)).toMatchObject({ status: "erasing" });
    const stop = retryErasing(store, 20);
    cleanup.push(stop);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(onDisk(dir, "hornwort")).toBe(true);
    busy.release();
    const deadline = Date.now() + 5_000;
    while (onDisk(dir, "hornwort") && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onDisk(dir, "hornwort")).toBe(false);
  });

  it("keeps the timer going when a try throws, and stops it when asked", async () => {
    let calls = 0;
    const stop = retryErasing(
      {
        finishErasing: () => {
          calls++;
          throw new Error("the disk is gone");
        },
      },
      10,
    );
    await new Promise((resolve) => setTimeout(resolve, 80));
    stop();
    const seen = calls;
    expect(seen).toBeGreaterThan(1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls).toBe(seen);
  });
});

/** Node with tsx, so the process is the server itself. */
const node = (args: string[], env: Record<string, string>, stdin: "pipe" | "ignore" = "ignore") =>
  spawn(process.execPath, ["--import", "tsx", ...args], { cwd: join(here, ".."), env: { ...process.env, HOME: tmpdir(), SECONDARY_ADMIN_TOKEN: ADMIN, PORT: "0", ...env }, stdio: [stdin, "pipe", "pipe"] });

function exited(child: ChildProcess): Promise<{ code: number | null; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  return new Promise((resolve) => child.on("exit", (code) => resolve({ code, stdout, stderr })));
}

async function listening(child: ChildProcess): Promise<string> {
  for await (const line of createInterface({ input: child.stdout ?? process.stdin })) {
    const match = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(line);
    if (match?.[1]) return match[1];
  }
  throw new Error("The server exited before listening.");
}

describe("starting", () => {
  it("succeeds for every server started on one fresh folder at the same moment", { timeout: 60_000 }, async () => {
    const data = join(sandbox("race-"), "data");
    const script = join(sandbox("race-script-"), "open.ts");
    writeFileSync(script, `import { openStore } from ${JSON.stringify(join(here, "sqlite-node.ts"))};\nconst at = Number(process.argv[2]);\nwhile (Date.now() < at) {}\ntry { openStore(${JSON.stringify(data)}).close(); console.log("opened"); } catch (error) { console.log(String(error)); }\n`);
    const at = String(Date.now() + 3_000);
    const runs = await Promise.all(Array.from({ length: 12 }, () => exited(node([script, at], {}))));
    expect(runs.map((run) => run.stdout.trim())).toEqual(Array.from({ length: 12 }, () => "opened"));
  });

  it("fails with a message naming the folder when the database stays locked", { timeout: 30_000 }, async () => {
    const data = sandbox("locked-");
    const holder = new DatabaseSync(join(data, "spaces.db"));
    cleanup.push(() => holder.close());
    holder.exec("CREATE TABLE held (x); BEGIN EXCLUSIVE;");
    const started = Date.now();
    expect(() => openStore(data)).toThrow(new RegExp(`${data.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*locked|locked.*${data.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    expect(Date.now() - started).toBeGreaterThanOrEqual(4_500);
    const run = await exited(node([SERVER], { SECONDARY_SERVER_DATA: data }));
    expect(run.code).toBe(1);
    expect(run.stderr).toContain(data);
    expect(run.stderr).toMatch(/locked/);
    expect(run.stderr).not.toMatch(/\n\s+at /);
  });

  it("warns about spaces kept in JSON files by an older server", { timeout: 30_000 }, async () => {
    const data = sandbox("old-");
    mkdirSync(join(data, "spaces"));
    writeFileSync(join(data, "spaces", "garden.json"), JSON.stringify({ schemaVersion: 1, name: "garden", sources: [], entries: [] }));
    writeFileSync(join(data, "access.json"), JSON.stringify({ schemaVersion: 1, people: [], tokens: [] }));
    const child = node([SERVER], { SECONDARY_SERVER_DATA: data });
    const run = exited(child);
    await listening(child);
    child.kill("SIGTERM");
    const { stderr } = await run;
    expect(stderr).toContain(join(data, "access.json"));
    expect(stderr).toContain(join(data, "spaces"));
    expect(stderr).toMatch(/older server/);
  });

  it("says nothing of older files in a folder without them", { timeout: 30_000 }, async () => {
    const data = sandbox("new-");
    const child = node([SERVER], { SECONDARY_SERVER_DATA: data });
    const run = exited(child);
    await listening(child);
    child.kill("SIGTERM");
    expect((await run).stderr).not.toMatch(/older server/);
  });
});

describe("--exit-with-parent", () => {
  it("stops the server cleanly when its stdin ends", { timeout: 30_000 }, async () => {
    const child = node([SERVER, "serve", "--exit-with-parent"], { SECONDARY_SERVER_DATA: sandbox("child-") }, "pipe");
    const run = exited(child);
    const url = await listening(child);
    expect((await fetch(`${url}/health`)).status).toBe(200);
    child.stdin?.end();
    const { code, stdout } = await run;
    expect(code).toBe(0);
    expect(stdout).toContain("space server stopped");
  });

  it("stops the server when the process that started it is killed", { timeout: 30_000 }, async () => {
    const data = sandbox("orphan-");
    /** A parent that starts the server with a pipe on its stdin, says the server's pid, and then is killed without warning. */
    const parent = spawn(process.execPath, ["-e", `const { spawn } = require("node:child_process"); const c = spawn(process.execPath, ["--import", "tsx", ${JSON.stringify(SERVER)}, "--exit-with-parent"], { cwd: ${JSON.stringify(join(here, ".."))}, stdio: ["pipe", "inherit", "inherit"] }); console.log("pid " + c.pid);`], {
      env: { ...process.env, HOME: tmpdir(), SECONDARY_ADMIN_TOKEN: ADMIN, PORT: "0", SECONDARY_SERVER_DATA: data },
      stdio: ["ignore", "pipe", "inherit"],
    });
    cleanup.push(() => parent.kill("SIGKILL"));
    let pid = 0;
    let url = "";
    for await (const line of createInterface({ input: parent.stdout ?? process.stdin })) {
      pid = Number(/^pid (\d+)/.exec(line)?.[1] ?? pid);
      url = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(line)?.[1] ?? url;
      if (pid && url) break;
    }
    cleanup.push(() => {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    });
    expect((await fetch(`${url}/health`)).status).toBe(200);
    parent.kill("SIGKILL");
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const deadline = Date.now() + 10_000;
    while (alive() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(alive()).toBe(false);
    await expect(fetch(`${url}/health`)).rejects.toThrow();
  });

  it("is refused by the other commands", { timeout: 30_000 }, async () => {
    const run = await exited(node([SERVER, "restore", "--latest", "--exit-with-parent"], { SECONDARY_SERVER_DATA: sandbox("restore-") }));
    expect(run.code).toBe(1);
    expect(run.stderr).toMatch(/--exit-with-parent/);
  });
});
