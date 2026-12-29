// The limits on failed attempts, alone and through the API. The clock is a variable.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hashToken } from "./access";
import { createApp } from "./api";
import { AUTH_FAILURES, addressKey, JOIN_FAILURES, limiter, tokenKey } from "./limits";
import { openStore } from "./sqlite-node";
import type { Store } from "./store";

const ADMIN = "admin-secret-for-tests-only-0123456789";
const dirs: string[] = [];
const stores: Store[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("limiter", () => {
  it("blocks a key after its failures, says for how long, and lets it start again", () => {
    const time = { now: 1_000_000 };
    const limit = limiter({ failures: 3, windowMs: 60_000 }, () => time.now);
    for (let i = 0; i < 2; i += 1) limit.fail(["a"]);
    expect(limit.wait(["a"])).toBe(0);
    time.now += 10_000;
    limit.fail(["a"]);
    expect(limit.wait(["a"])).toBe(50);
    expect(limit.wait(["b"])).toBe(0);
    expect(limit.wait(["b", "a"])).toBe(50);
    time.now += 50_000;
    expect(limit.wait(["a"])).toBe(0);
    limit.fail(["a"]);
    expect(limit.wait(["a"])).toBe(0);
  });

  it("keeps at most its capacity of keys", () => {
    const limit = limiter({ failures: 1, windowMs: 60_000 }, () => 0, 2);
    limit.fail(["a"]);
    limit.fail(["b"]);
    limit.fail(["c"]);
    expect([limit.wait(["a"]), limit.wait(["b"]), limit.wait(["c"])]).toEqual([0, 60, 60]);
  });

  it("keys addresses by IPv4 address and IPv6 /64, and tokens by their first 16 characters", () => {
    expect(addressKey("203.0.113.9")).toBe("ip:203.0.113.9");
    expect(addressKey("::ffff:203.0.113.9")).toBe("ip:203.0.113.9");
    expect(addressKey("2001:db8:0:1::5")).toBe(addressKey("2001:0db8:0000:0001:ffff:1:2:3"));
    expect(addressKey("2001:db8:0:1::5")).not.toBe(addressKey("2001:db8:0:2::5"));
    expect(addressKey("::1")).toBe("ip:0:0:0:0::/64");
    expect(addressKey(undefined)).toBe("ip:unknown");
    expect(tokenKey("sec_abcdefghijklmnopqrstuvwxyz")).toBe("token:sec_abcdefghijkl");
  });
});

function server() {
  const dataDir = mkdtempSync(join(tmpdir(), "limits-"));
  dirs.push(dataDir);
  const time = { now: Date.parse("2026-12-01T12:00:00.000Z") };
  const store = openStore(dataDir);
  stores.push(store);
  const app = createApp(store, { adminHash: hashToken(ADMIN), version: "test", clientAddress: (c) => c.req.header("x-test-address"), clock: () => time.now });
  const call = async (method: string, path: string, token: string | null, from: string, body?: unknown) => {
    const headers: Record<string, string> = { "x-test-address": from, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) };
    const response = await app.request(path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: (await response.json()) as Record<string, unknown>, retryAfter: response.headers.get("retry-after") };
  };
  return { store, time, call };
}

async function seeded() {
  const s = server();
  await s.call("POST", "/admin/spaces", ADMIN, "127.0.0.1", { name: "garden" });
  await s.call("POST", "/admin/people", ADMIN, "127.0.0.1", { id: "ana", name: "Ana" });
  const ana = String((await s.call("POST", "/admin/tokens", ADMIN, "127.0.0.1", { person: "ana", spaces: ["garden"], owner: true })).body.token);
  const agent = String((await s.call("POST", "/admin/tokens", ADMIN, "127.0.0.1", { person: "ana", agent: "ana-claude", spaces: ["garden"] })).body.token);
  return { ...s, ana, agent };
}

const ATTACKER = "203.0.113.66";
const wrong = (i: number) => `sec_wrong${String(i).padStart(4, "0")}-guess-that-isnt-a-token`;

