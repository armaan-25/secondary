// Real server processes on one data folder. One is killed with SIGKILL while writes are in flight,
// again and again, then every reply it gave is checked: an acknowledged write is still there, and a
// withdrawal left nothing behind, acknowledged or not. Two are raced against each other.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const ADMIN = "crash-admin-token-0123456789abcdef";
const ROUNDS = 5;
const dirs: string[] = [];
const children: ChildProcess[] = [];

afterAll(() => {
  for (const child of children) child.kill("SIGKILL");
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), "crash-"));
  dirs.push(dir);
  return dir;
}

async function start(dataDir: string): Promise<{ url: string; child: ChildProcess }> {
  const child = spawn(process.execPath, ["--import", "tsx", join(here, "main.ts")], { cwd: join(here, ".."), env: { ...process.env, SECONDARY_SERVER_DATA: dataDir, SECONDARY_ADMIN_TOKEN: ADMIN, PORT: "0" }, stdio: ["ignore", "pipe", "ignore"] });
  children.push(child);
  if (!child.stdout) throw new Error("no stdout");
  for await (const line of createInterface({ input: child.stdout })) {
    const match = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(line);
    if (match?.[1]) return { url: match[1], child };
  }
  throw new Error("The server exited before listening.");
}

async function send(url: string, method: string, path: string, token: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${url}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function call(...args: Parameters<typeof send>): Promise<Record<string, unknown>> {
  const { status, body } = await send(...args);
  if (status !== 200) throw new Error(`${args[1]} ${args[2]} answered ${status}`);
  return body;
}

async function withAna(url: string): Promise<string> {
  await call(url, "POST", "/admin/spaces", ADMIN, { name: "garden" });
  await call(url, "POST", "/admin/people", ADMIN, { id: "ana", name: "Ana" });
  return String((await call(url, "POST", "/admin/tokens", ADMIN, { person: "ana", spaces: ["garden"] })).token);
}

describe("a server killed mid-write", { timeout: 60_000 }, () => {
  it("keeps every write it acknowledged and nothing it said it erased", async () => {
    const dataDir = folder();
    let { url, child } = await start(dataDir);
    const ana = await withAna(url);

    const kept = new Set<string>();
    const erased = new Set<string>();
    /** Withdrawals sent, answered or not. One that took effect must leave nothing either way. */
    const asked = new Set<string>();
    /** Sent, but killed before a reply: either outcome is right. */
    let unanswered = 0;
    let n = 0;
    for (let round = 0; round < ROUNDS; round++) {
      const base = url;
      let killed = false;
      const writer = async () => {
        while (!killed) {
          const word = `crash${String(++n).padStart(6, "0")}q`;
          try {
            const { source } = (await call(base, "POST", "/v1/spaces/garden/sources", ana, { url: `https://example.com/${word}`, title: word })) as { source: { id: string } };
            if (Number(word.slice(5, 11)) % 3 === 0) {
              asked.add(word);
              await call(base, "DELETE", `/v1/spaces/garden/sources/${source.id}`, ana);
              erased.add(word);
            } else kept.add(word);
          } catch {
            unanswered++;
            return;
          }
        }
      };
      const writers = Promise.all(Array.from({ length: 8 }, writer));
      /** Killed after a number of replies, not a time, so a slow disk can't leave a round with nothing to check. */
      while (kept.size + erased.size < 12 * (round + 1)) await new Promise((resolve) => setTimeout(resolve, 1));
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGKILL");
      killed = true;
      await Promise.all([writers, exited]);
      ({ url, child } = await start(dataDir));
      const all = JSON.stringify(await call(url, "GET", "/v1/spaces/garden/all", ana));
      for (const word of kept) if (!all.includes(word)) throw new Error(`round ${round + 1}: ${word} was acknowledged and lost`);
      for (const word of erased) if (all.includes(word)) throw new Error(`round ${round + 1}: ${word} came back after it was erased`);
      const disk = readdirSync(dataDir).map((file) => readFileSync(join(dataDir, file), "latin1")).join("");
      for (const word of asked) if (!all.includes(word) && disk.includes(word)) throw new Error(`round ${round + 1}: ${word} was withdrawn and is still on disk`);
    }
    /** Without writes cut off by the kill, nothing here was tested. */
    expect(unanswered).toBeGreaterThan(0);
    expect(kept.size).toBeGreaterThan(20);
    expect(erased.size).toBeGreaterThan(5);
  });
});

describe("two servers on one folder", { timeout: 60_000 }, () => {
  it("answer every racing write with saved or stale, and lose none they called saved", async () => {
    const dataDir = folder();
    const first = await start(dataDir);
    const urls = [first.url, (await start(dataDir)).url];
    const ana = await withAna(first.url);
    const entryId = String((await call(first.url, "POST", "/v1/spaces/garden/writes", ana, { type: "record", kind: "lesson", text: "Rest the beds" })).entryId);

    const saved: string[] = [];
    const unexpected: unknown[] = [];
    let stale = 0;
    await Promise.all(
      Array.from({ length: 16 }, async (_, writer) => {
        const url = urls[writer % 2] ?? first.url;
        let base = 1;
        for (let i = 0; i < 15; i++) {
          const text = `Rest the beds for ${writer} weeks and ${i} days`;
          const { status, body } = await send(url, "POST", "/v1/spaces/garden/writes", ana, { type: "correct", entryId, base, text });
          if (status === 200) {
            saved.push(text);
            base = Number(body.version);
          } else if (body.code === "stale_base") {
            stale++;
            base = (body.detail as { current: number }).current;
          } else unexpected.push(body);
        }
      }),
    );
    expect(unexpected).toEqual([]);
    /** Without collisions, nothing here was tested. */
    expect(stale).toBeGreaterThan(10);
    for (const url of urls) {
      const { entry } = (await call(url, "GET", `/v1/spaces/garden/entries/${entryId}`, ana)) as { entry: { history: { text: string }[] } };
      expect(entry.history.map((version) => version.text).sort()).toEqual(["Rest the beds", ...saved].sort());
    }
  });
});
