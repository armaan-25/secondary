// Onboarding: owner tokens, spaces made over /v1, one-time invites, joining, and a person's own
// tokens. Invented people in temp folders. The clock is a variable, so expiry needs no waiting.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hashToken } from "./access";
import { createApp } from "./api";
import { settle } from "./ops";
import { openStore } from "./sqlite-node";
import type { Store } from "./store";

const ADMIN = "admin-secret-for-tests-only-0123456789";
const DAY = 24 * 3_600_000;
const dirs: string[] = [];
const stores: Store[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Reply = { status: number; body: Record<string, unknown>; retryAfter: string | null };

/** An app whose caller's address is whatever the test says, and whose clock the test moves. */
function appOn(dataDir: string, time: { now: number }) {
  const store = openStore(dataDir);
  stores.push(store);
  const app = createApp(store, { adminHash: hashToken(ADMIN), version: "test", clientAddress: (c) => c.req.header("x-test-address"), clock: () => time.now });
  const call = async (method: string, path: string, token: string | null, body?: unknown, from = "192.0.2.1"): Promise<Reply> => {
    const headers: Record<string, string> = { "x-test-address": from, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) };
    const response = await app.request(path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: (await response.json()) as Record<string, unknown>, retryAfter: response.headers.get("retry-after") };
  };
  return { store, call };
}

/** Ana owns the server and "garden". Ben is a person without the owner flag. */
async function seeded() {
  const dataDir = mkdtempSync(join(tmpdir(), "onboard-"));
  dirs.push(dataDir);
  const time = { now: Date.parse("2026-12-01T12:00:00.000Z") };
  const s = appOn(dataDir, time);
  for (const name of ["garden", "attic"]) await s.call("POST", "/admin/spaces", ADMIN, { name });
  for (const [id, name] of [["ana", "Ana"], ["ben", "Ben"]]) await s.call("POST", "/admin/people", ADMIN, { id, name });
  const issue = async (input: object) => (await s.call("POST", "/admin/tokens", ADMIN, input)).body as { id: string; token: string };
  const ana = await issue({ person: "ana", spaces: ["garden"], owner: true });
  const ben = await issue({ person: "ben", spaces: ["garden"] });
  const anaAgent = await issue({ person: "ana", agent: "ana-claude", spaces: ["garden"] });
  const invite = async (spaces = ["garden"], person = { id: "cy", name: "Cy" }) => {
    const made = await s.call("POST", "/v1/invites", ana.token, { person, spaces });
    expect(made.status).toBe(200);
    return String(made.body.code);
  };
  return { ...s, dataDir, time, ana: ana.token, ben: ben.token, benId: ben.id, anaAgent: anaAgent.token, invite };
}

