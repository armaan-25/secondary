import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { writeChatDb } from "./messages.fixtures";
import { scanMessageRoutes } from "./scan";
import { capturePath } from "./state";
import { MAX_ATTEMPTS, openRouteStore } from "./store";

it("separates outboxes by server including the base path", () => {
  const path = (url: string) => capturePath(new URL(url), { HOME: "/example" });
  expect(path("https://example.com/a/")).toEqual(path("https://example.com/a"));
  expect(path("https://example.com/a")).not.toEqual(path("https://example.com/b"));
});

it("persists which routes are due while keeping attempts, successes and pauses distinct", () => {
  const root = mkdtempSync(join(tmpdir(), "sec-clock-"));
  const path = join(root, "capture.db");
  let store = openRouteStore(path);
  const id = "r-000000000001";
  const at = "2026-12-01T12:00:00.000Z";
  const now = Date.parse(at);
  try {
    store.add({ id, space: "garden", label: "", channel: "fieldlog", account: "ana", conversation: "reports",
      self: "ana", handles: { ben: "ben" }, mode: "links-and-replies", explainWithinSeconds: 0, startAt: at, cursor: null, participants: null });
    store.setSchedule(id, 600);
    const selected = store.syncPlan(now);
    expect(selected.has(id)).toBe(true);
    store.synced(selected, new Set(), at);
    store.close();
    store = openRouteStore(path);
    expect(store.syncPlan(now + 599_999).size).toBe(0);
    expect(store.syncPlan(now + 600_000)).toEqual(selected);
    store.synced(selected, selected, new Date(now + 600_000).toISOString());
    expect(store.status()[0]).toMatchObject({ lastSuccessAt: at, nextEligibleAt: new Date(now + 1_200_000).toISOString() });
    const lateSuccess = new Date(now + 300_000).toISOString();
    store.synced(selected, new Set(), lateSuccess);
    store.synced(selected, new Set(), at);
    expect(store.status()[0]).toMatchObject({
      lastSyncAt: new Date(now + 600_000).toISOString(),
      lastSuccessAt: lateSuccess,
      nextEligibleAt: new Date(now + 1_200_000).toISOString(),
    });
    store.setSchedule(id, 0);
    expect(store.syncPlan(now + 3_600_000).size).toBe(0);
    expect(store.syncPlan(now, id)).toEqual(selected);
    store.suspend(id);
    expect(store.syncPlan(now, id).size).toBe(0);
    expect(store.status()[0]?.nextEligibleAt).toBeNull();
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("limits each route independently and charges retries only to attempted events", () => {
  const store = openRouteStore(":memory:");
  const at = "2026-12-01T12:00:00.000Z";
  const first = "r-000000000001";
  const second = "r-000000000002";
  try {
    for (const id of [first, second]) {
      store.add({ id, space: "garden", label: "", channel: "messages", account: "ana", conversation: id,
        self: "ana", handles: { ben: "ben" }, mode: "links-and-replies", explainWithinSeconds: 0,
        startAt: at, cursor: "0", participants: ["ben"] });
    }
    for (const id of [second, first]) {
      store.capture(id, Array.from({ length: 3 }, (_, i) => ({
        v: 1 as const, channel: "messages", account: "ana", conversation: id, id: String(i),
        sender: { handle: "ben" }, at, text: "paper", links: [`https://example.com/${i}`], revision: 0,
      })), "3");
    }
    const batches = store.pending(2);
    expect(batches.map(b => [b.route, b.events.length])).toEqual([[second, 2], [first, 2]]);
    expect(store.pending(2, new Set([second]))).toEqual([batches[1]]);
    for (let i = 0; i < MAX_ATTEMPTS; i++) store.failed(second, "connection", true, batches[0]!.events);
    expect(store.status()).toMatchObject([{ pending: 3, failed: 0 }, { pending: 1, failed: 2 }]);
    expect(store.pending(2)[0]?.events).toMatchObject([{ links: ["https://example.com/2"] }]);
  } finally {
    store.close();
  }
});

it("keeps an edited explanation queued through late receipts, retries and a manual pause", () => {
  const store = openRouteStore(":memory:");
  const id = "r-000000000001";
  const at = "2026-12-01T12:00:00.000Z";
  const row = { v: 1 as const, channel: "fieldlog", account: "ana", conversation: "garden", sender: { handle: "b" }, at, revision: 0 };
  const why = { ...row, id: "why", text: "early", links: [] };
  try {
    store.add({ id, space: "garden", label: "", channel: row.channel, account: row.account, conversation: row.conversation,
      self: "ana", handles: { b: "ben" }, mode: "with-explanations", explainWithinSeconds: 120, startAt: at, cursor: null, participants: null });
    store.capture(id, [{ ...row, id: "paper", links: ["https://example.com/soil"], text: "soil" }, why, { ...why, id: "aside" }], null);
    const before = store.pending()[0]!.events;
    const edit = { ...why, text: "corrected", revision: 2 };
    expect(store.capture(id, [edit, { ...why, revision: 1 }, { ...edit, id: "aside" }], null).shared).toBe(1);
    expect(store.capture(id, [{ ...edit, revision: 3, links: ["https://example.com/private"] }], null).shared).toBe(0);
    expect(store.ack(id, before.map(event => ({ id: event.id, status: "accepted" })), at, before).delivered).toBe(1);
    for (let j = 0; j < MAX_ATTEMPTS; j++) store.failed(id, "connection", true, before);
    expect(store.suspend(id)).toBe(true);
    expect(store.pending()).toEqual([]);
    expect(store.status()).toMatchObject([{ pending: 1, state: "paused" }]);
    expect(store.resume(id, at, null)).toBe(true);
    const after = store.pending()[0]!.events;
    expect(after).toMatchObject([{ id: before[1]!.id, replyTo: before[0]!.id, kind: "explanation", text: "corrected", revision: 2 }]);
    store.ack(id, [{ id: after[0]!.id, status: "updated" }], at, after);
    expect(store.pending()).toEqual([]);
    store.pause(id);
    expect(store.resume(id, at, null)).toBe(false);
    store.stop(id);
    expect(store.resume(id, at, null)).toBe(false);
  } finally { store.close(); }
});

it("queues a content-free deletion and rejects an altered sender, a stale receipt and a replay", () => {
  const store = openRouteStore(":memory:");
  const id = "r-000000000001";
  const at = "2026-12-01T12:00:00.000Z";
  const row = { v: 1 as const, channel: "fieldlog", account: "ana", conversation: "garden", id: "one",
    sender: { handle: "b" }, at, text: "grafting", links: ["https://example.com/soil"], revision: 0 };
  try {
    store.add({ id, space: "garden", label: "", channel: row.channel, account: row.account, conversation: row.conversation,
      self: "ana", handles: { b: "ben" }, mode: "links-and-replies", explainWithinSeconds: 120, startAt: at, cursor: null, participants: null });
    store.capture(id, [{ ...row, thread: "raw-topic", attachments: [{ kind: "image", bytes: 300 }] }], null);
    const before = store.pending()[0]!.events;
    expect(before[0]).toMatchObject({ thread: expect.stringMatching(/^e-[0-9a-f]{24}$/), attachments: [{ kind: "image", bytes: 300 }] });
    const deleted = { ...row, text: "", links: [], revision: 1, deleted: true };
    expect(store.capture(id, [{ ...deleted, sender: { self: true } }], null).shared).toBe(0);
    expect(store.capture(id, [deleted, deleted, { ...row, revision: 2 }], null).shared).toBe(1);
    store.ack(id, [{ id: before[0]!.id, status: "accepted" }], at, before);
    const pending = store.pending()[0]!.events;
    expect(pending).toEqual([{ v: 1, kind: "delete", id: before[0]!.id, route: id, author: "ben", text: "", links: [], revision: 1, at }]);
    const early = { ...deleted, id: "two" };
    expect(store.capture(id, [early, { ...row, id: "two" }], null).shared).toBe(0);
  } finally { store.close(); }
});

it("restarts with the cursor and outbox together, holds for consent and pauses on a changed audience", () => {
  const root = mkdtempSync(join(tmpdir(), "sec-route-"));
  const path = join(root, "capture.db");
  let store = openRouteStore(path);
  try {
    const chat = { guid: "papers", handles: ["ben"], account: "ana" };
    const id = "r-000000000001";
    const at = "2026-12-01T12:00:00.000Z";
    store.add({ id, space: "garden", label: "", channel: "messages", account: "ana", conversation: "papers",
      self: "ana", handles: { ben: "ben" }, mode: "with-explanations", explainWithinSeconds: 120,
      startAt: "2026-11-01T12:00:00.000Z", cursor: "0", participants: ["ben"] });
    writeChatDb(root, [chat], [
      { rowid: 1, guid: "a", chat: "papers", from: "ben", at, text: "https://example.com/paper" },
      { rowid: 2, guid: "b", chat: "papers", from: "ben", at, text: "Why it matters" },
      { rowid: 3, guid: "c", chat: "papers", from: "me", at, text: "Related", thread: "a" },
      { rowid: 4, guid: "d", chat: "papers", from: "me", at, text: "Private" },
    ]);
    expect(scanMessageRoutes(store, root, at)).toMatchObject([{ shared: 3, kept: 1 }]);
    store.close();
    store = openRouteStore(path);
    expect(scanMessageRoutes(store, root, at)).toMatchObject([{ shared: 0, kept: 0 }]);
    const events = store.pending()[0]!.events;
    expect(events.map(e => [e.kind, e.author])).toEqual([["link","ben"], ["explanation","ben"], ["reply","ana"]]);
    expect(events[2]!.replyTo).toEqual(events[0]!.id);
    store.ack(id, events.map(e => ({ id: e.id, status: "held", code: "waiting_for_consent" })), at, events);
    expect(store.pending()[0]!.events).toEqual(events);
    store.ack(id, events.map(e => ({ id: e.id, status: "accepted" })), at, events);
    expect(store.pending()).toEqual([]);
    writeChatDb(root, [{ ...chat, handles: ["ben", "cy"] }], []);
    expect(scanMessageRoutes(store, root, at)).toMatchObject([{ status: "participants_changed" }]);
    expect(store.status()).toMatchObject([{ state: "participants_changed", delivered: 3 }]);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
