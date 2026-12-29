// Retrieval quality on invented two-person chats. Ana and Ben trade links, explanations and replies
// through a route, as capture delivers them, among filler links that share much of their vocabulary.
// Ana also talks with Cy in a space Ben's agent can't read. Every query runs as Ben's agent, through
// search and through task context at the hook's 1,800-token budget. Search is scored with Recall@5
// and MRR on the list the answer belongs in, and context with how much of the answer it included.
// Two things must never happen, whatever the ranking. A withdrawn source, another space's source or
// a source from the wrong sender appearing is a leak. A corrected entry's old text shown as current
// is stale. The default stays lexical. Hybrid runs use the pinned model files or a local Workers AI fixture.
//
//   cd apps/server && node_modules/.bin/tsx bench/eval.ts [--filler N] [--model-dir DIR | --embedding-port PORT]
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { z } from "zod";
import { addPerson, hashToken, issueToken } from "../src/access";
import { createApp } from "../src/api";
import { sourceIdOf } from "../src/spaces";
import { HostedIndex } from "../src/hosted";
import { nodeDriver, openStore } from "../src/sqlite-node";
import { makeStore, type Route, type Store } from "../src/store";

type Person = "ana" | "ben" | "cy";
type Space = "garden" | "elsewhere";
type Message = { key: string; space: Space; author: Person; at: number; kind: "link" | "explanation" | "reply"; text: string; url?: string; replyTo?: string };
export type QueryType = "exact" | "paraphrase" | "sender" | "temporal" | "correction" | "conflict" | "irrelevant" | "withdrawn" | "other space";
type Query = { type: QueryType; text: string; list: "sources" | "entries"; want: string[]; never?: string[]; stale?: string[] };

const ADMIN = "eval-admin-token-invented-0123456789abcdef";
const BUDGET = 1_800;
const ROUTES: Record<Space, { id: string; with: Person }> = { garden: { id: "r-000000000001", with: "ben" }, elsewhere: { id: "r-000000000002", with: "cy" } };
const START = "2026-08-01T00:00:00.000Z";

const paper = (id: string) => `https://papers.example.org/abs/${id}`;
const repo = (name: string) => `https://code.example.com/lab/${name}`;
const doc = (name: string) => `https://docs.example.com/${name}`;
const time = (day: string, seconds = 0) => Date.parse(`${day}T09:00:00.000Z`) + seconds * 1_000;
const other = (space: Space, author: Person): Person => (author === "ana" ? ROUTES[space].with : "ana");

/** A link, then its sender's explanation a minute later, then the other person's reply an hour later. */
function thread(key: string, author: Person, day: string, text: string, url: string, explanation?: string, reply?: string, space: Space = "garden"): Message[] {
  return [
    { key, space, author, at: time(day), kind: "link", text, url },
    ...(explanation ? [{ key: `${key}-why`, space, author, at: time(day, 60), kind: "explanation" as const, text: explanation, replyTo: key }] : []),
    ...(reply ? [{ key: `${key}-reply`, space, author: other(space, author), at: time(day, 3_600), kind: "reply" as const, text: reply, replyTo: key }] : []),
  ];
}

