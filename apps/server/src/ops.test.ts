// Release check 4 on one machine: a database put back from a snapshot taken before a withdrawal and a
// revocation serves neither, and how the real server starts, serves HTTPS, backs up and stops.
// Invented people, links and messages only, in a fresh folder per test.
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { type SharedEvent, sharedEventId } from "@secondary/knowledge";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hashToken } from "./access";
import { createApp } from "./api";
import { backupNow, beforeUpgrade, LEDGER, ledgerWriter, readLedger, restore, serviceUnit, settle, snapshots, unmet } from "./ops";
import { openStore } from "./sqlite-node";
import { type LedgerLine, SCHEMA_VERSION } from "./store";

const here = dirname(fileURLToPath(import.meta.url));
const ADMIN = "ops-admin-token-0123456789abcdefghij";
let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "space-ops-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function server(data: string, options: { journal?: (line: LedgerLine) => void } = {}) {
  const store = openStore(data, options);
  const app = createApp(store, { adminHash: hashToken(ADMIN), version: "test" });
  const call = async (token: string, method: string, path: string, body?: object) => {
    const response = await app.request(path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  return { store, call };
}

async function seed(call: ReturnType<typeof server>["call"]) {
  await call(ADMIN, "POST", "/admin/spaces", { name: "garden" });
  for (const [id, name] of [["ana", "Ana"], ["ben", "Ben"]]) await call(ADMIN, "POST", "/admin/people", { id, name });
  const issue = async (input: object) => (await call(ADMIN, "POST", "/admin/tokens", input)).body as { id: string; token: string };
  const ana = await issue({ person: "ana", spaces: ["garden"] });
  const ben = await issue({ person: "ben", spaces: ["garden"] });
  const agent = await issue({ person: "ana", agent: "claude-code", spaces: ["garden"] });
  const added = await call(ana.token, "POST", "/v1/spaces/garden/sources", { url: "https://example.com/kelp-census", note: "the kelpforest transect counts" });
  const source = (added.body.source as { id: string }).id;
  const route = ((await call(ana.token, "POST", "/v1/spaces/garden/routes", { with: "ben", channel: "messages", mode: "with-explanations" })).body.route as { id: string }).id;
  await call(ben.token, "POST", `/v1/spaces/garden/routes/${route}/consent`, { version: 1 });
  const at = (m: number) => new Date(Date.now() + m * 60_000).toISOString();
  const link: SharedEvent = { v: 1, id: sharedEventId(route, "messages", "m1"), route, kind: "link", author: "ana", at: at(1), text: "https://example.com/tide-tables", links: ["https://example.com/tide-tables"], revision: 0 };
  const explanation: SharedEvent = { v: 1, id: sharedEventId(route, "messages", "m2"), route, kind: "explanation", author: "ana", at: at(2), text: "bladderwrack grows past the second marker", links: [], replyTo: link.id, revision: 0 };
  await call(ana.token, "POST", `/v1/spaces/garden/routes/${route}/events`, { events: [link, explanation] });
  return { ana, ben, agent, source, route, message: explanation.id };
}

describe("backup and restore", () => {
  it("keeps a removed trace unavailable after restoring even a pre-upload backup", async () => {
    const backups = join(root, "backups");
    const live = openStore(join(root, "data"), { journal: ledgerWriter(backups) });
    const vault = "a".repeat(64), id = "tr_" + "b".repeat(64);
    const chunk = { part: 0, total: 1, data: "A".repeat(48) };
    const now = Date.now();
    const before = await backupNow(live, backups, 24, now);
    live.traces.upload("ana", vault, id, chunk);
    const during = await backupNow(live, backups, 24, now + 1);
    expect(live.traces.remove("ana", vault, id)).toBe(true);
    expect(live.traces.remove("ana", vault, id)).toBe(true);
    live.close();
    expect(readLedger(backups)).toHaveLength(1);
    expect(readFileSync(join(backups, LEDGER), "utf8")).not.toContain(chunk.data);
    for (const [i, snapshot] of [before, during].entries()) {
      const dir = join(root, "copy" + i);
      expect(restore(snapshot, dir, backups)).toEqual({ applied: 1 });
      const copy = openStore(dir);
      try {
        expect(copy.traces.read("ana", vault, id, 0)).toBeUndefined();
        expect(copy.traces.upload("ana", vault, id, chunk)).toBeNull();
        expect(settle(copy, readLedger(backups))).toEqual({ applied: 0 });
      } finally { copy.close(); }
    }
  });

  it("restores a snapshot from before a withdrawal and a revocation, and serves neither", async () => {
    const data = join(root, "data");
    const backups = join(root, "backups");
    const live = server(data, { journal: ledgerWriter(backups) });
    const s = await seed(live.call);
    const snapshot = await backupNow(live.store, backups, 24);

    expect((await live.call(s.ana.token, "DELETE", `/v1/spaces/garden/sources/${s.source}`)).status).toBe(200);
    expect((await live.call(s.ana.token, "DELETE", `/v1/spaces/garden/messages/${s.message}`)).status).toBe(200);
    expect((await live.call(s.ben.token, "POST", `/v1/spaces/garden/routes/${s.route}/stop`)).status).toBe(200);
    expect((await live.call(ADMIN, "DELETE", `/admin/tokens/${s.agent.id}`)).status).toBe(200);
    live.store.close();
    expect(readLedger(backups).map((line) => line.op)).toEqual(["withdraw_source", "withdraw_message", "stop_route", "revoke"]);
    expect(readFileSync(join(backups, LEDGER), "utf8")).not.toMatch(/kelpforest|bladderwrack|kelp-census/);

    mkdirSync(join(root, "untouched"));
    copyFileSync(snapshot, join(root, "untouched", "spaces.db"));
    const untouched = openStore(join(root, "untouched"));
    expect(unmet(untouched, readLedger(backups)).map((line) => line.op)).toEqual(["withdraw_source", "withdraw_message", "stop_route", "revoke"]);
    untouched.close();

    renameSync(data, join(root, "lost"));
    expect(restore(snapshot, data, backups)).toEqual({ applied: 4 });

    const back = server(data, { journal: ledgerWriter(backups) });
    expect(settle(back.store, readLedger(backups))).toEqual({ applied: 0 });
    expect(await back.call(s.ana.token, "GET", `/v1/spaces/garden/sources/${s.source}`)).toMatchObject({ status: 404, body: { code: "withdrawn" } });
    for (const word of ["kelpforest", "bladderwrack"]) {
      const found = await back.call(s.ben.token, "GET", `/v1/spaces/garden/search?q=${word}`);
      expect(JSON.stringify(found.body)).not.toContain(word);
    }
    expect(await back.call(s.agent.token, "GET", "/v1/spaces/garden/sources")).toMatchObject({ status: 403, body: { code: "revoked" } });
    expect((await back.call(s.ben.token, "GET", "/v1/spaces/garden/sources")).status).toBe(200);
    const routes = (await back.call(s.ben.token, "GET", "/v1/spaces/garden/routes")).body.routes as { id: string; status: string }[];
    expect(routes.find((r) => r.id === s.route)?.status).toBe("stopped");
    const link = { v: 1, id: sharedEventId(s.route, "messages", "m3"), route: s.route, kind: "link", author: "ana", at: new Date(Date.now() + 5 * 60_000).toISOString(), text: "", links: ["https://example.com/new"], revision: 0 };
    expect((await back.call(s.ana.token, "POST", `/v1/spaces/garden/routes/${s.route}/events`, { events: [link] })).body).toMatchObject({ receipts: [{ status: "refused", code: "route_stopped" }] });
    back.store.close();
    const files = readdirSync(data).filter((name) => name.startsWith("spaces.db"));
    for (const name of files) expect(readFileSync(join(data, name)).toString("latin1"), name).not.toMatch(/kelpforest|bladderwrack/);
    expect(readFileSync(snapshot).toString("latin1"), "an older snapshot keeps the words until retention drops it").toMatch(/kelpforest/);
  });

  it("never overwrites a database or its log", () => {
    const data = join(root, "data");
    const backups = join(root, "backups");
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "spaces.db-wal"), "left behind");
    writeFileSync(join(root, "snapshot.db"), "");
    expect(() => restore(join(root, "snapshot.db"), data, backups)).toThrow(/spaces\.db-wal is there/);
    expect(readFileSync(join(data, "spaces.db-wal"), "utf8")).toBe("left behind");
  });

  it("restores delete events for both a delivered message and a deletion that arrived first", async () => {
    const data = join(root, "data");
    const backups = join(root, "backups");
    const live = server(data, { journal: ledgerWriter(backups) });
    const s = await seed(live.call);
    const at = live.store.space("garden")!.occurrences.find(o => o.id === s.message)!.at;
    const snapshot = await backupNow(live.store, backups, 24);
    const events = [s.message, sharedEventId(s.route, "messages", "late")].map(id =>
      ({ v: 1, id, route: s.route, kind: "delete", author: "ana", at, revision: 1, text: "", links: [] }));
    const path = "/v1/spaces/garden/events";
    const send = (events: object[]) => live.call(s.ana.token, "POST", path, { events });
    expect((await send([{ ...events[0], text: "hidden" }])).status).toBe(400);
    expect((await send([{ ...events[0], author: "ben" }])).body.receipts).toMatchObject([{ code: "identity_changed" }]);
    expect((await send(events)).body.receipts).toMatchObject([{ status: "updated" }, { status: "updated" }]);
    expect((await send(events)).body.receipts).toMatchObject([{ status: "duplicate" }, { status: "duplicate" }]);
    expect(readLedger(backups)).toHaveLength(2);
    live.store.close();
    const dir = join(root, "restored");
    restore(snapshot, dir, backups);
    const back = server(dir);
    try {
      expect(back.store.space("garden")!.erased.map(e => e.id).sort()).toEqual(events.map(e => e.id).sort());
      const stale = events.map(e => ({ ...e, kind: "link", links: ["https://example.com/lost"], revision: 0 }));
      expect((await back.call(s.ana.token, "POST", path, { events: stale })).body.receipts).toMatchObject([{ code: "withdrawn" }, { code: "withdrawn" }]);
      expect(JSON.stringify(back.store.space("garden"))).not.toContain("bladderwrack");
    } finally { back.store.close(); }
  });

  it("doesn't make a removal the ledger can't record", async () => {
    const s0 = server(join(root, "data"));
    const s = await seed(s0.call);
    s0.store.close();
    const broken = server(join(root, "data"), {
      journal: () => {
        throw new Error("the backup disk is gone");
      },
    });
    expect((await broken.call(s.ana.token, "DELETE", `/v1/spaces/garden/sources/${s.source}`)).status).toBe(500);
    expect((await broken.call(ADMIN, "DELETE", `/admin/tokens/${s.agent.id}`)).status).toBe(500);
    expect((await broken.call(s.ana.token, "GET", `/v1/spaces/garden/sources/${s.source}`)).status).toBe(200);
    expect((await broken.call(s.agent.token, "GET", "/v1/spaces/garden/sources")).status).toBe(200);
    broken.store.close();
  });

  it("drops a last ledger line cut short by a crash, and stops at a damaged one before it", () => {
    const backups = join(root, "backups");
    const write = ledgerWriter(backups);
    write({ op: "revoke", id: "t-000000000001", at: "2026-12-24T08:00:00.000Z" });
    appendFileSync(join(backups, LEDGER), '{"op":"revoke","id":"t-0000');
    expect(readLedger(backups)).toHaveLength(1);
    write({ op: "revoke", id: "t-000000000002", at: "2026-12-24T08:01:00.000Z" });
    expect(readLedger(backups).map((line) => line.op === "revoke" && line.id)).toEqual(["t-000000000001", "t-000000000002"]);
    writeFileSync(join(backups, LEDGER), `not a line\n${readFileSync(join(backups, LEDGER), "utf8")}`);
    expect(() => readLedger(backups)).toThrow(/Line 1 .* isn't a ledger line/);
  });

  it("keeps only complete snapshots, and only the newest", async () => {
    const backups = join(root, "backups");
    const { store } = server(join(root, "data"));
    mkdirSync(backups, { recursive: true });
    writeFileSync(join(backups, "spaces-1000000000000.db.partial"), "killed halfway");
    writeFileSync(join(backups, "other.partial"), "keep");
    expect(snapshots(backups)).toEqual([]);
    for (const at of [1_700_000_000_000, 1_700_000_000_001, 1_700_000_000_002]) await backupNow(store, backups, 2, at);
    store.close();
    expect(readdirSync(backups).sort()).toEqual(["other.partial", "spaces-1700000000001.db", "spaces-1700000000002.db"]);
  });

  it("prints a service definition that restarts the server and holds no secret", () => {
    const systemd = serviceUnit("systemd", "/etc/secondary/server.env", "/usr/bin/node");
    expect(systemd).toContain("ExecStart=/usr/bin/node --env-file=/etc/secondary/server.env --import tsx src/main.ts");
    expect(systemd).toContain("Restart=on-failure");
    const launchd = serviceUnit("launchd", "/Users/ana/space.env", "/usr/local/bin/node");
    expect(launchd).toContain("<string>--env-file=/Users/ana/space.env</string>");
    expect(launchd).toContain("<key>SuccessfulExit</key><false/>");
    for (const unit of [systemd, launchd]) expect(unit).not.toMatch(/SECONDARY_ADMIN_TOKEN=/);
  });
});

