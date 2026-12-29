// The space's promises, checked as rules over random histories instead of one example each. Two
// servers share one data folder, and each step goes to either one or restarts it. A small model
// written here, sharing no code with the server, says what must happen. After every step the
// server's whole state has to match the model, context has to hold everything binding and nothing
// outdated, and no read, and no byte on disk, may hold anything from a withdrawn source.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EntryView, ReviewItem } from "@secondary/knowledge";
import { afterEach, describe, expect, it } from "vitest";
import { hashToken } from "./access";
import { createApp } from "./api";
import { openStore } from "./sqlite-node";
import type { Source, Store } from "./store";

const ADMIN = "admin-secret-for-tests-only-0123456789";
const HISTORIES = 25;
const STEPS = 60;

const open: Store[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const store of open.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The same numbers for the same seed, so a failure names a history that can be run again. */
function seeded(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(items: readonly T[]): T | undefined => items[Math.floor(next() * items.length)];
  return { next, pick };
}

type Who = "ana" | "ben";
type ModelVersion = { text: string; cites: string[]; by: Who; backers: Who[]; corrected?: true };
type ModelEntry = { kind: string; state: "proposed" | "active" | "retired" | "rejected"; versions: ModelVersion[]; pending: Map<string, { text: string; base?: number }>; rejected: string[] };
type ModelSource = { url: string; owner: Who; marks: string[] };
type All = { sources: Source[]; entries: EntryView[]; review: ReviewItem[]; withdrawn: { id: string }[] };
type Reply = { status: number; body: Record<string, unknown> };

function startServer(dataDir: string) {
  const store = openStore(dataDir);
  open.push(store);
  const app = createApp(store, { adminHash: hashToken(ADMIN), version: "test" });
  const call = async (method: string, path: string, token: string, body?: unknown): Promise<Reply> => {
    const response = await app.request(path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const stop = () => {
    open.splice(open.indexOf(store), 1);
    store.close();
  };
  return { call, stop };
}

async function run(seed: number) {
  const { next, pick } = seeded(seed);
  const dataDir = mkdtempSync(join(tmpdir(), "guarantees-"));
  dirs.push(dataDir);
  const servers = [startServer(dataDir), startServer(dataDir)];
  const call = (...args: Parameters<(typeof servers)[number]["call"]>) => {
    const server = pick(servers);
    if (!server) throw new Error("no server");
    return server.call(...args);
  };

  await call("POST", "/admin/spaces", ADMIN, { name: "garden" });
  const token = async (input: object) => String((await call("POST", "/admin/tokens", ADMIN, { spaces: ["garden"], ...input })).body.token);
  for (const id of ["ana", "ben"]) await call("POST", "/admin/people", ADMIN, { id, name: id });
  const tokens = { ana: await token({ person: "ana" }), ben: await token({ person: "ben" }) };
  const agent = await token({ person: "ben", agent: "bens-agent" });

  const sources = new Map<string, ModelSource>();
  const withdrawn = new Map<string, ModelSource>();
  const entries = new Map<string, ModelEntry>();
  let count = 0;
  /** A word no other text holds, so finding it anywhere says exactly where it came from. */
  const mark = (what: string) => `${what}${String(++count).padStart(5, "0")}q`;
  const at = "/v1/spaces/garden";
  const write = (who: string, body: object) => call("POST", `${at}/writes`, who, body);
  const person = (): Who => (next() < 0.5 ? "ana" : "ben");
  const active = () => [...entries].filter(([, e]) => e.state === "active");
  const waiting = () => [...entries].flatMap(([id, e]) => [...e.pending.keys()].map((proposalId) => ({ id, entry: e, proposalId })));
  const latest = (entry: ModelEntry): ModelVersion => {
    const version = entry.versions.at(-1);
    if (!version) throw new Error("an active entry has a version");
    return version;
  };

  const steps: Record<string, () => Promise<void>> = {
    async addSource() {
      const who = person();
      const byAgent = next() < 0.3;
      const marks = [mark("page"), mark("title"), mark("note")];
      const url = `https://example.com/${marks[0]}`;
      const reply = await call("POST", `${at}/sources`, byAgent ? agent : tokens[who], { url, title: marks[1], note: marks[2] });
      expect(reply).toMatchObject({ status: 200, body: { status: "added" } });
      sources.set((reply.body.source as Source).id, { url, owner: byAgent ? "ben" : who, marks });
    },
    async record() {
      const who = person();
      const cited = pick([...sources]);
      const text = `Plant ${mark("said")}`;
      const kind = pick(["decision", "constraint", "preference", "lesson"]) ?? "decision";
      const quote = mark("quote");
      cited?.[1].marks.push(quote);
      const reply = await write(tokens[who], { type: "record", kind, text, cites: cited ? [{ source: cited[0], quote }] : [] });
      expect(reply.body).toMatchObject({ status: "recorded", version: 1 });
      entries.set(String(reply.body.entryId), { kind, state: "active", versions: [{ text, cites: cited ? [cited[0]] : [], by: who, backers: [] }], pending: new Map(), rejected: [] });
    },
    async recordTheSame() {
      const found = pick(active());
      if (!found) return;
      const [id, entry] = found;
      const who = person();
      const current = latest(entry);
      /** Citing what it already cites, without the quote, brings nothing new, so it still isn't a second entry. */
      const cites = next() < 0.5 ? current.cites.filter((source) => sources.has(source)).map((source) => ({ source })) : [];
      const reply = await write(tokens[who], { type: "record", kind: entry.kind, text: `${current.text}.`, cites });
      const known = current.by === who || current.backers.includes(who);
      expect(reply.body).toMatchObject({ status: known ? "unchanged" : "backed", entryId: id });
      if (!known) current.backers.push(who);
    },
    async correct() {
      const found = pick(active());
      if (!found) return;
      const [id, entry] = found;
      const who = person();
      const stale = next() < 0.3 && entry.versions.length > 1;
      const base = entry.versions.length - (stale ? 1 : 0);
      const replacement = stale && next() < 0.5 ? entry.versions[base] : undefined;
      const text = replacement?.text ?? `Plant ${mark("said")}`;
      const reply = await write(tokens[who], { type: "correct", entryId: id, base, text, cites: [] });
      /** Only the person who made this very correction is repeating themselves. Anyone else is behind. */
      if (replacement?.corrected && replacement.by === who) return expect(reply.body).toMatchObject({ status: "unchanged", version: entry.versions.length });
      if (stale) return expect(reply).toMatchObject({ status: 409, body: { code: "stale_base", detail: { current: entry.versions.length } } });
      expect(reply.body).toMatchObject({ status: "corrected", version: base + 1 });
      entry.versions.push({ text, cites: [], by: who, backers: [], corrected: true });
    },
    async bringBackOldWords() {
      const found = pick(active());
      const old = found && pick(found[1].versions.filter((v) => v.text !== latest(found[1]).text));
      if (!found || !old) return;
      const [id, entry] = found;
      const who = person();
      const base = entry.versions.length;
      expect((await write(tokens[who], { type: "correct", entryId: id, base, text: old.text, cites: [] })).body).toMatchObject({ status: "corrected", version: base + 1 });
      entry.versions.push({ text: old.text, cites: [], by: who, backers: [], corrected: true });
    },
    async retire() {
      const found = pick(active());
      if (!found || next() < 0.5) return;
      expect((await write(tokens[person()], { type: "retire", entryId: found[0], base: found[1].versions.length })).body).toMatchObject({ status: "retired" });
      found[1].state = "retired";
    },
    async propose() {
      const target = next() < 0.5 ? pick(active()) : undefined;
      const text = `Plant ${mark("said")}`;
      const kind = target?.[1].kind ?? "lesson";
      const base = target?.[1].versions.length;
      const reply = await write(agent, { type: "propose", kind, text, ...(target ? { revise: { entryId: target[0], version: base } } : {}) });
      expect(reply.body).toMatchObject({ status: "proposed" });
      const proposalId = String(reply.body.proposalId);
      const entry = target?.[1] ?? { kind, state: "proposed" as const, versions: [], pending: new Map(), rejected: [] };
      entry.pending.set(proposalId, { text, ...(base ? { base } : {}) });
      entries.set(String(reply.body.entryId), entry);
    },
    async decideProposal() {
      const found = pick(waiting());
      const proposal = found?.entry.pending.get(found.proposalId);
      if (!found || !proposal) return;
      const { id, entry, proposalId } = found;
      const who = person();
      if (next() < 0.5) {
        const outdated = proposal.base !== undefined && (entry.state === "retired" || proposal.base !== entry.versions.length);
        const reply = await write(tokens[who], { type: "accept", entryId: id, proposalId });
        if (outdated) return expect(reply).toMatchObject({ status: 409, body: { code: entry.state === "retired" ? "already_retired" : "stale_base" } });
        expect(reply.body).toMatchObject({ status: "accepted" });
        entry.versions.push({ text: proposal.text, cites: [], by: who, backers: [] });
        entry.state = "active";
      } else {
        expect((await write(tokens[who], { type: "reject", entryId: id, proposalId, reason: "Not this year" })).body).toMatchObject({ status: "rejected" });
        entry.rejected.push(proposal.text);
        if (entry.state === "proposed" && entry.pending.size === 1) entry.state = "rejected";
      }
      entry.pending.delete(proposalId);
    },
    async proposeWhatWasDropped() {
      const rejected = [...entries].flatMap(([, e]) => e.rejected.map((text) => ({ kind: e.kind, text, code: "already_rejected" })));
      const replaced = active().flatMap(([, e]) => e.versions.filter((v) => v.text !== latest(e).text).map((v) => ({ kind: e.kind, text: v.text, code: "already_superseded" })));
      const old = pick([...rejected, ...replaced]);
      if (old) expect(await write(agent, { type: "propose", kind: old.kind, text: old.text })).toMatchObject({ status: 409, body: { code: old.code } });
    },
    async withdraw() {
      const found = pick([...sources]);
      if (!found) return;
      const [id, source] = found;
      expect(await call("DELETE", `${at}/sources/${id}`, agent)).toMatchObject({ status: 403, body: { code: "agents_propose" } });
      const who = person();
      const reply = await call("DELETE", `${at}/sources/${id}`, tokens[who]);
      if (who !== source.owner) return expect(reply).toMatchObject({ status: 403, body: { code: "not_yours" } });
      expect(reply.body).toMatchObject({ status: "withdrawn", id });
      sources.delete(id);
      withdrawn.set(id, source);
    },
    async addBackWhatWasWithdrawn() {
      const found = pick([...withdrawn]);
      if (!found) return;
      const reply = await call("POST", `${at}/sources`, next() < 0.5 ? agent : tokens[person()], { url: found[1].url });
      expect(reply).toMatchObject({ status: 409, body: { code: "withdrawn" } });
      expect(await write(tokens.ana, { type: "record", kind: "lesson", text: "Cite what is gone", cites: [{ source: found[0] }] })).toMatchObject({ status: 409, body: { code: "withdrawn" } });
    },
    async restart() {
      const i = next() < 0.5 ? 0 : 1;
      servers[i]?.stop();
      servers[i] = startServer(dataDir);
    },
  };

  const check = async () => {
    const all = (await call("GET", `${at}/all`, agent)).body as unknown as All;
    expect(all.sources.map((s) => s.id)).toEqual([...sources.keys()]);
    expect(all.withdrawn.map((w) => w.id)).toEqual([...withdrawn.keys()]);

    const shape = (id: string, state: string, versions: object[], pending: string[], rejected: string[]) => ({ id, state, versions, pending: pending.sort(), rejected });
    const actual = all.entries.map((e) =>
      shape(e.id, e.state, e.history.map((v) => ({ text: v.text, cites: v.evidence.map((c) => c.saveId), by: v.adoptedBy.kind === "person" ? v.adoptedBy.id : "agent", backers: v.backers.map((b) => (b.kind === "person" ? b.id : "agent")) })), e.pending.map((p) => p.proposalId), e.rejected.map((r) => r.text)),
    );
    expect(actual).toEqual([...entries].map(([id, e]) => shape(id, e.state, e.versions.map(({ corrected: _corrected, ...version }) => version), [...e.pending.keys()], e.rejected)));

    const stale = all.review.flatMap((item) => (item.type === "stale_evidence" ? [item.entryId] : [])).sort();
    expect(stale).toEqual(active().filter(([, e]) => latest(e).cites.some((id) => withdrawn.has(id))).map(([id]) => id).sort());

    const context = JSON.stringify((await call("POST", `${at}/context`, agent, { task: "plant", budget: 200_000 })).body);
    const search = (await call("GET", `${at}/search?q=plant&limit=50`, agent)).body as { entries: { id: string; text: string }[] };
    for (const [, entry] of entries) {
      const current = entry.state === "active" ? latest(entry) : undefined;
      if (current) expect(context).toContain(current.text);
      for (const { text } of [...entry.versions.filter((v) => v.text !== current?.text), ...entry.pending.values(), ...entry.rejected.map((rejected) => ({ text: rejected }))]) {
        expect(context).not.toContain(text);
        expect(search.entries.map((e) => e.text)).not.toContain(text);
      }
    }

    const erased = [...withdrawn.values()].flatMap((source) => source.marks);
    if (!erased.length) return;
    const reads = [JSON.stringify(all), context, JSON.stringify(search)];
    for (const id of entries.keys()) reads.push(JSON.stringify((await call("GET", `${at}/entries/${id}`, agent)).body));
    for (const id of withdrawn.keys()) reads.push(JSON.stringify((await call("GET", `${at}/sources/${id}`, agent)).body));
    for (const word of erased.slice(-4)) {
      const found = (await call("GET", `${at}/search?q=${word}`, tokens.ana)).body;
      expect(found).toEqual({ sources: [], entries: [], history: [] });
    }
    for (const file of readdirSync(dataDir)) reads.push(readFileSync(join(dataDir, file), "latin1"));
    for (const read of reads) for (const word of erased) if (read.includes(word)) throw new Error(`${word}, from a withdrawn source, was still readable`);
  };

  const weighted = ["addSource", "addSource", "record", "record", "recordTheSame", "correct", "correct", "bringBackOldWords", "retire", "propose", "propose", "decideProposal", "decideProposal", "proposeWhatWasDropped", "withdraw", "addBackWhatWasWithdrawn", "restart"];
  const done: string[] = [];
  for (let i = 0; i < STEPS; i++) {
    const name = pick(weighted) ?? "restart";
    done.push(name);
    try {
      await steps[name]?.();
      await check();
    } catch (error) {
      throw new Error(`seed ${seed}, step ${i + 1}: ${done.slice(-8).join(" → ")}`, { cause: error });
    }
  }
  return { withdrawn: withdrawn.size, backed: [...entries.values()].filter((e) => e.versions.some((v) => v.backers.length)).length, rejected: [...entries.values()].filter((e) => e.rejected.length).length };
}

describe("over random histories on two servers sharing one folder", { timeout: 120_000 }, () => {
  it("matches the model after every step, keeps context binding and current, and leaves nothing of a withdrawn source", async () => {
    const reached = { withdrawn: 0, backed: 0, rejected: 0 };
    for (let seed = 1; seed <= HISTORIES; seed++) {
      const result = await run(seed);
      for (const key of ["withdrawn", "backed", "rejected"] as const) reached[key] += result[key];
    }
    /** The histories have to reach the cases these promises are about, or the check above proves nothing. */
    expect(reached.withdrawn).toBeGreaterThan(HISTORIES);
    expect(reached.backed).toBeGreaterThan(HISTORIES);
    expect(reached.rejected).toBeGreaterThan(HISTORIES);
  });
});