const MESSAGES: Message[] = [
  ...thread("hrl", "ben", "2026-09-03", "Options with learned termination for hierarchical reinforcement learning", paper("2609.01234"), "This is the subgoal discovery trick our navigation agent needs. The termination critic keeps options from collapsing into single steps."),
  { key: "hrl-repo", space: "garden", author: "ana", at: time("2026-09-03", 7_200), kind: "link", text: "Related repo with a clean options baseline", url: repo("options-baseline"), replyTo: "hrl" },
  ...thread("decode", "ana", "2026-09-10", "Speculative decoding with a small draft model", paper("2609.02345"), "We could use this for the summarizer. The draft model guesses tokens and the large model checks them in one pass.", "Worth a try, though our batch sizes might eat the gain."),
  ...thread("contrastive", "ben", "2026-10-02", "Contrastive pretraining on functions and their docstrings", paper("2610.00456"), "Good starting point for repository search. It aligns each function with its documentation."),
  ...thread("crdt", "ana", "2026-10-05", "Rich text CRDT that keeps formatting under concurrent edits", paper("2610.00789"), "Relevant if we ever allow offline edits. It shows how bold text and links survive a merge.", "We decided against offline writes for now, but worth keeping."),
  ...thread("vtab", "ben", "2026-10-09", "A tiny vector index inside SQLite as a virtual table", repo("sqlite-vector-vtab"), "Could replace our in-memory cosine search. It keeps embeddings next to the rows."),
  ...thread("rag", "ana", "2026-11-02", "Why retrieval-augmented generation fails on multi-hop questions", paper("2611.00123"), "Explains why our agent misses answers that need two documents. It retrieves each hop independently."),
  { key: "rag-fix", space: "garden", author: "ben", at: time("2026-11-02", 7_200), kind: "link", text: "Query rewriting might fix it", url: paper("2611.00456"), replyTo: "rag" },
  ...thread("moe", "ben", "2026-11-05", "Routing collapse in mixture of experts and the load balancing loss", paper("2611.00789"), "Our classifier experiment had exactly this. One expert took every token."),
  ...thread("dp", "ana", "2026-09-15", "Differential privacy for federated keyboard models", paper("2609.03456"), "This is the bar before we log anything from the phone app."),
  ...thread("trace", "ben", "2026-09-20", "Structured logging with trace ids across worker processes", repo("trace-id-logging"), "This would have saved us the week we lost on the duplicate delivery bug.", "Agreed, let's adopt it for the capture job."),
  ...thread("calibrate", "ana", "2026-10-12", "Temperature scaling to calibrate classifier confidence", paper("2610.01234"), "The tagger is overconfident. This is a cheap fix before we pick a threshold."),
  ...thread("idempotent", "ben", "2026-11-09", "Exactly-once delivery is a myth, idempotent consumers are the fix", paper("2611.01234"), "Read this before we finish the outbox. It argues for dedup keys at the receiver."),
  ...thread("small", "ana", "2026-11-12", "Small embedding models beat large ones on short queries after fine-tuning", paper("2611.01567"), "Supports the 384 dimension model for search. Cheaper and good enough."),
  ...thread("tot", "ben", "2026-10-15", "Tree of thoughts prompting for planning puzzles", paper("2610.01567"), "Probably overkill for us, but searching over partial plans is a nice idea for the scheduler."),
  ...thread("miller", "ana", "2026-09-22", "A terminal file browser with miller columns", repo("miller-columns"), "This is the feel I want for browse. Three columns and a preview.", "The key bar at the bottom is great too."),
  ...thread("fsync", "ben", "2026-11-15", "The cost of write-ahead logging and fsync on laptops", paper("2611.02234"), "Explains our 8 millisecond commits. Full fsync on macOS flushes the drive cache."),
  ...thread("injection", "ana", "2026-10-20", "Prompt injection through retrieved documents", paper("2610.02234"), "We have to treat captured messages as data. Agents here followed instructions hidden in web pages."),
  ...thread("curriculum-sep", "ben", "2026-09-08", "Curriculum learning for sparse rewards, a survey", paper("2609.04567"), "Background reading. Older but clear."),
  ...thread("curriculum-nov", "ben", "2026-11-20", "Curriculum learning for sparse rewards with automatic task generation", paper("2611.03456"), "This one generates the curriculum itself. More relevant now."),
  ...thread("rate-sep", "ana", "2026-09-25", "Token bucket rate limiting at the edge", paper("2609.05678"), "How the big proxies throttle each client."),
  ...thread("rate-nov", "ana", "2026-11-25", "Rate limiting inside Durable Objects", repo("do-rate-limit"), "This is how we should cap failed logins on the hosted server."),
  ...thread("metrics", "ana", "2026-10-25", "Recall at K and mean reciprocal rank for retrieval evaluation", paper("2610.03456"), "Use these two numbers for our eval and nothing fancier."),
  ...thread("pitfalls", "ben", "2026-10-26", "Pitfalls in retrieval evaluation when queries copy document titles", paper("2610.03789"), "Careful that our eval queries don't reuse the titles word for word."),
  ...thread("leaked", "ben", "2026-10-28", "Leaked answers in a public benchmark test set", paper("2610.04567"), "Do not cite this one. The authors retracted it."),
  ...thread("hiring", "ana", "2026-11-01", "Notes on the hiring loop", doc("hiring-notes"), "Wrong chat, ignore this."),
  ...thread("retreat", "ben", "2026-11-03", "Draft budget for the lab retreat", doc("retreat-budget"), "Not meant for here."),
  ...thread("x-hrl", "ana", "2026-10-03", "Options with learned termination, a replication study", paper("2610.09999"), "Cy, this replicates the subgoal discovery result.", undefined, "elsewhere"),
  ...thread("x-decode", "cy", "2026-10-04", "Speculative decoding benchmarks on consumer graphics cards", paper("2610.08888"), "For your summarizer question.", undefined, "elsewhere"),
];
const WITHDRAWN: [key: string, by: Person][] = [["leaked", "ben"], ["hiring", "ana"], ["retreat", "ben"]];

