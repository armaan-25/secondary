import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createApp } from "../../../../apps/server/src/api";
import { hashToken } from "../../../../apps/server/src/access";
import { openStore } from "../../../../apps/server/src/sqlite-node";
import { createRoute, pullRoute } from "../commands/routes";
import { privatePage, readProvider, type Scope } from "../producer";
import { spaceRequest } from "../space-client";
import { pullPersonal } from "./personal";
import { openCapture } from "./state";

const slack = { channel: "slack", account: "T1:U1", conversation: "D1", peer: "U2" } as const;
const gmail = { channel: "gmail", account: "ana@example.com", conversation: "abc", peer: "ben@example.com" } as const;
const env = { SECONDARY_SLACK_USER_TOKEN: "invented-slack", SECONDARY_GMAIL_ACCESS_TOKEN: "invented-mail" };
const link = "https://example.org/quadrats";
const ts = (at: number) => (at / 1000).toFixed(6);
const me = { ok: true, team_id: "T1", user_id: "U1" };
const dm = { ok: true, channel: { id: "D1", is_im: true, user: "U2" } };
const profile = { emailAddress: gmail.account };
const encoded = (text: string) => Buffer.from(text).toString("base64url");

function mail(id: string, at: number, from: string, text: string, extra: Record<string, string> = {}) {
  return { id, threadId: "abc", internalDate: String(at), labelIds: ["INBOX"],
    payload: { mimeType: "multipart/mixed", headers: Object.entries({
      From: from, To: from === gmail.peer ? gmail.account : gmail.peer, "Message-ID": `<${id}>`, ...extra,
    }).map(([name, value]) => ({ name, value })), parts: [
      { mimeType: "text/plain", filename: "attachment", body: { data: encoded("https://example.org/attachment") } },
      { mimeType: "text/plain", body: { data: encoded(text) } },
    ] } };
}

function fixture(...answers: unknown[]) {
  const calls: URL[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    expect(input).toBeInstanceOf(URL);
    const url = input as URL;
    calls.push(url);
    expect(["https://slack.com", "https://gmail.googleapis.com", "https://oauth2.googleapis.com"]).toContain(url.origin);
    expect(init?.redirect).toBe("error");
    expect(url.href).not.toContain("invented-");
    if (url.hostname === "oauth2.googleapis.com") {
      expect(init?.method).toBe("POST");
      expect((init?.body as URLSearchParams).get("refresh_token")).toBe("invented-refresh");
    } else expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + (url.hostname === "slack.com" ? "invented-slack" : "invented-mail"));
    const reply = answers.shift();
    expect(reply, url.pathname).toBeDefined();
    return reply instanceof Response ? reply : Response.json(reply);
  };
  return { fetcher, calls };
}

function exchange(scope: Scope) {
  const { since } = scope;
  if (scope.channel === "slack") {
    const root = { ts: ts(since + 1), user: "U2", text: `Read <${link}|paper>`, reply_count: 1 };
    return fixture(me, dm, { ok: true, messages: [root], has_more: true, response_metadata: { next_cursor: "next" } },
      { ok: true, messages: [{ ts: ts(since - 1), user: "U2", text: "https://example.org/before" }] },
      { ok: true, messages: [root, { ts: ts(since + 2), user: "U1", text: "Use the appendix", thread_ts: root.ts }] });
  }
  const root = mail("a", since + 1, gmail.peer, "Read " + link);
  const reply = mail("b", since + 2, gmail.account, "Use the appendix\nOn Tuesday Ben wrote:\n> https://example.org/quoted", { "In-Reply-To": "<a>" });
  return fixture(profile, { id: "abc", messages: [mail("old", since - 1, gmail.peer, "before"), reply, root] }, root, reply);
}

const cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.splice(0).forEach(close => close());
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function server() {
  const dir = mkdtempSync(join(tmpdir(), "secondary-native-"));
  vi.stubEnv("SECONDARY_CONFIG", join(dir, "config.json"));
  vi.stubEnv("SECONDARY_MESSAGES_DIR", dir);
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  vi.stubEnv("SECONDARY_GMAIL_REFRESH_TOKEN", undefined);
  const store = openStore(dir);
  cleanup.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const admin = "invented-admin-for-native-test-abcdefgh";
  const app = createApp(store, { adminHash: hashToken(admin), version: "test" });
  const url = new URL("http://127.0.0.1:1");
  vi.stubGlobal("fetch", (input: URL, init: RequestInit) => {
    expect(new URL(input).origin).toBe(url.origin);
    return app.request(input.href, init);
  });
  const setup = async (path: string, body: object) => {
    const res = await app.request("/admin/" + path, { method: "POST", headers: { authorization: "Bearer " + admin, "content-type": "application/json" }, body: JSON.stringify(body) });
    expect(res.ok).toBe(true);
    return res.json();
  };
  await setup("spaces", { name: "garden" });
  const login = async (person: string) => {
    await setup("people", { id: person, name: person });
    return { token: (await setup("tokens", { person, owner: person === "ana", spaces: ["garden"] })).token, url };
  };
  return { store, ana: await login("ana"), ben: await login("ben"), login };
}

it.each([slack, gmail])("delivers one consented $channel exchange with attribution and no history, even after a retry", async scope => {
  const { ana, ben, store } = await server();
  const { id } = await createRoute(ana, "garden", { ...scope, with: "ben", handle: [scope.peer + "=ben"] });
  const read = vi.fn(async (request: Scope) => {
    const { calls, fetcher } = exchange(request);
    const events = await readProvider(request, env, fetcher);
    if (scope.channel === "slack") {
      expect(calls[3]!.searchParams.get("cursor")).toBe("next");
      expect(calls[4]!.pathname).toBe("/api/conversations.replies");
    } else expect(calls.map(call => call.pathname.split("/").at(-1))).toEqual(request.seen?.length ? ["profile", "abc"] : ["profile", "abc", "a", "b"]);
    return events;
  });
  await expect(pullRoute(ana, "garden", id, true, read)).rejects.toThrow("consent");
  await spaceRequest(ben, "POST", `v1/spaces/garden/routes/${id}/consent`, { version: 1 });
  expect(await pullRoute(ana, "garden", id, false, read)).toMatchObject({ preview: true });
  expect(read).not.toHaveBeenCalled();
  expect(await pullRoute(ana, "garden", id, true, read)).toMatchObject({ delivered: 2, failures: [] });
  expect(await pullRoute(ana, "garden", id, true, read)).toMatchObject({ delivered: 0 });
  const result = store.space("garden")!;
  expect(result.sources.map(row => row.url)).toEqual([link]);
  expect(result.occurrences).toEqual(expect.arrayContaining([
    expect.objectContaining({ author: "ben", kind: "link" }),
    expect.objectContaining({ author: "ana", kind: "reply", text: "Use the appendix" }),
  ]));
  expect(JSON.stringify(result)).not.toMatch(/example\.com|attachment|before|quoted|invented-/);
});

it("rechecks membership after the provider responds, before queuing anything", async () => {
  const { ana, ben, login } = await server();
  const { id } = await createRoute(ana, "garden", { ...slack, with: "ben", handle: ["U2=ben"] });
  await spaceRequest(ben, "POST", `v1/spaces/garden/routes/${id}/consent`, { version: 1 });
  await expect(pullRoute(ana, "garden", id, true, async scope => {
    const events = await readProvider(scope, env, exchange(scope).fetcher);
    await login("cy");
    return events;
  })).rejects.toThrow("consent");
  const db = openCapture(ana.url)!;
  try { expect(db.pending()).toEqual([]); } finally { db.close(); }
});

