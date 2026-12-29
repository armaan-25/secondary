import { describe, expect, it } from "vitest";
import { classify, type LocalEvent, LocalEventSchema, type Previous, type RouteRule, sharedEventId } from "./conversation";

const rule: RouteRule = { route: "r-000000000001", channel: "messages", mode: "with-explanations", explainWithinSeconds: 120, startAt: "2026-12-20T15:00:00.000Z", self: "ana", handles: { "ben@example.com": "ben" } };
const message = (id: string, at: string, from: "ana" | "ben" | "stranger", text: string, extra: Partial<LocalEvent> = {}): LocalEvent =>
  LocalEventSchema.parse({ v: 1, channel: "messages", account: "ana@example.com", conversation: "chat-1", id, sender: from === "ana" ? { self: true } : { handle: from === "ben" ? "ben@example.com" : "stranger@example.com" }, at, text, ...extra });

/** Runs a conversation through `classify` in order, the way an adapter does. */
function run(messages: LocalEvent[], using: RouteRule = rule) {
  let previous: Previous | null = null;
  const captured = new Map<string, string>();
  return messages.map((m) => {
    const out = classify(using, previous, m, (id) => captured.get(id));
    previous = out.previous;
    if ("shared" in out) captured.set(m.id, out.shared.id);
    return "shared" in out ? { kind: out.shared.kind, author: out.shared.author, replyTo: out.shared.replyTo, text: out.shared.text } : out.private;
  });
}

describe("classify", () => {
  it("shares a link, its explanation and a reply, attributed, and keeps the rest", () => {
    const link = sharedEventId(rule.route, "messages", "m2");
    expect(
      run([
        message("m1", "2026-12-20T14:00:00Z", "ana", "older link https://example.com/old", { links: ["https://example.com/old"] }),
        message("m2", "2026-12-20T16:00:00Z", "ana", "https://example.com/paper", { links: ["https://example.com/paper"] }),
        message("m3", "2026-12-20T16:01:00Z", "ana", "the section on tidepools is why I sent it"),
        message("m4", "2026-12-20T16:05:00Z", "ben", "dinner at 7?"),
        message("m5", "2026-12-22T09:00:00Z", "ben", "read it, the method holds up", { replyTo: "m2" }),
        message("m6", "2026-12-22T09:00:30Z", "stranger", "hi", { replyTo: "m2" }),
      ]),
    ).toEqual([
      "before_start",
      { kind: "link", author: "ana", replyTo: undefined, text: "https://example.com/paper" },
      { kind: "explanation", author: "ana", replyTo: link, text: "the section on tidepools is why I sent it" },
      "not_selected",
      { kind: "reply", author: "ben", replyTo: link, text: "read it, the method holds up" },
      "unknown_sender",
    ]);
  });

  it("leaves an ambiguous follow-up private", () => {
    const paper = { links: ["https://example.com/paper"] };
    expect(run([message("a", "2026-12-20T16:00:00Z", "ana", "x", paper), message("b", "2026-12-20T16:00:30Z", "ben", "ok"), message("c", "2026-12-20T16:01:00Z", "ana", "because of the method")])[2]).toBe("not_selected");
    expect(run([message("a", "2026-12-20T16:00:00Z", "ana", "x", paper), message("c", "2026-12-20T16:03:00Z", "ana", "too late to count")])[1]).toBe("not_selected");
    expect(run([message("a", "2026-12-20T16:00:00Z", "ana", "x", paper), message("c", "2026-12-20T16:00:10Z", "ben", "someone else's words")])[1]).toBe("not_selected");
    expect(run([message("a", "2026-12-20T16:00:00Z", "ana", "x", paper), message("c", "2026-12-20T16:00:10Z", "ana", "same person")], { ...rule, mode: "links-and-replies" })[1]).toBe("not_selected");
  });

  it("does not infer an explanation from a reply to an unrelated thread or trust inherited handles", () => {
    const link = message("a", "2026-12-20T16:00:00Z", "ana", "x", { links: ["https://example.com/guide"] });
    const reply = message("b", "2026-12-20T16:00:10Z", "ana", "private", { replyTo: "other" });
    expect(run([link, reply])[1]).toBe("not_selected");
    expect(run([{ ...link, sender: { handle: "constructor" } }])).toEqual(["unknown_sender"]);
  });

  it("scrubs secrets from what it shares, in its words and its links", () => {
    const rule2 = { ...rule, mode: "links-and-replies" as const };
    const out = classify(rule2, null, message("a", "2026-12-20T16:00:00Z", "ana", "key api_key=abc123", { links: ["https://me:pw@example.com/x?token=s3cret#part"] }), () => undefined);
    expect("shared" in out && out.shared.links).toEqual(["https://example.com/x?token=%5BREDACTED%5D"]);
    expect(JSON.stringify(out)).not.toMatch(/abc123|s3cret|me:pw|#part/);
    expect(run([message("a", "2026-12-20T16:00:00Z", "ana", "a file", { links: ["file:///Users/ana/notes.txt"] })], rule2)).toEqual(["not_selected"]);
  });

  it("gives a message the same id on both people's machines, and a different one in another route", () => {
    expect(sharedEventId("r-000000000001", "messages", "guid-1")).toBe(sharedEventId("r-000000000001", "messages", "guid-1"));
    expect(sharedEventId("r-000000000002", "messages", "guid-1")).not.toBe(sharedEventId("r-000000000001", "messages", "guid-1"));
  });

  it("refuses a row that isn't the contract", () => {
    expect(LocalEventSchema.safeParse({ v: 1, channel: "messages", account: "a", conversation: "c", id: "1", sender: { self: true }, at: "2026-12-20T16:00:00Z", route: "r-000000000001" }).success).toBe(false);
    expect(LocalEventSchema.safeParse({ v: 2, channel: "messages", account: "a", conversation: "c", id: "1", sender: { self: true }, at: "2026-12-20T16:00:00Z" }).success).toBe(false);
  });
});