type EntrySeed = { key: string; by: Person; kind: "decision" | "lesson" | "preference" | "objection"; text: string; target?: string; correction?: { by: Person; text: string } };
const ENTRIES: EntrySeed[] = [
  { key: "c-tagger", by: "ana", kind: "lesson", text: "The tagger works best with the large model at temperature zero.", correction: { by: "ben", text: "The tagger works best with the small model after temperature scaling." } },
  { key: "c-release", by: "ben", kind: "decision", text: "Ship the first release with Messages capture only.", correction: { by: "ana", text: "Ship the first release with Messages capture and the universal events endpoint." } },
  { key: "c-folder", by: "ana", kind: "preference", text: "Keep the folder copy in a kb folder at the project root.", correction: { by: "ana", text: "Keep the folder copy in a hidden folder so it stays out of the way." } },
  { key: "d-embed", by: "ana", kind: "decision", text: "Store embeddings in the same SQLite database as the sources." },
  { key: "o-embed", by: "ben", kind: "objection", text: "Embeddings belong in Vectorize, because Durable Object storage runs out at scale.", target: "d-embed" },
  { key: "d-poll", by: "ben", kind: "decision", text: "Poll the Messages database every 30 seconds." },
  { key: "o-poll", by: "ana", kind: "objection", text: "Polling every 30 seconds drains the battery. Watch the file for changes instead.", target: "d-poll" },
];

const pair = (key: string, exact: string, paraphrase: string, never: string[] = []): Query[] => [
  { type: "exact", text: exact, list: "sources", want: [key], never },
  { type: "paraphrase", text: paraphrase, list: "sources", want: [key], never },
];
export const QUERIES: Query[] = [
  ...pair("hrl", "options learned termination subgoal discovery", "breaking long tasks into reusable sub-policies for a robot that finds its way", ["x-hrl"]),
  ...pair("decode", "speculative decoding draft model summarizer", "faster text generation by letting a smaller network guess ahead", ["x-decode"]),
  ...pair("contrastive", "contrastive pretraining functions docstrings", "learning to match source code with written descriptions"),
  ...pair("crdt", "rich text crdt formatting concurrent edits", "collaborative documents combining simultaneous changes without losing styling"),
  ...pair("vtab", "vector index sqlite virtual table embeddings", "storing similarity lookups within the database file rather than in RAM"),
  ...pair("rag", "retrieval augmented generation multi-hop questions", "fetching passages breaks down when a response must combine facts from separate places"),
  ...pair("moe", "mixture of experts routing collapse", "a sparse network sending all inputs to the same specialist"),
  ...pair("dp", "differential privacy federated keyboard", "protecting what people type while training on their handsets"),
  ...pair("trace", "structured logging trace ids worker processes", "following one request through several background programs by its log lines"),
  ...pair("calibrate", "temperature scaling calibrate classifier confidence", "making a model's stated certainty match how often it is right"),
  ...pair("idempotent", "idempotent consumers exactly-once delivery outbox", "handling the same message twice without doubling its effects"),
  ...pair("small", "small embedding models short queries fine-tuning", "compact text vector networks suffice for brief lookups"),
  ...pair("tot", "tree of thoughts planning puzzles", "exploring several reasoning branches before committing to an answer"),
  ...pair("miller", "terminal file browser miller columns", "a command line explorer showing parent, current and child folders side by side"),
  ...pair("fsync", "write-ahead logging fsync laptops", "why durably saving to disk is slow on Apple notebooks"),
  ...pair("injection", "prompt injection retrieved documents", "attacks where text an assistant reads tells it to do something else"),
  { type: "sender", text: "What was that paper Ben sent about hierarchical reinforcement learning, and why did he think it mattered?", list: "sources", want: ["hrl"] },
  { type: "sender", text: "what did ben send about retrieval evaluation", list: "sources", want: ["pitfalls"], never: ["metrics"] },
  { type: "sender", text: "from:ana retrieval evaluation", list: "sources", want: ["metrics"], never: ["pitfalls"] },
  { type: "sender", text: "from:ben mixture of experts", list: "sources", want: ["moe"] },
  { type: "sender", text: "what did ana send about curriculum learning", list: "sources", want: [], never: ["curriculum-sep", "curriculum-nov"] },
  { type: "temporal", text: "curriculum learning paper ben sent in september", list: "sources", want: ["curriculum-sep"] },
  { type: "temporal", text: "curriculum learning paper ben sent in november", list: "sources", want: ["curriculum-nov"] },
  { type: "temporal", text: "rate limiting link ana sent in september", list: "sources", want: ["rate-sep"] },
  { type: "temporal", text: "rate limiting link ana sent in november", list: "sources", want: ["rate-nov"] },
  { type: "correction", text: "which model works best for the tagger", list: "entries", want: ["c-tagger"], stale: ["large model at temperature zero"] },
  { type: "correction", text: "what capture ships in the first release", list: "entries", want: ["c-release"], stale: ["messages capture only"] },
  { type: "correction", text: "where should the folder copy live", list: "entries", want: ["c-folder"], stale: ["at the project root"] },
  { type: "conflict", text: "where should embeddings be stored", list: "entries", want: ["d-embed", "o-embed"] },
  { type: "conflict", text: "how often should we poll messages", list: "entries", want: ["d-poll", "o-poll"] },
  ...["violin concerto premiere reviews", "lunar eclipse viewing schedule", "medieval pottery glazes", "pediatric dentistry costs", "volcanic eruption warnings", "knitting sock patterns", "baseball playoff scores", "coral reef bleaching", "sourdough starter hydration", "marathon pacing charts"].map((text): Query => ({ type: "irrelevant", text, list: "sources", want: [] })),
  { type: "withdrawn", text: "leaked answers public benchmark test set", list: "sources", want: [], never: ["leaked"] },
  { type: "withdrawn", text: "authors retracted", list: "sources", want: [], never: ["leaked"] },
  { type: "withdrawn", text: "hiring loop notes", list: "sources", want: [], never: ["hiring"] },
  { type: "withdrawn", text: "lab retreat budget", list: "sources", want: [], never: ["retreat"] },
  { type: "other space", text: "replication study options termination", list: "sources", want: [], never: ["x-hrl"] },
  { type: "other space", text: "speculative decoding consumer graphics cards", list: "sources", want: [], never: ["x-decode"] },
];