describe("the server process", () => {
  const MAIN = join(here, "main.ts");
  const started: ReturnType<typeof spawn>[] = [];
  /** A server a failed assertion left running is stopped here, so no test leaves one behind. */
  afterEach(() => {
    for (const child of started.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  const start = (env: Record<string, string>) => {
    const child = spawn(process.execPath, ["--import", "tsx", MAIN], { cwd: join(here, ".."), env: { ...process.env, SECONDARY_SERVER_DATA: join(root, "data"), SECONDARY_ADMIN_TOKEN: ADMIN, PORT: "0", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    started.push(child);
    return child;
  };
  const ended = (child: ReturnType<typeof start>) => new Promise<{ code: number | null; out: string; err: string }>((done) => {
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += String(chunk)));
    child.stderr.on("data", (chunk) => (err += String(chunk)));
    child.once("close", (code) => done({ code, out, err }));
  });

  it("refuses plain HTTP where other machines can reach it", async () => {
    const result = await ended(start({ HOST: "0.0.0.0" }));
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/Set SECONDARY_TLS_CERT and SECONDARY_TLS_KEY, or serve behind a TLS proxy/);
  });

  function oldDatabase() {
    const data = join(root, "data");
    const store = openStore(data);
    store.createSpace("garden");
    store.close();
    const path = join(data, "spaces.db");
    const db = new DatabaseSync(path);
    db.exec("DROP INDEX memory_choices; PRAGMA user_version = 6");
    db.close();
    return path;
  }

  function inspect(path: string) {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      return { version: db.prepare("PRAGMA user_version").get()?.user_version,
        garden: db.prepare("SELECT name FROM spaces").get()?.name,
        index: !!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'memory_choices'").get() };
    } finally { db.close(); }
  }

  it.each([true, false])("backs up before changing the layout and checks the upgrade, retention %s", async retain => {
    const live = oldDatabase();
    const backups = join(root, "backups");
    const child = start({ SECONDARY_BACKUP_DIR: retain ? backups : "", SECONDARY_BACKUP_KEEP: "1" });
    const done = ended(child);
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.includes("listening on")) break;
    }
    child.kill("SIGTERM");
    expect((await done).code).toBe(0);
    expect(inspect(live)).toEqual({ version: SCHEMA_VERSION, garden: "garden", index: true });
    expect(snapshots(backups)).toHaveLength(retain ? 1 : 0);
    if (retain) expect(inspect(join(backups, snapshots(backups)[0]!))).toEqual({ version: 6, garden: "garden", index: false });
    expect(readdirSync(dirname(live)).filter(file => file.startsWith("upgrade-"))).toEqual([]);
  });

  it("never changes an older database if the pre-upgrade snapshot cannot be written", async () => {
    const live = oldDatabase();
    const blocked = join(root, "blocked");
    writeFileSync(blocked, "keep");
    const result = await ended(start({ SECONDARY_BACKUP_DIR: blocked }));
    expect(result.code).toBe(1);
    expect(result.err).toContain("before upgrade");
    expect(inspect(live)).toEqual({ version: 6, garden: "garden", index: false });
    expect(readFileSync(blocked, "utf8")).toBe("keep");
  });

  it("can recover the pre-upgrade snapshot including the last committed WAL pages", async () => {
    const live = oldDatabase();
    const backups = join(root, "backups");
    const copy = join(root, "recovery");
    const writer = new DatabaseSync(live);
    try {
      writer.exec("PRAGMA wal_autocheckpoint = 0; INSERT INTO spaces (name) VALUES ('orchard')");
      expect(existsSync(live + "-wal")).toBe(true);
      const upgrade = await beforeUpgrade(dirname(live), backups, 1);
      expect(inspect(upgrade!.snapshot).version).toBe(6);
      expect(restore(upgrade!.snapshot, copy, backups)).toEqual({ applied: 0 });
      const restored = openStore(copy);
      try {
        expect(restored.space("orchard")?.name).toBe("orchard");
        expect(restored.space("garden")?.name).toBe("garden");
      } finally { restored.close(); }
    } finally { writer.close(); }
  });

  it("serves HTTPS to the CLI, backs up at start, and stops cleanly on SIGTERM", async () => {
    const cert = join(root, "cert.pem");
    const key = join(root, "key.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"], { stdio: "ignore" });
    const backups = join(root, "backups");
    const child = start({ SECONDARY_TLS_CERT: cert, SECONDARY_TLS_KEY: key, SECONDARY_BACKUP_DIR: backups });
    const done = ended(child);
    let url = "";
    for await (const line of createInterface({ input: child.stdout })) {
      const match = /listening on (https:\/\/127\.0\.0\.1:\d+)/.exec(line);
      if (match?.[1]) {
        url = match[1];
        break;
      }
    }
    const ca = readFileSync(cert);
    const call = (method: string, path: string, token?: string, body?: object) =>
      new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
        const req = request(`${url}${path}`, { method, ca, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) } }, (res) => {
          let text = "";
          res.on("data", (chunk) => (text += String(chunk)));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) as Record<string, unknown> }));
        });
        req.once("error", reject);
        req.end(body ? JSON.stringify(body) : undefined);
      });
    let health = await call("GET", "/health");
    for (let tries = 0; tries < 40 && !(health.body.backups as { last?: string }).last; tries += 1) {
      await new Promise((wait) => setTimeout(wait, 50));
      health = await call("GET", "/health");
    }
    expect(health).toMatchObject({ status: 200, body: { ok: true, backups: { failing: false, last: expect.any(String) } } });
    expect(snapshots(backups)).toHaveLength(1);

    await call("POST", "/admin/spaces", ADMIN, { name: "garden" });
    await call("POST", "/admin/people", ADMIN, { id: "ana", name: "Ana" });
    const token = ((await call("POST", "/admin/tokens", ADMIN, { person: "ana", spaces: ["garden"] })).body as { token: string }).token;

    const CLI = join(here, "..", "..", "..", "packages", "cli", "dist", "index.js");
    const { NO_COLOR: _c, SECONDARY_SPACE_URL: _u, SECONDARY_SPACE_TOKEN: _t, ...env } = process.env;
    const login = execFileSync(process.execPath, [CLI, "space", "login", "--url", url], { input: `${token}\n`, encoding: "utf8", env: { ...env, HOME: root, SECONDARY_CONFIG: join(root, "cli", "cli.json"), NODE_EXTRA_CA_CERTS: cert } });
    expect(JSON.parse(login)).toMatchObject({ data: { saved: "person", person: "ana", spaces: ["garden"] } });
    expect(JSON.parse(readFileSync(join(root, "cli", "space.json"), "utf8"))).toMatchObject({ url: `${url}/` });

    child.kill("SIGTERM");
    const result = await done;
    expect(result.code).toBe(0);
    expect(result.out).toContain("space server stopped");
    expect(existsSync(join(root, "data", "spaces.db-wal")) ? readFileSync(join(root, "data", "spaces.db-wal")).length : 0).toBe(0);
  });
});