describe("invites and joining", () => {
  it("needs the owner flag to invite, and gives a code that expires in 24 hours", async () => {
    const s = await seeded();
    const refused = await s.call("POST", "/v1/invites", s.ben, { person: { id: "cy", name: "Cy" }, spaces: ["garden"] });
    expect(refused).toMatchObject({ status: 403, body: { code: "not_owner" } });
    const made = await s.call("POST", "/v1/invites", s.ana, { person: { id: "cy", name: "Cy" }, spaces: ["garden"] });
    expect(made.status).toBe(200);
    expect(String(made.body.code)).toMatch(/^inv_[A-Za-z0-9_-]{32}$/);
    expect(Date.parse(String(made.body.expiresAt)) - s.time.now).toBe(DAY);
    expect(JSON.stringify(s.store.access().invites)).not.toContain(String(made.body.code));
  });

  it("invites only to spaces the owner's token lists", async () => {
    const s = await seeded();
    const refused = await s.call("POST", "/v1/invites", s.ana, { person: { id: "cy", name: "Cy" }, spaces: ["garden", "attic"] });
    expect(refused).toMatchObject({ status: 403, body: { code: "not_granted" } });
  });

  it("exchanges a code once for a person token and agent tokens that work", async () => {
    const s = await seeded();
    const code = await s.invite();
    const joined = await s.call("POST", "/v1/join", null, { code, agents: ["cy-claude", "cy-codex"] });
    expect(joined).toMatchObject({ status: 200, body: { person: { id: "cy", name: "Cy" }, spaces: ["garden"] } });
    const agents = joined.body.agents as { agent: string; id: string; token: string }[];
    expect(agents.map((a) => a.agent)).toEqual(["cy-claude", "cy-codex"]);

    expect((await s.call("GET", "/v1/me", String(joined.body.token))).body).toMatchObject({ kind: "person", person: "cy", spaces: ["garden"] });
    const [first] = agents;
    expect((await s.call("GET", "/v1/me", first?.token ?? "")).body).toMatchObject({ kind: "agent", person: "cy", agent: "cy-claude" });
    expect((await s.call("POST", "/v1/spaces/garden/sources", first?.token ?? "", { url: "https://example.com/compost" })).status).toBe(200);

    const again = await s.call("POST", "/v1/join", null, { code, agents: [] });
    expect(again).toMatchObject({ status: 403, body: { code: "invalid_invite" } });
    expect(s.store.access().invites).toEqual([]);
  });

  it("refuses an expired code and a wrong one alike", async () => {
    const s = await seeded();
    const code = await s.invite();
    s.time.now += DAY;
    expect(await s.call("POST", "/v1/join", null, { code })).toMatchObject({ status: 403, body: { code: "invalid_invite" } });
    expect(await s.call("POST", "/v1/join", null, { code: "inv_not-a-real-code" })).toMatchObject({ status: 403, body: { code: "invalid_invite" } });
    expect(s.store.access().people.map((p) => p.id)).toEqual(["ana", "ben"]);
  });

  it("joins an existing person under their own name, with tokens for the invite's spaces", async () => {
    const s = await seeded();
    await s.call("POST", "/v1/spaces", s.ana, { name: "shed" });
    const code = await s.invite(["shed"], { id: "ben", name: "Somebody Else" });
    const joined = await s.call("POST", "/v1/join", null, { code });
    expect(joined.body).toMatchObject({ person: { id: "ben", name: "Ben" }, spaces: ["shed"], agents: [] });
    expect(s.store.access().people.filter((p) => p.id === "ben")).toHaveLength(1);
  });

  it("refuses more than five agents and the same agent twice", async () => {
    const s = await seeded();
    const code = await s.invite();
    expect((await s.call("POST", "/v1/join", null, { code, agents: ["a", "b", "c", "d", "e", "f"] })).status).toBe(400);
    expect((await s.call("POST", "/v1/join", null, { code, agents: ["a", "a"] })).status).toBe(400);
    expect((await s.call("POST", "/v1/join", null, { code, agents: ["a"] })).status).toBe(200);
  });

  it("gives exactly one set of tokens when one code is used at once from two servers on one folder", async () => {
    const s = await seeded();
    const code = await s.invite();
    const other = appOn(s.dataDir, s.time);
    const before = s.store.access().tokens.length;
    const replies = await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? other : s).call("POST", "/v1/join", null, { code, agents: ["cy-claude"] }, `198.51.100.${i}`)));
    expect(replies.filter((r) => r.status === 200)).toHaveLength(1);
    expect(replies.filter((r) => r.status === 403 && r.body.code === "invalid_invite")).toHaveLength(7);
    expect(s.store.access().tokens.length - before).toBe(2);
  });

  it("keeps a used invite used after a restore, through the ledger", async () => {
    const s = await seeded();
    await s.invite();
    const [invite] = s.store.access().invites;
    expect(settle(s.store, [{ op: "use_invite", id: invite?.id ?? "", at: new Date(s.time.now).toISOString() }])).toEqual({ applied: 1 });
    expect(s.store.access().invites).toEqual([]);
  });
});

describe("spaces made by an owner", () => {
  it("shares an owner rename without moving the ID, changing grants or logging previous titles", async () => {
    const s = await seeded();
    const rename = (token: string, title: string) => s.call("POST", "/v1/spaces/garden/rename", token, { title });
    for (const token of [s.ben, s.anaAgent]) expect((await rename(token, "Shared")).status).toBe(403);
    for (const title of [" ", "Two\nlines", "a".repeat(65), "spoof\u202e"]) expect((await rename(s.ana, title)).status).toBe(400);
    const before = s.store.access();
    expect((await rename(s.ana, "  Paper club  ")).body).toEqual({ name: "garden", title: "Paper club" });
    await rename(s.ana, "Paper club");
    expect(s.store.log("garden", 0, 20).changes).toMatchObject([{ actor: "person:ana", kind: "space_title", id: "garden" }]);
    expect(s.store.access()).toEqual(before);
    const reopened = appOn(s.dataDir, s.time);
    expect((await reopened.call("GET", "/v1/me", s.anaAgent)).body).toMatchObject({ spaces: ["garden"], titles: { garden: "Paper club" } });
    expect((await reopened.call("GET", "/v1/spaces/garden/all?browse=1", s.ben)).body).toMatchObject({ name: "garden", browse: { title: "Paper club" } });
    await rename(s.ana, "garden");
    expect((await s.call("GET", "/v1/me", s.ben)).body).not.toHaveProperty("titles");
    expect(JSON.stringify(s.store.log("garden", 0, 20))).not.toContain("Paper club");
  });

  it("creates a space, adds it to the owner's token, and refuses a name someone else has", async () => {
    const s = await seeded();
    expect(await s.call("POST", "/v1/spaces", s.ana, { name: "shed" })).toMatchObject({ status: 200, body: { ok: true, status: "created", name: "shed" } });
    expect((await s.call("GET", "/v1/me", s.ana)).body.spaces).toEqual(["garden", "shed"]);
    expect((await s.call("POST", "/v1/spaces/shed/sources", s.ana, { url: "https://example.com/shed" })).status).toBe(200);
    expect(await s.call("POST", "/v1/spaces", s.ana, { name: "shed" })).toMatchObject({ status: 200, body: { status: "unchanged" } });
    expect(await s.call("POST", "/v1/spaces", s.ana, { name: "attic" })).toMatchObject({ status: 409, body: { code: "space_exists" } });
    expect((await s.call("GET", "/v1/spaces/attic", s.ana)).status).toBe(403);
    expect(await s.call("POST", "/v1/spaces", s.ben, { name: "bens" })).toMatchObject({ status: 403, body: { code: "not_owner" } });
  });

  it("only takes an owner flag on a person token", async () => {
    const s = await seeded();
    expect((await s.call("POST", "/admin/tokens", ADMIN, { person: "ana", agent: "x", spaces: ["garden"], owner: true })).status).toBe(400);
  });
});