it("rejects a wrong account, group, incomplete page and unexpected sender", async () => {
  const scope = { ...slack, since: 0 };
  await expect(readProvider(scope, env, fixture({ ...me, team_id: "T2" }).fetcher)).rejects.toThrow("wrong_account");
  await expect(readProvider(scope, env, fixture(me, { ok: true, channel: { id: "D1", is_im: false } }).fetcher)).rejects.toThrow("participants_changed");
  await expect(readProvider(scope, env, fixture(me, dm, { ok: true, has_more: true, messages: [] }).fetcher)).rejects.toThrow("incomplete_page");
  await expect(readProvider(scope, env, fixture(me, dm, { ok: true, messages: [{ ts: ts(10), user: "U3" }] }).fetcher)).rejects.toThrow("participants_changed");
  await expect(readProvider(scope, env, fixture(new Response(null, { status: 429 })).fetcher)).rejects.toThrow("rate_limited");
});

it("checks all Gmail envelope metadata before requesting any body and skips seen mail", async () => {
  const a = mail("a", 10, gmail.peer, link);
  const b = mail("b", 20, gmail.peer, "text", { Cc: "cy@example.com" });
  const scope = { ...gmail, since: 0 };
  const { fetcher, calls } = fixture(profile, { id: "abc", messages: [a, b] });
  await expect(readProvider(scope, env, fetcher)).rejects.toThrow("participants_changed");
  expect(calls).toHaveLength(2);
  const refreshed = { SECONDARY_GMAIL_CLIENT_ID: "invented-client", SECONDARY_GMAIL_CLIENT_SECRET: "invented-secret", SECONDARY_GMAIL_REFRESH_TOKEN: "invented-refresh" };
  const good = fixture({ access_token: "invented-mail" }, profile, { id: "abc", messages: [a] });
  expect(await readProvider({ ...scope, seen: ["a"] }, refreshed, good.fetcher)).toEqual([]);
  expect(good.calls).toHaveLength(3);
});

it("pins the Gmail account, filters by activation before requesting a body and keeps the cutoff on restart", async () => {
  const { ana, store } = await server();
  const input = { source: "gmail", private: "incoming", fromNow: true };
  const preview = await pullPersonal(ana, input);
  expect(preview).toMatchObject({ history: "since first activation", preview: true });
  const old = mail("old", Date.now() - 1000, gmail.peer, "https://example.org/earlier");
  const fresh = mail("new", Date.now() + 60_000, gmail.peer, link);
  const responses = fixture(profile, profile, { messages: [{ id: old.id }, { id: fresh.id }] }, profile, old, fresh, fresh,
    profile, profile, { messages: [] });
  const starts = new Set<number>();
  const read: Parameters<typeof pullPersonal>[2] = async request => {
    if (!request.identify) {
      expect(request.account).toBe(gmail.account);
      expect(request.since).toBeGreaterThan(Number(old.internalDate));
      starts.add(request.since!);
    }
    return { items: [], threads: [], ...await privatePage(request, env, responses.fetcher) };
  };
  for (const saved of [1, 0]) expect(await pullPersonal(ana, { ...input, apply: true }, read)).toMatchObject({ saved });
  expect(starts.size).toBe(1);
  expect(responses.calls.filter(url => url.searchParams.get("format") === "full").map(url => url.pathname.split("/").at(-1))).toEqual(["new"]);
  expect(responses.calls[2]!.searchParams.get("q")).toBe("after:" + Math.floor([...starts][0]! / 1000));
  expect(store.space("incoming")!.sources.map(s => s.url)).toEqual([link]);
});