describe("failed authentication", () => {
  it("answers 429 with Retry-After after repeated failures from one address, then resets", async () => {
    const s = await seeded();
    for (let i = 0; i < AUTH_FAILURES.failures; i += 1) expect((await s.call("GET", "/v1/me", wrong(i), ATTACKER)).status).toBe(401);
    const blocked = await s.call("GET", "/v1/me", wrong(99), ATTACKER);
    expect(blocked).toMatchObject({ status: 429, body: { code: "rate_limited" } });
    expect(Number(blocked.retryAfter)).toBe(AUTH_FAILURES.windowMs / 1000);
    expect((await s.call("GET", "/v1/me", s.ana, ATTACKER)).status).toBe(429);
    expect((await s.call("POST", "/mcp", s.agent, ATTACKER, {})).status).toBe(429);
    expect((await s.call("GET", "/admin/tokens", ADMIN, ATTACKER)).status).toBe(429);

    s.time.now += AUTH_FAILURES.windowMs;
    expect((await s.call("GET", "/v1/me", s.ana, ATTACKER)).status).toBe(200);
  });

  it("never limits a good token from another address by someone else's failures", async () => {
    const s = await seeded();
    for (let i = 0; i < AUTH_FAILURES.failures * 2; i += 1) await s.call("GET", "/v1/me", wrong(i), ATTACKER);
    for (let i = 0; i < AUTH_FAILURES.failures * 2; i += 1) await s.call("GET", "/admin/tokens", wrong(i), ATTACKER);
    for (let i = 0; i < AUTH_FAILURES.failures * 2; i += 1) await s.call("POST", "/mcp", wrong(i), ATTACKER, {});
    expect((await s.call("GET", "/v1/me", s.ana, "198.51.100.7")).status).toBe(200);
    expect((await s.call("GET", "/admin/tokens", ADMIN, "198.51.100.7")).status).toBe(200);
  });

  it("limits one token tried from many addresses", async () => {
    const s = await seeded();
    const revoked = await s.call("POST", "/v1/tokens", s.ana, "127.0.0.1", { agent: "old" });
    await s.call("DELETE", `/v1/tokens/${String(revoked.body.id)}`, s.ana, "127.0.0.1");
    for (let i = 0; i < AUTH_FAILURES.failures; i += 1) expect((await s.call("GET", "/v1/me", String(revoked.body.token), `198.51.100.${i}`)).status).toBe(403);
    expect((await s.call("GET", "/v1/me", String(revoked.body.token), "198.51.100.200")).status).toBe(429);
    expect((await s.call("GET", "/v1/me", s.ana, "198.51.100.200")).status).toBe(200);
  });

  it("doesn't count a good token, or the admin token where it doesn't belong", async () => {
    const s = await seeded();
    for (let i = 0; i < AUTH_FAILURES.failures * 2; i += 1) {
      expect((await s.call("GET", "/v1/me", ADMIN, ATTACKER)).status).toBe(403);
      expect((await s.call("GET", "/v1/spaces/nowhere", s.ana, ATTACKER)).status).toBe(403);
    }
    expect((await s.call("GET", "/v1/me", s.ana, ATTACKER)).status).toBe(200);
  });
});

describe("failed joins", () => {
  it("limits wrong codes by address, and a right code from elsewhere still works", async () => {
    const s = await seeded();
    const code = String((await s.call("POST", "/v1/invites", s.ana, "127.0.0.1", { person: { id: "cy", name: "Cy" }, spaces: ["garden"] })).body.code);
    for (let i = 0; i < JOIN_FAILURES.failures; i += 1) expect((await s.call("POST", "/v1/join", null, ATTACKER, { code: `inv_guess${i}` })).status).toBe(403);
    const blocked = await s.call("POST", "/v1/join", null, ATTACKER, { code });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.retryAfter)).toBe(JOIN_FAILURES.windowMs / 1000);
    expect((await s.call("POST", "/v1/join", null, "198.51.100.7", { code })).status).toBe(200);
    s.time.now += JOIN_FAILURES.windowMs;
    expect(await s.call("POST", "/v1/join", null, ATTACKER, { code })).toMatchObject({ status: 403, body: { code: "invalid_invite" } });
  });
});