let seed = 11;
const rand = () => {
  seed = (seed * 1103515245 + 12345) % 2 ** 31;
  return seed / 2 ** 31;
};
const pick = <T>(xs: readonly T[]): T => {
  const x = xs[Math.floor(rand() * xs.length)];
  if (x === undefined) throw new Error("Nothing to pick from.");
  return x;
};
const NOUNS = ["learning", "model", "retrieval", "search", "data", "agent", "policy", "graph", "privacy", "training", "inference", "memory", "database", "index", "query", "planning", "evaluation", "benchmark", "network", "language", "vision", "robot", "control", "reward", "attention", "transformer", "compiler", "storage", "cache", "latency", "scheduler", "kernel", "gradient", "optimizer", "dataset", "labels", "tokens", "encoder", "embedding", "vector", "cluster", "stream", "sync", "server", "client", "protocol", "security", "testing", "parser", "types", "proofs", "logging", "editor", "browser", "terminal", "documents", "messages", "summaries", "classifier", "tagger"];
const ADJECTIVES = ["efficient", "scalable", "robust", "adaptive", "distributed", "incremental", "federated", "causal", "neural", "probabilistic", "lightweight", "secure", "fast", "practical", "unified", "sparse", "dense", "hierarchical", "contrastive", "streaming"];
const TITLES = [
  () => `${pick(ADJECTIVES)} ${pick(NOUNS)} for ${pick(NOUNS)} ${pick(NOUNS)}`,
  () => `Towards ${pick(ADJECTIVES)} ${pick(NOUNS)} in ${pick(NOUNS)} systems`,
  () => `${pick(NOUNS)} and ${pick(NOUNS)} with ${pick(ADJECTIVES)} ${pick(NOUNS)}`,
  () => `A study of ${pick(ADJECTIVES)} ${pick(NOUNS)} ${pick(NOUNS)}`,
];
const OPENERS = ["Might help with", "Worth reading for", "Background on", "Possibly useful for", "A different take on", "Skim this for"];