describe("a person's own tokens", () => {
  it("issues an agent token for the caller's spaces or some of them, never others", async () => {
    const s = await seeded();
    const issued = await s.call("POST", "/v1/tokens", s.ben, { agent: "ben-claude" });
    expect(issued.status).toBe(200);
    expect((await s.call("GET", "/v1/me", String(issued.body.token))).body).toMatchObject({ kind: "agent", person: "ben", agent: "ben-claude", spaces: ["garden"] });
    expect(await s.call("POST", "/v1/tokens", s.ben, { agent: "ben-claude", spaces: ["attic"] })).toMatchObject({ status: 403, body: { code: "not_granted" } });
    expect((await s.call("POST", "/v1/tokens", s.ben, { agent: "Ben Claude" })).status).toBe(400);
  });

  it("lists the caller's tokens without hashes, and nobody else's", async () => {
    const s = await seeded();
    const listed = (await s.call("GET", "/v1/tokens", s.ana)).body.tokens as Record<string, unknown>[];
    expect(listed.map((t) => [t.kind, t.agent ?? null])).toEqual([["person", null], ["agent", "ana-claude"]]);
    expect(listed.every((t) => !("hash" in t) && t.person === "ana")).toBe(true);
  });

  it("lets a person revoke their own agent's token, but not someone else's", async () => {
    const s = await seeded();
    const issued = await s.call("POST", "/v1/tokens", s.ben, { agent: "ben-claude" });
    const agentToken = String(issued.body.token);
    const anaAgentId = s.store.access().tokens.find((t) => t.agent === "ana-claude")?.id ?? "";

    expect(await s.call("DELETE", `/v1/tokens/${anaAgentId}`, s.ben)).toMatchObject({ status: 404, body: { code: "not_found" } });
    expect((await s.call("GET", "/v1/me", s.anaAgent)).status).toBe(200);
    expect(await s.call("DELETE", `/v1/tokens/${s.store.access().tokens.find((t) => t.person === "ana" && t.kind === "person")?.id ?? ""}`, s.ben)).toMatchObject({ status: 404 });

    expect(await s.call("DELETE", `/v1/tokens/${String(issued.body.id)}`, s.ben)).toMatchObject({ status: 200, body: { revoked: true } });
    expect(await s.call("GET", "/v1/me", agentToken)).toMatchObject({ status: 403, body: { code: "revoked" } });
  });

  it("refuses an agent for invites, spaces and tokens", async () => {
    const s = await seeded();
    const tries: [string, string, unknown?][] = [
      ["POST", "/v1/invites", { person: { id: "cy", name: "Cy" }, spaces: ["garden"] }],
      ["POST", "/v1/spaces", { name: "agents-own" }],
      ["POST", "/v1/tokens", { agent: "another" }],
      ["GET", "/v1/tokens"],
      ["DELETE", `/v1/tokens/${s.benId}`],
    ];
    for (const [method, path, body] of tries) expect(await s.call(method, path, s.anaAgent, body)).toMatchObject({ status: 403, body: { code: "people_only" } });
    expect(s.store.access().invites).toEqual([]);
    expect(s.store.spaceNames()).toEqual(["attic", "garden"]);
    expect(s.store.access().tokens.filter((t) => !t.revokedAt)).toHaveLength(3);
  });
});
