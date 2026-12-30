// The HTTP surface itself: how big a body each route takes, the headers on every answer, and that
// the admin routes take nothing but the admin secret. Invented people and links only.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hashToken } from "./access";
import { BODY_CAPS, createApp } from "./api";
import { openStore } from "./sqlite-node";

const ADMIN = "admin-secret-for-tests-only-0123456789";
const opened: { close: () => void }[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const store of opened.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function seeded() {
  const dir = mkdtempSync(join(tmpdir(), "transport-"));
  dirs.push(dir);
  const store = openStore(dir);
  opened.push(store);
  /** Each request comes from its own address, so the limit on failed sign-ins (limits.test.ts) never answers for the refusals this file counts. */
  let calls = 0;
  const app = createApp(store, { adminHash: hashToken(ADMIN), version: "test", clientAddress: () => `192.0.2.${(calls++ % 250) + 1}` });
  const send = (method: string, path: string, token: string | null, body?: string, headers: Record<string, string> = {}) =>
    app.request(path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers }, ...(body === undefined ? {} : { body }) });
  const json = async (method: string, path: string, token: string | null, body?: unknown) => {
    const response = await send(method, path, token, body === undefined ? undefined : JSON.stringify(body));
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  await json("POST", "/admin/spaces", ADMIN, { name: "garden" });
  for (const [id, name] of [["ana", "Ana"], ["ben", "Ben"]]) await json("POST", "/admin/people", ADMIN, { id, name });
  const issue = async (input: object) => ((await json("POST", "/admin/tokens", ADMIN, input)).body as { token: string; id: string });
  const ana = await issue({ person: "ana", spaces: ["garden"] });
  await issue({ person: "ben", spaces: ["garden"] });
  const agent = await issue({ person: "ana", agent: "ana-claude", spaces: ["garden"] });
  const route = ((await json("POST", "/v1/spaces/garden/routes", ana.token, { with: "ben", channel: "messages" })).body.route as { id: string }).id;
  return { app, store, send, json, ana: ana.token, anaId: ana.id, agent: agent.token, route };
}

/** A JSON body of exactly `bytes` bytes: the fields, then spaces, which JSON allows anywhere between values. */
const padded = (value: object, bytes: number) => {
  const text = JSON.stringify(value);
  if (text.length > bytes) throw new Error("The value alone is over the size.");
  return `${text}${" ".repeat(bytes - text.length)}`;
};

describe("private trace transfers", () => {
  it("keeps incomplete snapshots invisible and enforces the person boundary on each chunk", async () => {
    const s = await seeded();
    const base = "/v1/traces/" + "a".repeat(64);
    const path = base + "/tr_" + "b".repeat(64);
    const chunk = { part: 0, total: 2, data: "A".repeat(48) };
    const ben = String((await s.json("POST", "/admin/tokens", ADMIN, { person: "ben", spaces: ["garden"] })).body.token);
    expect((await s.json("POST", path, s.agent, chunk)).status).toBe(403);
    expect((await s.json("GET", base, s.agent)).status).toBe(403);
    expect((await s.json("POST", path, s.ana, { ...chunk, part: 1 })).status).toBe(409);
    expect((await s.json("POST", path, s.ana, chunk)).body).toEqual({ present: 1 });
    expect((await s.json("GET", base, s.ana)).body.changes).toEqual([]);
    expect((await s.json("GET", path + "/0", s.ana)).status).toBe(404);
    expect((await s.json("POST", path, s.ana, { ...chunk, part: 1 })).body).toEqual({ present: 2 });
    expect((await s.json("GET", base, s.ana)).body.changes).toHaveLength(1);
    expect((await s.json("GET", base, ben)).body.changes).toEqual([]);
    expect((await s.json("GET", path + "/0", ben)).status).toBe(404);
    expect((await s.json("DELETE", path, ben)).status).toBe(404);
    expect((await s.json("GET", path + "/0", s.ana)).body.data).toEqual(chunk.data);
    await s.json("DELETE", "/admin/tokens/" + s.anaId, ADMIN);
    expect((await s.json("GET", path + "/1", s.ana)).status).toBe(403);
  });
});