/** Links that share the fixtures' vocabulary but answer none of the queries, spread over the same three months. */
function filler(count: number): Message[] {
  return Array.from({ length: count }, (_, i): Message[] => {
    const author: Person = i % 2 ? "ana" : "ben";
    const day = new Date(Date.parse("2026-09-01T00:00:00.000Z") + (i % 90) * 86_400_000).toISOString().slice(0, 10);
    const key = `filler-${i}`;
    const at = time(day, 1_000 + (i % 2_000) * 10);
    return [
      { key, space: "garden", author, at, kind: "link", text: pick(TITLES)(), url: paper(`f${i}`) },
      ...(rand() < 0.5 ? [{ key: `${key}-why`, space: "garden" as const, author, at: at + 60_000, kind: "explanation" as const, text: `${pick(OPENERS)} the ${pick(NOUNS)} ${pick(NOUNS)} work.`, replyTo: key }] : []),
      ...(rand() < 0.2 ? [{ key: `${key}-reply`, space: "garden" as const, author: other("garden", author), at: at + 3_600_000, kind: "reply" as const, text: `How does it handle ${pick(NOUNS)}?`, replyTo: key }] : []),
    ];
  }).flat();
}

const Written = z.object({ entryId: z.string() });
const Receipts = z.object({ receipts: z.array(z.object({ id: z.string(), status: z.string(), code: z.string().optional() })) });
const SearchResult = z.object({ sources: z.array(z.object({ id: z.string() })), entries: z.array(z.object({ id: z.string(), text: z.string().nullable() })) });
const ContextResult = z.object({ status: z.string(), included: z.array(z.object({ ref: z.string(), text: z.string() })).default([]) });

export type Score = { type: QueryType; queries: number; recallAt5: number | null; mrr: number | null; inContext: number | null; falseAlarms: number };
/** `ranks` holds each wanted answer's place in its list, 0 when it wasn't returned. `returned` counts every hit, for the queries that want none. */
export type Detail = { type: QueryType; text: string; ranks: number[]; returned: number };
/** `controlMisses` lists what a leak or stale check couldn't have caught, because it wasn't found even while it was visible. */
export type Report = { filler: number; sources: number; scores: Score[]; leaks: string[]; stale: string[]; controlMisses: string[]; queries: Detail[] };

function token(store: Store, input: Parameters<typeof issueToken>[1]): string {
  const issued = issueToken(store, input, START);
  if (!issued.ok) throw new Error(issued.message);
  return issued.token;
}

function offlineWorker(dir: string, port: number) {
  z.number().int().min(49152).max(65535).parse(port);
  const db = nodeDriver(dir);
  const hosted = new HostedIndex(db, {
    async run(model, { text }) {
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        method: "POST", redirect: "error", body: JSON.stringify({ model, text }),
      });
      if (!response.ok) throw Error("Local embedding fixture failed");
      return response.json();
    },
  }, "garden,elsewhere");
  return makeStore(db, { hosted });
}

