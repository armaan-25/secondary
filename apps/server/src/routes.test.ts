import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type SharedEvent, sharedEventId } from "@secondary/knowledge";
import { afterEach, describe, expect, it } from "vitest";
import { hashToken } from "./access";
import { createApp } from "./api";
import { projects } from "./projects";
import { openStore } from "./sqlite-node";
import { SCHEMA_VERSION } from "./store";

const ADMIN = "admin-secret-for-tests-only-0123456789";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function server(dataDir = mkdtempSync(join(tmpdir(), "routes-")), config?: string) {
  if (!dirs.includes(dataDir)) dirs.push(dataDir);
  const store = openStore(dataDir, { projects: config ? projects(config) : undefined });
  const app = createApp(store, { adminHash: hashToken(ADMIN), version: "test" });
  const call = async (method: string, path: string, token: string, body?: unknown) => {
    const response = await app.request(path, { method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  return { store, dataDir, call };
}

/** Ana and Ben share "garden", Ben's agent reads it, and Ana has started a route with Ben. */
async function seeded(mode: "links-and-replies" | "with-explanations" = "with-explanations", config?: string) {
  const s = server(undefined, config);
  await s.call("POST", "/admin/spaces", ADMIN, { name: "garden" });
  for (const [id, name] of [["ana", "Ana"], ["ben", "Ben"], ["cy", "Cy"]]) await s.call("POST", "/admin/people", ADMIN, { id, name });
  const issue = async (input: object) => ((await s.call("POST", "/admin/tokens", ADMIN, input)).body as { token: string }).token;
  const ana = await issue({ person: "ana", spaces: ["garden"] });
  const ben = await issue({ person: "ben", spaces: ["garden"] });
  const agent = await issue({ person: "ben", agent: "ben-claude", spaces: ["garden"] });
  const created = await s.call("POST", "/v1/spaces/garden/routes", ana, { with: "ben", channel: "messages", label: "Ana and Ben", mode });
  const route = (created.body.route as { id: string }).id;
  const deliver = async (events: SharedEvent[], token = ana) => s.call("POST", `/v1/spaces/garden/routes/${route}/events`, token, { events });
  const consent = async (token: string, version = 1) => s.call("POST", `/v1/spaces/garden/routes/${route}/consent`, token, { version });
  return { ...s, ana, ben, agent, issue, route, created, deliver, consent };
}

const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
function event(route: string, local: string, fields: Partial<SharedEvent> & Pick<SharedEvent, "kind" | "author">): SharedEvent {
  return { v: 1, id: sharedEventId(route, "messages", local), route, at: at(1), text: "", links: [], revision: 0, ...fields };
}
const statuses = (body: Record<string, unknown>) => (body.receipts as { status: string; code?: string }[]).map((r) => r.code ?? r.status);

describe("routes", () => {
  it("accepts unordered v1 batches only on one consented publisher route and holds missing parents for retry", async () => {
    const s = await seeded();
    const send = (events: unknown[], token = s.ana) => s.call("POST", "/v1/spaces/garden/events", token, { events });
    const paper = event(s.route, "paper", { author: "ben", kind: "link", links: ["https://example.com/graft"], text: "Earlier" });
    const why = event(s.route, "why", { author: "ben", kind: "explanation", replyTo: paper.id, text: "Grafting advice" });
    const reply = event(s.route, "reply", { author: "ana", kind: "reply", replyTo: why.id, text: "Try in spring" });
    expect(statuses((await send([paper])).body)).toEqual(["waiting_for_consent"]);
    await s.consent(s.ben);
    expect((await send([paper], s.ben)).body.code).toBe("not_publisher");
    expect((await send([paper], s.agent)).body.code).toBe("people_route");
    expect((await send([{ ...paper, v: 2 }])).status).toBe(400);
    expect((await send([{ ...paper, account: "raw" }])).status).toBe(400);
    expect((await send([paper, { ...why, route: "r-000000000000" }])).body.code).toBe("mixed_routes");
    expect((await send([why])).body.receipts).toMatchObject([{ status: "held", code: "unknown_target" }]);
    expect(statuses((await send([{ ...why, replyTo: reply.id }, reply])).body)).toEqual(["reply_cycle", "reply_cycle"]);
    const batch = [reply, why, { ...paper, text: "Latest", revision: 2 }, paper];
    expect(statuses((await send(batch)).body)).toEqual(["accepted", "accepted", "accepted", "duplicate"]);
    expect(statuses((await send(batch)).body)).toEqual(["duplicate", "duplicate", "duplicate", "duplicate"]);
    const read = await s.call("GET", "/v1/spaces/garden/search?q=grafting", s.agent);
    expect(JSON.stringify(read.body)).toContain("Latest");
    expect(JSON.stringify(read.body)).not.toContain("Earlier");
    await s.call("DELETE", "/v1/spaces/garden/messages/" + why.id, s.ben);
    expect(statuses((await send([why])).body)).toEqual(["withdrawn"]);
    s.store.close();
  });

  it("previews without writing, waits for both people, then shares a link, its explanation and a reply", async () => {
    const s = await seeded();
    const preview = await s.call("POST", "/v1/spaces/garden/routes/preview", s.ana, { with: "ben", channel: "messages" });
    expect(preview.body).toMatchObject({ participants: ["ana", "ben"], audience: ["ana", "ben"], publisher: "ana" });
    expect((await s.call("GET", "/v1/spaces/garden/routes", s.ana)).body.routes).toHaveLength(1);
    expect(s.created.body.route).toMatchObject({ status: "waiting_for_consent", version: 1 });

    const link = event(s.route, "m1", { kind: "link", author: "ana", text: "https://example.com/tidepools", links: ["https://example.com/tidepools"] });
    expect(statuses((await s.deliver([link])).body)).toEqual(["waiting_for_consent"]);
    expect((await s.consent(s.ben)).body.route).toMatchObject({ status: "active" });

    const explanation = event(s.route, "m2", { kind: "explanation", author: "ana", text: "sent it for the intertidal sampling method", replyTo: link.id, at: at(2) });
    const reply = event(s.route, "m3", { kind: "reply", author: "ben", text: "the method holds up, we should copy it", replyTo: link.id, at: at(60 * 24) });
    expect(statuses((await s.deliver([link, explanation, reply])).body)).toEqual(["accepted", "accepted", "accepted"]);

    const found = await s.call("GET", "/v1/spaces/garden/search?q=intertidal", s.agent);
    const sources = found.body.sources as { url: string; addedBy: unknown; exchange: { kind: string; author: string; text: string }[] }[];
    expect(sources.map((x) => x.url)).toEqual(["https://example.com/tidepools"]);
    expect(sources[0]?.addedBy).toEqual({ kind: "person", id: "ana" });
    expect(sources[0]?.exchange.map((m) => [m.kind, m.author])).toEqual([["link", "ana"], ["explanation", "ana"], ["reply", "ben"]]);

    const context = await s.call("POST", "/v1/spaces/garden/context", s.agent, { task: "which sampling method should we copy", budget: 2_000 });
    const text = (context.body.included as { text: string }[]).map((i) => i.text).join("\n");
    expect(text).toContain(`message ${reply.id} (reply to ${link.id}) from ben`);
    expect(text).toContain("intertidal sampling method");
  });

  it("lists current readers only in the person’s Browse snapshot, once per person", async () => {
    const s = await seeded();
    const snapshot = async () => (await s.call("GET", "/v1/spaces/garden/all?browse=1", s.ana)).body.browse;
    expect(await snapshot()).toMatchObject({ people: 2, members: ["ana", "ben"] });
    const issued = await s.call("POST", "/admin/tokens", ADMIN, { person: "cy", spaces: ["garden"] });
    expect(await snapshot()).toMatchObject({ people: 3, members: ["ana", "ben", "cy"] });
    await s.call("DELETE", "/admin/tokens/" + issued.body.id, ADMIN);
    expect(await snapshot()).toMatchObject({ people: 2, members: ["ana", "ben"] });
    expect((await s.call("GET", "/v1/spaces/garden/all?browse=1", s.agent)).body).not.toHaveProperty("browse");
    s.store.close();
  });

  it("infers one project only from visible material and forgets an edited or unsent clue", async () => {
    const s = await seeded("with-explanations", JSON.stringify({ garden: { Coast: ["blue bay", "shared"], Grove: ["shared"] }, elsewhere: { Secret: ["tides"] } }));
    const link = event(s.route, "a", { kind: "link", author: "ana", text: "tides coastline https://example.com/grove", links: ["https://example.com/grove"] });
    const note = event(s.route, "b", { kind: "explanation", author: "ana", text: "Blue Bay", replyTo: link.id });
    const found = async () => (await s.call("GET", "/v1/spaces/garden/search?q=tides", s.agent)).body.sources as { project?: string }[];
    const browse = async (token = s.ben) => (await s.call("GET", "/v1/spaces/garden/all?limit=1&browse=1", token)).body;
    await s.deliver([link, note]);
    expect(await found()).toEqual([]);
    await s.consent(s.ben);
    await s.deliver([link]);
    expect((await found())[0]).not.toHaveProperty("project");
    await s.deliver([note]);
    expect(await found()).toMatchObject([{ project: "Coast" }]);
    expect(await browse()).toMatchObject({
      browse: { people: 2, owner: false, projects: true, memory: "balanced" },
      sources: [{ project: "Coast", exchange: [{ route: s.route }, { route: s.route }] }],
    });
    expect(await browse(s.agent)).not.toHaveProperty("browse");
    expect((await s.call("GET", "/v1/spaces/garden/all", s.ben)).body).not.toHaveProperty("browse");
    expect(JSON.stringify((await s.call("POST", "/v1/spaces/garden/context", s.agent, { task: "tides", budget: 1000 })).body)).toContain("inferred project: Coast");
    for (const [revision, text] of ["shared", "Grove and Coast", "blue bayou", "Grove"].entries()) {
      expect(statuses((await s.deliver([{ ...note, revision: revision + 1, text }])).body)).toEqual(["updated"]);
      expect((await found())[0]?.project).toBe(text === "Grove" ? "Grove" : undefined);
      expect(((await browse()).sources as { project?: string }[])[0]?.project).toBe(text === "Grove" ? "Grove" : undefined);
    }
    await s.call("DELETE", `/v1/spaces/garden/messages/${note.id}`, s.ana);
    expect((await found())[0]).not.toHaveProperty("project");
    expect((await browse()).sources).toEqual([expect.not.objectContaining({ project: expect.anything() })]);
    expect(statuses((await s.deliver([note])).body)).toEqual(["withdrawn"]);
    expect(s.store.space("garden")?.sources[0]).not.toHaveProperty("project");
    s.store.close();
  });

  it("refuses an agent, a non-publisher and anything sent before the route was on", async () => {
    const s = await seeded();
    expect((await s.call("POST", "/v1/spaces/garden/routes", s.agent, { with: "ana", channel: "messages" })).body.code).toBe("people_route");
    expect((await s.call("POST", `/v1/spaces/garden/routes/${s.route}/consent`, s.agent, { version: 1 })).status).toBe(403);
    await s.consent(s.ben);
    const early = event(s.route, "old", { kind: "link", author: "ana", links: ["https://example.com/old"], at: at(-10) });
    expect(statuses((await s.deliver([early])).body)).toEqual(["before_start"]);
    expect((await s.deliver([event(s.route, "x", { kind: "link", author: "ben", links: ["https://example.com/x"] })], s.ben)).body.code).toBe("not_publisher");
    expect((await s.deliver([event(s.route, "x", { kind: "link", author: "ben", links: ["https://example.com/x"] })], s.agent)).body.code).toBe("people_route");
    expect((await s.call("POST", "/v1/spaces/garden/routes", s.ana, { with: "cy", channel: "messages" })).body.code).toBe("not_in_space");
  });

  it("delivers each message once: a resend, a second machine and a repeated link with new words", async () => {
    const s = await seeded("links-and-replies");
    await s.consent(s.ben);
    const first = event(s.route, "guid-1", { kind: "link", author: "ana", text: "worth a read https://example.com/paper", links: ["https://example.com/paper"], at: at(1) });
    const again = event(s.route, "guid-2", { kind: "link", author: "ben", text: "this one again, the appendix is the good part", links: ["http://EXAMPLE.com/paper/"], at: at(2) });
    expect(statuses((await s.deliver([first])).body)).toEqual(["accepted"]);
    expect(statuses((await s.deliver([first, again])).body)).toEqual(["duplicate", "accepted"]);
    expect(statuses((await s.deliver([{ ...first, author: "ben", revision: 1 }])).body)).toEqual(["identity_changed"]);
    expect(statuses((await s.deliver([{ ...first, links: ["https://example.com/other"], revision: 1 }])).body)).toEqual(["identity_changed"]);
    expect(statuses((await s.deliver([{ ...first, at: at(2), revision: 1 }])).body)).toEqual(["identity_changed"]);
    const extra = event(s.route, "extra", { kind: "explanation", author: "ana", replyTo: first.id, text: "private" });
    expect(statuses((await s.deliver([extra])).body)).toEqual(["invalid_explanation"]);
    expect(statuses((await s.deliver([{ ...first, text: "edited words", revision: 1 }])).body)).toEqual(["updated"]);
    const read = await s.call("GET", "/v1/spaces/garden/sources", s.ana);
    expect(read.body.sources).toHaveLength(1);
    const found = (await s.call("GET", "/v1/spaces/garden/search?q=appendix", s.ben)).body.sources as { exchange: { text: string }[] }[];
    expect(found[0]?.exchange.map((m) => m.text)).toEqual(["edited words", "this one again, the appendix is the good part"]);
  });

  it("pauses when someone new can read the space, and shares nothing said during the pause", async () => {
    const s = await seeded("links-and-replies");
    await s.consent(s.ben);
    await s.issue({ person: "cy", spaces: ["garden"] });
    const during = event(s.route, "during", { kind: "link", author: "ana", links: ["https://example.com/during"], at: at(0) });
    expect(statuses((await s.deliver([during])).body)).toEqual(["audience_changed"]);
    const asked = await s.consent(s.ana);
    expect(asked).toMatchObject({ status: 409, body: { code: "audience_changed", detail: { version: 2, audience: ["ana", "ben", "cy"] } } });
    expect((await s.consent(s.ana, 2)).body.route).toMatchObject({ status: "waiting_for_consent" });
    expect((await s.consent(s.ben, 2)).body.route).toMatchObject({ status: "active" });
    expect(statuses((await s.deliver([during])).body)).toEqual(["before_start"]);
  });

  it("stops sharing when either person stops the route, and keeps what was shared", async () => {
    const s = await seeded("links-and-replies");
    await s.consent(s.ben);
    await s.deliver([event(s.route, "a", { kind: "link", author: "ana", links: ["https://example.com/kept"] })]);
    expect((await s.call("POST", `/v1/spaces/garden/routes/${s.route}/stop`, s.ben)).body.route).toMatchObject({ status: "stopped", stopped: { by: "ben" } });
    expect(statuses((await s.deliver([event(s.route, "b", { kind: "link", author: "ana", links: ["https://example.com/after"] })])).body)).toEqual(["route_stopped"]);
    expect((await s.call("GET", "/v1/spaces/garden/sources", s.ana)).body.sources).toHaveLength(1);
  });

  it("withdraws a source with its messages, refuses them again, and erases their words from the files", async () => {
    const s = await seeded();
    await s.consent(s.ben);
    const link = event(s.route, "m1", { kind: "link", author: "ana", text: "the zygomorphic petals paper", links: ["https://example.com/petals"] });
    const reply = event(s.route, "m2", { kind: "reply", author: "ben", text: "quillwort is the better example", replyTo: link.id });
    await s.deliver([link, reply]);
    const source = ((await s.call("GET", "/v1/spaces/garden/sources", s.ana)).body.sources as { id: string }[])[0]?.id;
    const withdrawn = await s.call("DELETE", `/v1/spaces/garden/sources/${source}`, s.ben);
    expect(withdrawn.body).toMatchObject({ status: "withdrawn", messages: 2 });
    expect(statuses((await s.deliver([link, reply])).body)).toEqual(["withdrawn", "withdrawn"]);
    expect((await s.call("GET", "/v1/spaces/garden/search?q=quillwort", s.agent)).body.sources).toEqual([]);
    const bytes = readdirSync(s.dataDir).map((f) => readFileSync(join(s.dataDir, f)).toString("latin1")).join("");
    expect(bytes).not.toContain("quillwort");
    expect(bytes).not.toContain("zygomorphic");
  });

  it("withdraws one message by its author, and a whole route by either person", async () => {
    const s = await seeded();
    await s.consent(s.ben);
    const link = event(s.route, "m1", { kind: "link", author: "ana", links: ["https://example.com/route-only"] });
    const reply = event(s.route, "m2", { kind: "reply", author: "ben", text: "never mind", replyTo: link.id });
    await s.call("POST", "/v1/spaces/garden/sources", s.ana, { url: "https://example.com/added-by-hand" });
    const other = event(s.route, "m3", { kind: "link", author: "ana", text: "also this", links: ["https://example.com/added-by-hand"] });
    await s.deliver([link, reply, other]);
    expect((await s.call("DELETE", `/v1/spaces/garden/messages/${reply.id}`, s.ana)).body).toMatchObject({ status: "withdrawn", messages: [reply.id] });
    expect((await s.call("DELETE", `/v1/spaces/garden/messages/${link.id}`, s.agent)).status).toBe(403);

    const gone = await s.call("DELETE", `/v1/spaces/garden/routes/${s.route}`, s.ben);
    expect(gone.body).toMatchObject({ status: "withdrawn", sources: [expect.stringMatching(/^s-/)] });
    const left = (await s.call("GET", "/v1/spaces/garden/sources", s.ana)).body.sources as { url: string }[];
    expect(left.map((x) => x.url)).toEqual(["https://example.com/added-by-hand"]);
    const routes = (await s.call("GET", "/v1/spaces/garden/routes", s.ana)).body.routes as { status: string }[];
    expect(routes.map((r) => r.status)).toEqual(["stopped"]);
    expect((await s.call("GET", "/v1/spaces/garden/search?q=also", s.ana)).body.sources).toEqual([]);
  });

  it("refuses a reply to a message it never received", async () => {
    const s = await seeded();
    await s.consent(s.ben);
    const orphan = event(s.route, "m9", { kind: "reply", author: "ben", text: "agreed", replyTo: sharedEventId(s.route, "messages", "never-sent") });
    expect(statuses((await s.deliver([orphan])).body)).toEqual(["unknown_target"]);
  });

  it("keeps routes and messages across a restart, and refuses a file from a newer server", async () => {
    const s = await seeded();
    await s.consent(s.ben);
    await s.deliver([event(s.route, "m1", { kind: "link", author: "ana", text: "kept", links: ["https://example.com/kept"] })]);
    s.store.close();
    const again = server(s.dataDir);
    expect(((await again.call("GET", "/v1/spaces/garden/routes", s.ana)).body.routes as { status: string }[])[0]?.status).toBe("active");
    expect(((await again.call("GET", "/v1/spaces/garden/search?q=kept", s.ana)).body.sources as unknown[]).length).toBe(1);
    again.store.close();
    const db = new DatabaseSync(join(s.dataDir, "spaces.db"));
    expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    db.close();
    expect(() => openStore(s.dataDir)).toThrow(/newer server/);
  });
});