describe("body caps", () => {
  it("bounds agent autosave and refuses a viewer even with a previously approved destination", async () => {
    const s = await seeded();
    const path = "/v1/spaces/garden/autosave";
    expect((await s.json("GET", path, s.ana)).status).toBe(403);
    const { scope } = (await s.json("GET", path, s.agent)).body;
    const batch = { scope, channel: "slack", links: [{ url: "https://example.com/paper" }] };
    expect((await s.send("POST", path, s.agent, padded(batch, BODY_CAPS.autosave + 1))).status).toBe(413);
    expect((await s.send("POST", path, s.agent, padded(batch, BODY_CAPS.autosave))).status).toBe(200);
    expect((await s.json("POST", path, s.agent, batch)).body).toEqual({ saved: 0, unchanged: 1, refused: 0 });
    s.store.updateAccess(access => ({ next: { ...access, people: access.people.map(p => ({ ...p, viewerIn: ["garden"] })) }, result: true }));
    expect((await s.json("GET", path, s.agent)).status).toBe(403);
    expect((await s.json("POST", path, s.agent, batch)).status).toBe(403);
  });

  it("are sized so the largest body each route's fields allow still fits", () => {
    const longest = (chars: number) => "é".repeat(chars);
    const source = JSON.stringify({ url: `https://example.com/${"a".repeat(3_980)}`, title: longest(500), note: longest(4_000), text: longest(32_000), tags: Array.from({ length: 20 }, (_, i) => `t${i}`.padEnd(40, "x")) });
    expect(Buffer.byteLength(source)).toBeLessThanOrEqual(BODY_CAPS.source);
    const cites = Array.from({ length: 50 }, (_, i) => ({ source: `s-${String(i).padStart(12, "0")}`, quote: longest(2_000) }));
    const write = JSON.stringify({ type: "record", kind: "decision", text: longest(4_000), cites });
    expect(Buffer.byteLength(write)).toBeLessThanOrEqual(BODY_CAPS.write);
    const event = { v: 1, id: `e-${"0".repeat(24)}`, route: "r-000000000001", kind: "link", author: "ana", at: "2026-12-01T00:00:00.000+00:00", text: longest(4_000), links: [`https://example.com/${"a".repeat(1_000)}`], revision: 0 };
    expect(Buffer.byteLength(JSON.stringify({ events: Array.from({ length: 500 }, () => event) }))).toBeLessThanOrEqual(BODY_CAPS.events);
    expect(Buffer.byteLength(JSON.stringify({ task: longest(2_000), budget: 200_000, at: Number.MAX_SAFE_INTEGER }))).toBeLessThanOrEqual(BODY_CAPS.general);
    expect(BODY_CAPS.source).toBeGreaterThan(BODY_CAPS.general);
  });

  it("answer 413 too_large over each cap, and take a body at the cap", async () => {
    const s = await seeded();
    const cases = [
      { path: "/v1/spaces/garden/sources", cap: BODY_CAPS.source, value: { url: "https://example.com/cap" } },
      { path: "/v1/spaces/garden/writes", cap: BODY_CAPS.write, value: { type: "record", kind: "lesson", text: "Water at dawn", cites: [] } },
      { path: `/v1/spaces/garden/routes/${s.route}/events`, cap: BODY_CAPS.events, value: { events: [] } },
      { path: "/v1/spaces/garden/context", cap: BODY_CAPS.general, value: { task: "water", budget: 100 } },
    ];
    for (const { path, cap, value } of cases) {
      const over = await s.send("POST", path, s.ana, padded(value, cap + 1));
      expect({ path, status: over.status, body: await over.json() }).toMatchObject({ path, status: 413, body: { code: "too_large" } });
      expect((await s.send("POST", path, s.ana, padded(value, cap))).status, path).toBe(200);
    }
    expect((await s.send("POST", "/admin/spaces", ADMIN, padded({ name: "orchard" }, BODY_CAPS.general + 1))).status).toBe(413);
    expect((await s.send("POST", "/mcp", s.agent, padded({}, BODY_CAPS.write + 1))).status).toBe(413);
    expect(s.store.space("garden")?.sources.map((x) => x.url)).toEqual(["https://example.com/cap"]);
  });

  it("count the bytes sent when no length is declared", async () => {
    const s = await seeded();
    const chunks = [new TextEncoder().encode(padded({ url: "https://example.com/streamed" }, BODY_CAPS.source + 1))];
    const stream = new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
    const response = await s.app.request("/v1/spaces/garden/sources", { method: "POST", headers: { authorization: `Bearer ${s.ana}`, "content-type": "application/json" }, body: stream, duplex: "half" } as RequestInit);
    expect(response.status).toBe(413);
    expect(s.store.space("garden")?.sources).toEqual([]);
  });
});