it("walks joined Slack channels using one human account, skipping DMs, archived channels and old messages", async () => {
  const { ana, store } = await server();
  const input = { source: "slack", all: true, private: "incoming", apply: true };
  await expect(pullPersonal(ana, input)).rejects.toThrow("--from-now");
  const user = { ok: true, channels: [{ id: "D1", is_im: true }, { id: "G2", is_mpim: true }, { id: "C2", is_archived: true },
    { id: "C3", is_member: false }, { id: "C1" }], response_metadata: { next_cursor: "more" } };
  const info = (id: string) => ({ ok: true, channel: { id, is_member: true, is_channel: true } });
  const time = Date.now();
  const page = (id: string) => ({ ok: true, messages: [
    { ts: ts(time - 1000), user: "U2", text: "https://example.org/old", reply_count: 1 },
    { ts: ts(time + 60_000), user: "U2", text: link + "/" + id },
  ] });
  const responses = fixture(me, me, user, me, info("C1"), page("a"), me, { ok: true, channels: [{ id: "G1" }] }, me, info("G1"), page("b"));
  const read: Parameters<typeof pullPersonal>[2] = async req => ({ items: [], threads: [], ...await privatePage(req, env, responses.fetcher) });
  expect(await pullPersonal(ana, { ...input, fromNow: true }, read)).toMatchObject({ saved: 2 });
  const history = responses.calls.filter(url => url.pathname.endsWith(".history"));
  expect(history.map(url => url.searchParams.get("channel"))).toEqual(["C1", "G1"]);
  expect(history.every(url => Number(url.searchParams.get("oldest")) >= time / 1000)).toBe(true);
  expect(responses.calls.filter(url => url.pathname.endsWith("users.conversations")).map(url => url.searchParams.get("cursor"))).toEqual([null, "more"]);
  expect(store.space("incoming")!.sources).toHaveLength(2);
  const scope = { ...slack, private: true as const, conversation: "joined" };
  await expect(privatePage(scope, env, fixture({ ...me, bot_id: "B1" }).fetcher)).rejects.toThrow("wrong_account");
});

it.each(["gmail", "slack"])("imports %s links across pages into a dedicated space, without sharing text or expanding access", async source => {
  const { ana, store } = await server();
  const input = { source, private: "incoming", account: source === "gmail" ? gmail.account : slack.account,
    ...(source === "slack" ? { channel: "C1" } : {}), domain: "example.org" };
  const text = `private words ${link} https://example.com/outside https://example.org/login?code=private`;
  const info = { ok: true, channel: { id: "C1", is_member: true, is_channel: true } };
  const messages = [{ user: "U3", ts: ts(1000), text, reply_count: 1, latest_reply: ts(2000) }];
  const first = { ok: true, messages, response_metadata: { next_cursor: "next" } };
  const replies = { ok: true, messages: [...messages, { user: "U2", ts: ts(2000), thread_ts: ts(1000), text: "https://example.org/reply" }] };
  const inbox = { messages: [{ id: "a" }, { id: "b" }], nextPageToken: "next" };
  const archived = { ...mail("b", 1, "cy@example.com", "https://example.org/archived"), labelIds: [] };
  const responses = source === "gmail" ? fixture(profile, inbox, profile, mail("a", 1, "cy@example.com", text), archived,
    profile, {}, profile, { messages: [{ id: "a" }] }) : fixture(me, info, first, me, info, replies, me, info, { ok: true, messages: [] },
    me, info, { ok: true, messages: [messages[0]] });
  const read: Parameters<typeof pullPersonal>[2] = async req => ({
    items: [], threads: [], ...await privatePage(req, env, responses.fetcher),
  });
  expect(await pullPersonal(ana, input, read)).toMatchObject({ create: true, preview: true });
  expect(responses.calls).toHaveLength(0);
  expect(await pullPersonal(ana, { ...input, apply: true }, read)).toMatchObject({ saved: source === "gmail" ? 1 : 2 });
  expect(await pullPersonal(ana, { ...input, apply: true }, read)).toMatchObject({ saved: 0, processed: 0 });
  expect(responses.calls.some(call => call.searchParams.get(source === "gmail" ? "pageToken" : "cursor") === "next")).toBe(true);
  if (source === "gmail") expect(responses.calls[1]!.searchParams.get("labelIds")).toBe("INBOX");
  const personal = store.space("incoming")!;
  expect(personal.sources.map(row => row.url)).toContain(link);
  expect(JSON.stringify(personal)).not.toMatch(/outside|attachment|archived|private words|login|@example/);
  expect(store.space("garden")!.sources).toEqual([]);
  await expect(spaceRequest(ana, "POST", "v1/invites", { person: { id: "cy", name: "Cy" }, spaces: ["garden", "incoming"] })).rejects.toThrow("Private capture");
  expect(store.access().invites).toHaveLength(0);
});
