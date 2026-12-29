import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { chatFacts, listChats, readChat } from "./messages";
import { writeChatDb } from "./messages.fixtures";

const root = mkdtempSync(join(tmpdir(), "sec-msg-"));
const chat = { guid: "garden", handles: ["ben"], account: "ana" };
const at = "2026-12-01T12:00:00.000Z";
afterAll(() => rmSync(root, { recursive: true, force: true }));

it("reads only new messages from the chosen chat and preserves attribution, replies and dates", () => {
  const message = { chat: chat.guid, from: "ben", at, text: "old", rowid: 1, guid: "old" };
  writeChatDb(root, [chat, { guid: "elsewhere", handles: ["cy"] }], [message]);
  expect(chatFacts(root, chat.guid)).toMatchObject({ cursor: 1, account: "ana", handles: ["ben"] });
  const text = "Paper https://example.com/paper";
  writeChatDb(root, [], [
    { ...message, rowid: 2, guid: "paper", text: null, body: Buffer.from("NSString+" + String.fromCharCode(text.length) + text) },
    { ...message, rowid: 3, guid: "private", chat: "elsewhere", from: "cy" },
    { ...message, rowid: 4, guid: "reply", from: "me", thread: "paper", text: "Useful" },
    { ...message, rowid: 5, guid: "reaction", reaction: 2000 },
  ]);
  const file = join(root, "chat.db");
  const before = readFileSync(file);
  expect(listChats(root)).toMatchObject({ chats: expect.arrayContaining([expect.objectContaining({ guid: chat.guid, lastAt: at })]) });
  expect(readChat(root, chat.guid, 1, "ana", ["ben"])).toMatchObject({
    ok: true, cursor: 5, events: [
      { id: "paper", sender: { handle: "ben" }, text, links: ["https://example.com/paper"], at },
      { id: "reply", sender: { self: true }, replyTo: "paper" },
    ],
  });
  expect(readChat(root, chat.guid, 5, "ana", ["ben"])).toMatchObject({ events: [] });
  expect(readChat(root, chat.guid, 1, "ana", ["cy"])).toEqual({ ok: false, reason: "participants_changed" });
  expect(readFileSync(file).equals(before)).toBe(true);
});

it("reports a missing database without creating it", () => {
  const before = readdirSync(root);
  expect(listChats(join(root, "absent"))).toEqual({ ok: false, reason: "unreadable" });
  expect(readdirSync(root)).toEqual(before);
});