describe("every answer", () => {
  it("says not to cache it, and carries no CORS header, whatever the outcome", async () => {
    const s = await seeded();
    const origin = { origin: "https://elsewhere.example" };
    const answers = [
      await s.send("GET", "/health", null, undefined, origin),
      await s.send("GET", "/v1/me", s.ana, undefined, origin),
      await s.send("GET", "/v1/me", null, undefined, origin),
      await s.send("GET", "/v1/nowhere", s.ana, undefined, origin),
      await s.send("GET", "/admin/tokens", s.ana, undefined, origin),
      await s.send("POST", "/v1/spaces/garden/sources", s.ana, "{not json", origin),
      await s.send("POST", "/v1/spaces/garden/sources", s.ana, padded({}, BODY_CAPS.source + 1), origin),
      await s.send("OPTIONS", "/v1/me", null, undefined, { ...origin, "access-control-request-method": "GET", "access-control-request-headers": "authorization" }),
      await s.send("OPTIONS", "/mcp", null, undefined, { ...origin, "access-control-request-method": "POST" }),
      await s.send("POST", "/mcp", s.agent, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }), { ...origin, accept: "application/json, text/event-stream" }),
      await s.send("GET", "/", null, undefined, origin),
    ];
    for (const answer of answers) {
      expect(answer.headers.get("cache-control"), `${answer.status} ${answer.url}`).toBe("no-store");
      expect([...answer.headers.keys()].filter((key) => key.startsWith("access-control-"))).toEqual([]);
    }
  });

  it("says not to cache an answer the server failed on", async () => {
    const s = await seeded();
    s.store.close();
    opened.splice(0);
    const failed = await s.send("GET", "/v1/me", s.ana);
    expect(failed.status).toBe(500);
    expect(failed.headers.get("cache-control")).toBe("no-store");
  });
});

describe("the admin routes", () => {
  it("take only the admin secret, from no other token and no other header", async () => {
    const s = await seeded();
    const routes: [string, string, unknown?][] = [
      ["POST", "/admin/spaces", { name: "orchard" }],
      ["POST", "/admin/people", { id: "cy", name: "Cy" }],
      ["POST", "/admin/tokens", { person: "ana", spaces: ["garden"] }],
      ["GET", "/admin/tokens"],
      ["DELETE", `/admin/tokens/${s.anaId}`],
      ["GET", "/admin/nowhere"],
    ];
    const strangers = [s.ana, s.agent, null, "sec_unknown", `${ADMIN}x`, ADMIN.slice(0, -1)];
    for (const [method, path, body] of routes) {
      for (const token of strangers) {
        const answer = await s.json(method, path, token, body);
        expect({ method, path, token: token === null ? null : token.slice(0, 4), status: answer.status, code: answer.body.code }).toEqual({ method, path, token: token === null ? null : token.slice(0, 4), status: 401, code: "not_admin" });
      }
      const elsewhere = await s.send(method, path, null, body === undefined ? undefined : JSON.stringify(body), { "x-admin-token": ADMIN, cookie: `token=${ADMIN}` });
      expect(elsewhere.status).toBe(401);
      const inQuery = await s.send(method, `${path}?token=${ADMIN}`, null, body === undefined ? undefined : JSON.stringify(body));
      expect(inQuery.status).toBe(401);
    }
    expect(s.store.spaceNames()).toEqual(["garden"]);
    expect(s.store.access().people.map((p) => p.id)).toEqual(["ana", "ben"]);
    expect(s.store.access().tokens.filter((t) => t.revokedAt)).toEqual([]);
    expect((await s.json("GET", "/admin/tokens", ADMIN)).status).toBe(200);
  });
});