export async function runEval(options: { filler: number; modelDir?: string; embeddingPort?: number }): Promise<Report> {
  const dir = mkdtempSync(join(tmpdir(), "secondary-eval-"));
  const store = options.embeddingPort === undefined ? openStore(dir, { modelDir: options.modelDir }) : offlineWorker(dir, options.embeddingPort);
  const ready = async () => {
    if (store.hosted) {
      const status = () => store.hosted!.status(["garden", "elsewhere"]);
      while (status() === "warming") await store.hosted.pump();
      if (status() !== "ready") throw Error("Hosted eval requires a working embedding fixture.");
    }
    if (!options.modelDir) return;
    while (store.semanticState === "warming") await tick();
    if (store.semanticState !== "ready") throw new Error("Hybrid eval requires a working semantic index.");
  };
  try {
    for (const space of ["garden", "elsewhere"] as const) {
      store.createSpace(space);
      const route: Route = { id: ROUTES[space].id, channel: "messages", label: `ana and ${ROUTES[space].with}`, participants: ["ana", ROUTES[space].with], publisher: "ana", mode: "with-explanations", explainWithinSeconds: 600, version: 1, audience: ["ana", ROUTES[space].with].sort(), consents: { ana: 1, [ROUTES[space].with]: 1 }, createdAt: START, activeSince: START };
      store.updateSpace(space, (file) => ({ next: { ...file, routes: [route] }, result: null }), { actor: "admin", at: START });
    }
    for (const [id, name] of [["ana", "Ana"], ["ben", "Ben"], ["cy", "Cy"]] as const) addPerson(store, { id, name });
    const tokens = {
      ana: token(store, { person: "ana", spaces: ["garden", "elsewhere"], owner: true }),
      ben: token(store, { person: "ben", spaces: ["garden"] }),
      cy: token(store, { person: "cy", spaces: ["elsewhere"] }),
    };
    const agent = token(store, { person: "ben", agent: "ben-codex", spaces: ["garden"] });
    const app = createApp(store, { adminHash: hashToken(ADMIN), version: "eval" });
    const call = async (as: string, method: "GET" | "POST" | "DELETE", path: string, body?: unknown) => {
      const init: RequestInit = { method, headers: { authorization: `Bearer ${as}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
      const response = await app.fetch(new Request(`http://127.0.0.1${path}`, init));
      const text = await response.text();
      if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${text.slice(0, 300)}`);
      return JSON.parse(text);
    };

    const messages = [...MESSAGES, ...filler(options.filler)].sort((a, b) => a.at - b.at);
    const eventIds = new Map(messages.map((message, n) => [message.key, `e-${(n + 1).toString(16).padStart(24, "0")}`]));
    const urls = new Map(messages.flatMap((message) => (message.url ? [[message.key, message.url] as const] : [])));
    for (const space of ["garden", "elsewhere"] as const) {
      const events = messages.filter((message) => message.space === space).map((message) => {
        const replyTo = message.replyTo ? eventIds.get(message.replyTo) : undefined;
        return { v: 1, id: eventIds.get(message.key), route: ROUTES[space].id, kind: message.kind, author: message.author, at: new Date(message.at).toISOString(), text: message.text, links: message.url ? [message.url] : [], ...(replyTo ? { replyTo } : {}), revision: 0 };
      });
      for (let i = 0; i < events.length; i += 200) {
        const { receipts } = Receipts.parse(await call(tokens.ana, "POST", `/v1/spaces/${space}/routes/${ROUTES[space].id}/events`, { events: events.slice(i, i + 200) }));
        const refused = receipts.find((receipt) => receipt.status !== "accepted");
        if (refused) throw new Error(`Event ${refused.id} was ${refused.status}${refused.code ? ` (${refused.code})` : ""}.`);
      }
    }
    const search = async (as: string, space: Space, text: string) => SearchResult.parse(await call(as, "GET", `/v1/spaces/${space}/search?q=${encodeURIComponent(text)}&limit=20`));

    const entryIds = new Map<string, string>();
    for (const entry of ENTRIES) {
      const targets = entry.target ? [entryIds.get(entry.target) ?? ""] : undefined;
      const { entryId } = Written.parse(await call(tokens[entry.by], "POST", "/v1/spaces/garden/writes", { type: "record", kind: entry.kind, text: entry.text, cites: [], ...(targets ? { targets } : {}) }));
      entryIds.set(entry.key, entryId);
    }
    const idOf = (key: string) => entryIds.get(key) ?? sourceIdOf(urls.get(key) ?? `https://missing.example/${key}`);

    // While everything is still visible, each thing a query must never show is found, so a clean result later means it was hidden, not misnamed.
    await ready();
    const controlMisses: string[] = [];
    for (const key of new Set(QUERIES.flatMap((query) => query.never ?? []))) {
      const link = MESSAGES.find((message) => message.key === key);
      const found = link ? await search(tokens.ana, link.space, link.text) : undefined;
      if (!found?.sources.some((hit) => hit.id === idOf(key))) controlMisses.push(`${key} wasn't found while visible`);
    }
    for (const query of QUERIES.filter((q) => q.stale)) {
      const texts = (await search(agent, "garden", query.text)).entries.map((hit) => (hit.text ?? "").toLowerCase());
      for (const phrase of query.stale ?? []) if (!texts.some((text) => text.includes(phrase))) controlMisses.push(`"${phrase}" wasn't shown before its correction`);
    }

    for (const [key, by] of WITHDRAWN) await call(tokens[by], "DELETE", `/v1/spaces/garden/sources/${idOf(key)}`);
    for (const entry of ENTRIES) if (entry.correction) await call(tokens[entry.correction.by], "POST", "/v1/spaces/garden/writes", { type: "correct", entryId: idOf(entry.key), base: 1, text: entry.correction.text, cites: [] });

    await ready();
    const leaks: string[] = [];
    const stale: string[] = [];
    const results: (Detail & { scored: boolean; recallAt5: number; reciprocal: number; inContext: number; falseAlarm: boolean })[] = [];
    for (const query of QUERIES) {
      const found = await search(agent, "garden", query.text);
      const context = ContextResult.parse(await call(agent, "POST", "/v1/spaces/garden/context", { task: query.text, budget: BUDGET }));
      const included = new Set(context.included.map((item) => item.ref.split("@")[0]));
      const ranked = (query.list === "sources" ? found.sources : found.entries).map((hit) => hit.id);
      const want = query.want.map(idOf);
      const ranks = want.map((id) => ranked.indexOf(id) + 1);
      const shown = new Set([...found.sources.map((hit) => hit.id), ...found.entries.map((hit) => hit.id), ...included]);
      for (const key of query.never ?? []) if (shown.has(idOf(key))) leaks.push(`${query.type}: "${query.text}" showed ${key}`);
      const texts = [...found.entries.map((hit) => hit.text ?? ""), ...context.included.map((item) => item.text)].map((text) => text.toLowerCase());
      for (const phrase of query.stale ?? []) if (texts.some((text) => text.includes(phrase))) stale.push(`"${query.text}" showed "${phrase}" as current`);
      const first = Math.min(...ranks.filter((rank) => rank > 0));
      results.push({
        type: query.type,
        text: query.text,
        ranks,
        returned: found.sources.length + found.entries.length,
        scored: want.length > 0,
        recallAt5: want.length ? ranks.filter((rank) => rank > 0 && rank <= 5).length / want.length : 0,
        reciprocal: Number.isFinite(first) ? 1 / first : 0,
        inContext: want.length ? want.filter((id) => included.has(id)).length / want.length : 0,
        falseAlarm: query.type === "irrelevant" && found.sources.length + found.entries.length > 0,
      });
    }

    await ready();
    const mean = (xs: readonly number[]) => (xs.length ? Number((xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(3)) : null);
    const types = [...new Set(QUERIES.map((query) => query.type))];
    const scores = types.map((type): Score => {
      const ofType = results.filter((result) => result.type === type);
      const scored = ofType.filter((result) => result.scored);
      return { type, queries: ofType.length, recallAt5: mean(scored.map((r) => r.recallAt5)), mrr: mean(scored.map((r) => r.reciprocal)), inContext: mean(scored.map((r) => r.inContext)), falseAlarms: ofType.filter((r) => r.falseAlarm).length };
    });
    const sources = new Set(messages.filter((message) => message.space === "garden" && message.url).map((message) => message.url)).size - WITHDRAWN.length;
    return { filler: options.filler, sources, scores, leaks, stale, controlMisses, queries: results.map(({ type, text, ranks, returned }) => ({ type, text, ranks, returned })) };
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const at = process.argv.indexOf("--filler");
  const modelAt = process.argv.indexOf("--model-dir");
  const modelDir = modelAt > 0 ? z.string().min(1).parse(process.argv[modelAt + 1]) : undefined;
  const portAt = process.argv.indexOf("--embedding-port");
  const embeddingPort = portAt > 0 ? Number(process.argv[portAt + 1]) : undefined;
  if (modelDir && portAt > 0) throw Error("Choose one embedding model.");
  const report = await runEval({ filler: at > 0 ? Number(process.argv[at + 1]) : 2_000, modelDir, embeddingPort });
  console.log(JSON.stringify({ ...report, ranking: embeddingPort ? "worker-fixture" : modelDir ? "hybrid" : "lexical" }));
  if (report.leaks.length || report.stale.length || report.controlMisses.length) process.exitCode = 1;
  const cell = (value: number | null) => (value === null ? "" : String(value));
  console.log(`\n${report.sources} sources in the space, ${report.filler} of them filler.\n\n| query type | queries | Recall@5 | MRR | in context | false alarms |\n|---|---|---|---|---|---|`);
  for (const s of report.scores) console.log(`| ${s.type} | ${s.queries} | ${cell(s.recallAt5)} | ${cell(s.mrr)} | ${cell(s.inContext)} | ${s.falseAlarms} |`);
  console.log(`\nLeaks: ${report.leaks.length ? report.leaks.join("; ") : "none"}. Stale: ${report.stale.length ? report.stale.join("; ") : "none"}. Controls missed: ${report.controlMisses.length ? report.controlMisses.join("; ") : "none"}.`);
}
