// The server's HTTP surface. /admin takes only the admin token. /v1 takes person and agent tokens.
// /mcp takes only agent tokens, so neither the admin's nor a person's token can be given to an agent.
// /v1/join takes no token: the invite code is the credential. Every wrong token, on any route, and
// every wrong invite code counts against the caller's address (`limits.ts`).
import { createMcpHandler } from "@modelcontextprotocol/server";
import { digest, MemoryModeSchema, PersonIdSchema } from "@secondary/knowledge";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { AGENT_NAME, addPerson, authenticate, bearer, createInvite, createSpaceFor, editorRequired, setMemberRole, isAdmin, issueAgentToken, issueToken, join, listTokens, ownTokens, privateOwner, type Principal, revokeOwnToken, revokeToken } from "./access";
import { AUTH_FAILURES, addressKey, JOIN_FAILURES, limiter, tokenKey } from "./limits";
import { createSpaceMcp } from "./mcp";
import { Chunk, TraceId, Vault } from "./traces";
import { contribute, Contribution, explore, Insight } from "./collaboration";
import { SharedEventSchema } from "@secondary/knowledge";
import { audienceOf, consentRoute, createRoute, listRoutes, previewRoute, receiveEvents, RouteRequestSchema, stopRoute, withdrawMessage, withdrawRoute } from "./routes";
import { AddSourceSchema, clock, fail, ContextRequestSchema, context, entrySummary, entryView, exchangeLines, exchangeOf, type Failure, PinSchema, rankedRead, readerAt, RenameTagSchema, renameTag, review, search, spaceFor, TagRequestSchema, tagSource, tagsFrom, views, WriteRequestSchema, addSource, readSource, withdrawSource, write } from "./spaces";
import { listedSpaces, readerOf, SPACE_NAME, SpaceTitle, type SpaceReader, type Store } from "./store";

type Env = { Variables: { principal: Principal } };

const failed = (c: Context, failure: Pick<Failure, "code" | "message" | "detail"> & { status: Failure["status"] | 413 }) =>
  c.json({ code: failure.code, message: failure.message, ...(failure.detail === undefined ? {} : { detail: failure.detail }) }, failure.status);

async function body<T extends z.ZodType>(c: Context, schema: T): Promise<{ ok: true; value: z.infer<T> } | { ok: false; response: Response }> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return { ok: false, response: failed(c, { status: 400, code: "invalid", message: "Send a JSON body." }) };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return { ok: false, response: failed(c, { status: 400, code: "invalid", message: z.prettifyError(parsed.error) }) };
  return { ok: true, value: parsed.data };
}

const now = clock;

const AgentNameSchema = z.string().regex(AGENT_NAME, "An agent name is lowercase letters, digits and dashes.");
const JoinSchema = z.object({ code: z.string().min(1).max(200), agents: z.array(AgentNameSchema).max(5).refine((names) => new Set(names).size === names.length, "Name each agent once.").default([]) });
const InviteSchema = z.object({ person: z.object({ id: PersonIdSchema, name: z.string().trim().min(1).max(100) }), spaces: z.array(z.string()).min(1).max(100) });
const NewTokenSchema = z.object({ agent: AgentNameSchema, spaces: z.array(z.string()).min(1).max(100).optional(), excludePrivate: z.boolean().optional() });

/** UTF-8 takes at most 3 bytes for one UTF-16 code unit, which is what a string's length counts. */
const UTF8 = 3;
/** Room for the keys, ids, numbers and punctuation around the long fields. */
const FIELDS = 4_096;

/**
 * The most bytes each route's body may have, sized so the longest fields its schema allows still fit.
 * `general` covers the admin, route and context bodies, whose longest field is a context task of
 * 2,000 characters, with room for a token naming many spaces. A write has text of 4,000 characters
 * and up to 50 citations, each with a quote of up to 2,000. A source has a link of 4,000, a title of
 * 500, a note of 4,000 and text of up to 32,000. /mcp takes a write or a source. A route's batch
 * has up to 500 messages of 4,000 characters, each with room for a few links.
 */
export const BODY_CAPS = {
  general: 64 * 1024,
  write: (4_000 + 50 * (2_000 + 64)) * UTF8 + FIELDS,
  source: (4_000 + 500 + 4_000 + 32_000) * UTF8 + FIELDS,
  autosave: 20 * (4_000 + 600) * UTF8 + FIELDS,
  events: 500 * (4_000 * UTF8 + 2_048),
} as const;

const SPACE_PATH = "^/v1/spaces/[^/]+";
const CAPPED: { method: string; path: RegExp; cap: keyof typeof BODY_CAPS }[] = [
  { method: "POST", path: /^\/v1\/traces\/[^/]+\/[^/]+$/, cap: "write" },
  { method: "POST", path: new RegExp(`${SPACE_PATH}/(?:sources|private-import)$`), cap: "source" },
  { method: "POST", path: new RegExp(`${SPACE_PATH}/(?:autosave|bookmarks)$`), cap: "autosave" },
  { method: "POST", path: new RegExp(`${SPACE_PATH}/writes$`), cap: "write" },
  { method: "POST", path: new RegExp(`${SPACE_PATH}/(?:routes/[^/]+/)?events$`), cap: "events" },
  { method: "POST", path: /^\/mcp$/, cap: "write" },
];
const capOf = (method: string, path: string): keyof typeof BODY_CAPS => CAPPED.find((c) => c.method === method && c.path.test(path))?.cap ?? "general";

const LogQuerySchema = z.object({ since: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0), limit: z.coerce.number().int().min(1).max(1_000).default(200) });
const SOURCE_PAGE = 1_000;
const BrowseQuery = z.object({
  limit: z.coerce.number().int().min(1).max(SOURCE_PAGE).optional(),
  cursor: z.string().regex(/^\d{1,16}\.\d{1,16}$/).transform(value => value.split(".").map(Number))
    .pipe(z.tuple([z.number().int().nonnegative(), z.number().int().positive()])).optional(),
});

/**
 * `backups` reports the last snapshot and whether the latest attempt failed, when backups are on.
 * `clientAddress` says who is calling, for the limits on failures: the socket's address on Node,
 * CF-Connecting-IP on Cloudflare. Never a forwarding header a client could write. `clock` is the time
 * in milliseconds for those limits and for invites' expiry.
 */
export function createApp(
  store: Store,
  options: { adminHash: string; version: string; backups?: () => { last?: string; failing: boolean }; clientAddress?: (c: Context) => string | undefined; clock?: () => number },
) {
  const app = new Hono();
  const ms = options.clock ?? Date.now;
  const limits = { auth: limiter(AUTH_FAILURES, ms), join: limiter(JOIN_FAILURES, ms) };
  const address = (c: Context) => addressKey(options.clientAddress?.(c));
  const authKeys = (c: Context, token: string | null) => [address(c), ...(token ? [tokenKey(token)] : [])];
  const tooMany = (c: Context, seconds: number) => {
    c.header("Retry-After", String(seconds));
    return c.json({ code: "rate_limited", message: `Too many failed attempts. Try again in ${seconds} seconds.`, detail: { retryAfter: seconds } }, 429);
  };
  app.use("*", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
  });
  /** Refused before anything reads the body, or asks who sent it. */
  const limit = (maxSize: number) => bodyLimit({ maxSize, onError: (c) => failed(c, { status: 413, code: "too_large", message: `This body is over ${maxSize} bytes, the most this route takes.` }) });
  const caps = {
    general: limit(BODY_CAPS.general), write: limit(BODY_CAPS.write), source: limit(BODY_CAPS.source),
    autosave: limit(BODY_CAPS.autosave), events: limit(BODY_CAPS.events),
  };
  app.use("*", (c, next) => caps[capOf(c.req.method, c.req.path)](c, next));
  /** Anything unexpected still answers in JSON, and says nothing of what was in the request. */
  app.onError((error, c) => {
    process.stderr.write(`${c.req.method} ${c.req.path} failed: ${error.stack ?? error.message}\n`);
    return c.json({ code: "internal", message: "The server hit an error. Nothing was written." }, 500);
  });
  /** Healthy only if the database answers, so a monitor sees a server that can't read or write. */
  app.get("/health", (c) => {
    try {
      store.spaceNames();
    } catch (error) {
      process.stderr.write(`The database didn't answer a health check: ${error instanceof Error ? error.message : String(error)}\n`);
      return c.json({ ok: false, code: "storage", version: options.version }, 503);
    }
    return c.json({ ok: true, version: options.version, ...(options.backups ? { backups: options.backups() } : {}) });
  });

  const admin = new Hono();
  admin.use("*", async (c, next) => {
    const token = bearer(c.req.header("authorization"));
    const keys = authKeys(c, token);
    const wait = limits.auth.wait(keys);
    if (wait) return tooMany(c, wait);
    if (!isAdmin(token, options.adminHash)) {
      limits.auth.fail(keys);
      return failed(c, { status: 401, code: "not_admin", message: "This route needs the admin token." });
    }
    await next();
  });
  admin.post("/spaces", async (c) => {
    const input = await body(c, z.object({ name: z.string().regex(SPACE_NAME) }));
    if (!input.ok) return input.response;
    return c.json({ name: input.value.name, created: store.createSpace(input.value.name) });
  });
  admin.post("/people", async (c) => {
    const input = await body(c, z.object({ id: z.string(), name: z.string().trim().min(1).max(100) }));
    if (!input.ok) return input.response;
    const result = addPerson(store, input.value);
    return result.ok ? c.json({ id: input.value.id }) : failed(c, { status: 400, code: "invalid", message: result.message ?? "invalid" });
  });
  admin.post("/tokens", async (c) => {
    const input = await body(c, z.object({ person: z.string(), agent: z.string().optional(), spaces: z.array(z.string()), owner: z.boolean().optional() }));
    if (!input.ok) return input.response;
    const issued = issueToken(store, input.value, now());
    return issued.ok ? c.json({ id: issued.id, token: issued.token }) : failed(c, { status: 400, code: "invalid", message: issued.message });
  });
  admin.get("/tokens", (c) => c.json({ people: store.access().people, tokens: listTokens(store.access()) }));
  admin.delete("/tokens/:id", (c) => {
    const revoked = revokeToken(store, c.req.param("id"), now());
    return revoked ? c.json({ id: c.req.param("id"), revoked: true }) : failed(c, { status: 404, code: "not_found", message: "No such token." });
  });
  app.route("/admin", admin);

  /** Registered before the token check below, so it runs without one. */
  app.post("/v1/join", async (c) => {
    const keys = [address(c)];
    const wait = limits.join.wait(keys);
    if (wait) return tooMany(c, wait);
    const input = await body(c, JoinSchema);
    if (!input.ok) return input.response;
    const joined = join(store, input.value, ms());
    if (!joined.ok) limits.join.fail(keys);
    return joined.ok ? c.json({ person: joined.person, spaces: joined.spaces, token: joined.token, agents: joined.agents }) : failed(c, joined);
  });

  const api = new Hono<Env>();
  api.use("*", async (c, next) => {
    const token = bearer(c.req.header("authorization"));
    const keys = authKeys(c, token);
    const wait = limits.auth.wait(keys);
    if (wait) return tooMany(c, wait);
    if (isAdmin(token, options.adminHash)) return failed(c, { status: 403, code: "admin_token", message: "The admin token works only on /admin. Issue a person or agent token." });
    const who = authenticate(store.access(), token);
    if (!who.ok) {
      limits.auth.fail(keys);
      return failed(c, who);
    }
    c.set("principal", who.principal);
    await next();
  });
  api.use("/traces/*", async (c, next) => {
    if (c.get("principal").kind !== "person") return failed(c, fail(403, "person_only", "Private trace sync requires a person login."));
    c.header("Cache-Control", "no-store");
    await next();
  });
  const tracePath = z.object({ vault: Vault, id: TraceId });
  const badTrace = (c: Context) => failed(c, fail(400, "invalid", "Invalid trace request."));
  const missingTrace = (c: Context) => failed(c, fail(404, "not_found", "No such complete trace."));
  api.get("/traces/:vault", (c) => {
    const vault = Vault.safeParse(c.req.param("vault"));
    const since = z.coerce.number().int().nonnegative().safeParse(c.req.query("since") ?? 0);
    if (!vault.success || !since.success) return badTrace(c);
    const person = c.get("principal").person;
    return c.json({ person, changes: store.traces.changes(person, vault.data, since.data) });
  });
  api.post("/traces/:vault/:id", async (c) => {
    const path = tracePath.safeParse(c.req.param());
    if (!path.success) return badTrace(c);
    const chunk = await body(c, Chunk);
    if (!chunk.ok) return chunk.response;
    const current = authenticate(store.access(), bearer(c.req.header("authorization")));
    if (!current.ok) return failed(c, current);
    const result = store.traces.upload(current.principal.person, path.data.vault, path.data.id, chunk.value);
    return result ? c.json(result) : failed(c, fail(409, "trace_conflict", "Snapshot removed or chunk order changed."));
  });
  api.get("/traces/:vault/:id/:part", (c) => {
    const path = tracePath.extend({ part: z.coerce.number().int().min(0).max(170) }).safeParse(c.req.param());
    if (!path.success) return badTrace(c);
    const { vault, id, part } = path.data;
    const row = store.traces.read(c.get("principal").person, vault, id, part);
    return row ? c.json(row) : missingTrace(c);
  });
  api.delete("/traces/:vault/:id", (c) => {
    const path = tracePath.safeParse(c.req.param());
    if (!path.success) return badTrace(c);
    const { vault, id } = path.data;
    return store.traces.remove(c.get("principal").person, vault, id) ? c.json({ removed: id }) : missingTrace(c);
  });
  api.get("/me", (c) => {
    const p = c.get("principal");
    const aiSpaces = p.spaces.filter(name => store.hosted?.enabled(name) && store.space(name));
    const index = c.req.query("index") === "1" ? {
      semantic: store.hosted?.status(aiSpaces) ?? store.semanticState,
      ...(aiSpaces.length ? { workersAiSpaces: aiSpaces } : {}),
    } : {};
    const capture = c.req.query("capture") === "1" ? { canCreatePrivate: p.kind === "person" && !!p.owner } : {};
    return c.json({ kind: p.kind, person: p.person, ...(p.kind === "agent" ? { agent: p.agent } : {}), ...listedSpaces(store, p.spaces), ...index, ...capture });
  });
  /** Onboarding. Only an owner's person token creates spaces and invites; any person token manages its own agents' tokens; an agent's token does none of it. */
  api.post("/spaces", async (c) => {
    const input = await body(c, z.object({ name: z.string().regex(SPACE_NAME), private: z.boolean().optional() }));
    if (!input.ok) return input.response;
    const result = createSpaceFor(store, c.get("principal"), input.value.name, input.value.private);
    return result.ok ? c.json(result) : failed(c, result);
  });
  api.post("/invites", async (c) => {
    const input = await body(c, InviteSchema);
    if (!input.ok) return input.response;
    const result = createInvite(store, c.get("principal"), input.value, ms());
    return result.ok ? c.json({ code: result.code, expiresAt: result.expiresAt }) : failed(c, result);
  });
  api.post("/tokens", async (c) => {
    const input = await body(c, NewTokenSchema);
    if (!input.ok) return input.response;
    const result = issueAgentToken(store, c.get("principal"), input.value, now());
    return result.ok ? c.json({ id: result.id, token: result.token }) : failed(c, result);
  });
  api.get("/tokens", (c) => {
    const result = ownTokens(store, c.get("principal"));
    return result.ok ? c.json({ tokens: result.tokens }) : failed(c, result);
  });
  api.delete("/tokens/:id", (c) => {
    const result = revokeOwnToken(store, c.get("principal"), c.req.param("id"), now());
    return result.ok ? c.json({ id: result.id, revoked: true }) : failed(c, result);
  });

  const space = new Hono<Env>();
  space.use("*", async (c, next) => {
    const found = spaceFor(store, c.get("principal"), c.req.param("space") ?? "");
    if (!found.ok) return failed(c, found);
    await next();
  });
  const writable: MiddlewareHandler<Env> = async (c, next) => {
    const denied = editorRequired(store, c.get("principal"), c.req.param("space")!);
    if (denied) return failed(c, denied);
    await next();
  };
  space.post("/members/:id", async c => {
    const input = await body(c, z.strictObject({ role: z.enum(["viewer", "editor"]) }));
    if (!input.ok) return input.response;
    const result = setMemberRole(store, c.get("principal"), c.req.param("space")!, c.req.param("id"), input.value.role);
    return result.ok ? c.json(result) : failed(c, result);
  });
  const file = (c: Context<Env>) => store.space(c.req.param("space") ?? "");
  /** The space's reader, pinned when the query names a change with `at`. */
  const reading = (c: Context<Env>): { ok: true; reader: SpaceReader } | Failure => {
    const current = file(c);
    if (!current) return fail(404, "not_found", "No such space.");
    const raw = c.req.query("at");
    if (raw === undefined) return readerAt(store, current, undefined);
    const at = PinSchema.safeParse(raw);
    return at.success ? readerAt(store, current, at.data) : fail(400, "invalid", "`at` is a change number from the space's log.");
  };
  space.get("/", (c) => {
    const current = file(c);
    const reader = current && readerOf(current);
    return reader ? c.json({ name: current.name, sources: reader.count("source"), entries: reader.count("entry") }) : c.notFound();
  });
  space.post("/rename", writable, async c => {
    const who = c.get("principal");
    if (who.kind !== "person" || !who.owner) return failed(c, fail(403, "owner_only", "Only the owner can rename a space."));
    const input = await body(c, z.strictObject({ title: SpaceTitle }));
    if (!input.ok) return input.response;
    const name = c.req.param("space")!;
    store.setSpaceTitle(name, input.value.title, { actor: `person:${who.person}`, at: now() });
    return c.json({ name, title: input.value.title });
  });
  space.get("/memory", c => c.json({ memory: store.memoryMode(c.req.param("space")!) }));
  space.post("/memory", writable, async c => {
    const who = c.get("principal");
    if (who.kind !== "person" || !who.owner) return failed(c, fail(403, "owner_only", "Only the owner can change memory mode."));
    const input = await body(c, z.strictObject({ memory: MemoryModeSchema }));
    if (!input.ok) return input.response;
    store.setMemoryMode(c.req.param("space")!, input.value.memory, { actor: `person:${who.person}`, at: now() });
    return c.json(input.value);
  });
  /** The first page carries the entries and review. A change invalidates every continuation. */
  space.get("/all", (c) => {
    const current = file(c);
    if (!current) return c.notFound();
    const query = BrowseQuery.safeParse(c.req.query());
    if (!query.success) return failed(c, fail(400, "invalid", "Use a limit from 1 to 1000 and the cursor returned by the previous page."));
    const { limit, cursor } = query.data;
    const name = current.name;
    const principal = c.get("principal");
    const browsing = principal.kind === "person" && c.req.query("browse") === "1" ? principal : undefined;
    const classify = browsing ? readerOf(current).classify : undefined;
    const stale = () => failed(c, fail(409, "space_changed", "The space changed. Reload it from the first page."));
    const batchSize = limit ?? (cursor ? SOURCE_PAGE : 2 * SOURCE_PAGE);
    const page = (after: number) => {
      const { sources, messages, next } = store.sourcePage(name, after, batchSize);
      // Keep the validated JSON fast path unless this space has project rules to evaluate.
      const json = sources.map(({ id, json }) => {
        if (!json.endsWith("}")) throw new Error("Invalid source record.");
        const thread = messages.get(id);
        const exchange = thread?.length ? exchangeLines(thread) : undefined;
        const project = classify?.(JSON.parse(json), exchange ?? []);
        const label = project ? ',"project":' + JSON.stringify(project) : "";
        return json.slice(0, -1) + label + ',"exchange":' + (exchange ? JSON.stringify(exchange) : "[]") + "}";
      }).join(",");
      return { next, json };
    };
    const last = limit || cursor ? store.log(name, 0, 0).last : 0;
    if (cursor && cursor[0] !== last) return stale();
    const first = page(cursor?.[1] ?? 0);
    const next = first.next === null ? null : `${last}.${first.next}`;
    const entries = cursor ? undefined : views(current);
    const browse = browsing && !cursor ? (() => {
      const access = store.access();
      const members = audienceOf(access, name);
      const viewers = new Set(access.people.filter(p => p.viewerIn?.includes(name)).map(p => p.id));
      const owners = new Set(access.tokens.filter(t => t.owner && !t.revokedAt && t.spaces.includes(name)).map(t => t.person));
      const title = store.spaceTitle(name);
      return {
        ...(title === name ? {} : { title }),
        people: members.length,
        viewers: members.filter(id => viewers.has(id)),
        owners: members.filter(id => owners.has(id)),
        members,
        owner: Boolean(browsing.owner),
        memory: store.memoryMode(name),
        projects: Boolean(classify),
      };
    })() : undefined;
    const details = entries ? { entries, review: review(current, entries), withdrawn: current.withdrawn, browse } : {};
    // A different Node connection may have committed during the synchronous scan.
    if (file(c) !== current) return stale();
    const headers = { "Content-Type": "application/json" };
    const start = `{"name":${JSON.stringify(name)},"sources":[`;
    const end = "]," + JSON.stringify(limit || cursor ? { ...details, next } : details).slice(1);
    if (limit || cursor || first.next === null) return new Response(start + first.json + end, { headers });

    // Preserve the original one-response snapshot. Serialize each batch before reading the next.
    const encoder = new TextEncoder();
    const parts = [encoder.encode(start + first.json)];
    let after: number | null = first.next;
    while (after !== null) {
      const batch = page(after);
      if (!batch.json) return stale();
      parts.push(encoder.encode("," + batch.json));
      after = batch.next;
    }
    if (file(c) !== current) return stale();
    parts.push(encoder.encode(end));
    return new Response(new ReadableStream({
      start(controller) {
        for (const part of parts) controller.enqueue(part);
        controller.close();
      },
    }), { headers });
  });
  space.get("/sources", (c) => c.json({ sources: file(c)?.sources ?? [] }));
  space.get("/sources/:id", (c) => {
    const read = reading(c);
    if (!read.ok) return failed(c, read);
    const found = readSource(read.reader, c.req.param("id"));
    return found.ok ? c.json({ source: found.source, exchange: exchangeOf(read.reader, [found.source.id]).get(found.source.id) ?? [] }) : failed(c, found);
  });
  space.delete("/sources/:id", (c) => {
    const result = withdrawSource(store, c.get("principal"), c.req.param("space") ?? "", c.req.param("id"), now());
    return result.ok ? c.json(result) : failed(c, result);
  });
  function privateDestination(c: Context<Env>) {
    const principal = c.get("principal");
    const audience = audienceOf(store.access(), c.req.param("space") ?? "");
    return principal.kind === "person" && audience.length === 1 && audience[0] === principal.person;
  }
  space.get("/private-import", (c) => c.json({ allowed: privateDestination(c),
    personal: privateOwner(store.access(), c.req.param("space") ?? "") === c.get("principal").person }));
  function destinations(who: Principal) {
    const access = store.access();
    const grant = access.tokens.find(t => t.id === who.tokenId && !t.revokedAt && t.person === who.person);
    const viewer = access.people.find(p => p.id === who.person)?.viewerIn;
    if (who.kind !== "person" || !grant) return [];
    return grant.spaces.filter(space => who.spaces.includes(space) && !viewer?.includes(space)).map(space => {
      const readers = audienceOf(access, space);
      return { space, title: store.spaceTitle(space), readers, scope: digest(["bookmarks", space, who.tokenId, readers]) };
    });
  }
  api.get("/bookmarks", c => {
    const who = c.get("principal");
    return who.kind === "person" ? c.json({ person: who.person, destinations: destinations(who) })
      : failed(c, fail(403, "person_only", "Use a person login for browser bookmarks."));
  });
  space.post("/bookmarks", writable, async c => {
    const input = await body(c, z.strictObject({
      scope: z.string().length(64), via: z.enum(["browser", "bookmarks"]),
      items: z.array(AddSourceSchema.omit({ text: true }).strict()).min(1).max(8),
    }));
    if (!input.ok) return input.response;
    const who = c.get("principal");
    const name = c.req.param("space")!;
    const { scope, via, items } = input.value;
    if (who.kind !== "person") return failed(c, fail(403, "person_only", "Use a person login for browser bookmarks."));
    if (!destinations(who).some(d => d.space === name && d.scope === scope)) {
      return failed(c, fail(409, "audience_changed", "Space access changed. Review the bookmark destination again."));
    }
    const results = items.map(item => {
      const result = addSource(store, who, name, item, now(), { bookmark: via, skipRelated: true });
      return result.ok ? { status: result.status, id: result.source.id } : { status: "refused", code: result.code };
    });
    return c.json({ results });
  });
  // Bind an approved destination to the exact agent grant and readers without listing people to agents.
  function captureScope(c: Context<Env>) {
    const who = c.get("principal");
    if (who.kind !== "agent") return null;
    const name = c.req.param("space")!;
    const access = store.access();
    if (!access.tokens.some(t => t.id === who.tokenId && !t.revokedAt && t.spaces.includes(name)) || editorRequired(store, who, name)) return null;
    const readers = audienceOf(access, name);
    return { agent: who.agent, readers: readers.length, scope: digest([name, who.tokenId, readers]) };
  }
  space.get("/autosave", writable, c => {
    const scope = captureScope(c);
    return scope ? c.json(scope) : failed(c, fail(403, "agent_only", "Use the connected agent's token."));
  });
  space.post("/autosave", writable, async c => {
    const input = await body(c, z.strictObject({
      scope: z.string().min(1).max(128), channel: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/),
      links: z.array(z.strictObject({
        url: AddSourceSchema.shape.url.regex(/^https?:\/\//i), words: z.string().trim().min(1).max(600).optional(),
      })).min(1).max(20),
    }));
    if (!input.ok) return input.response;
    const scope = captureScope(c);
    if (!scope || scope.scope !== input.value.scope) return failed(c, fail(409, "audience_changed", "Review the agent's autosave destination."));
    const { channel, links } = input.value;
    let saved = 0, unchanged = 0, refused = 0;
    for (const link of links) {
      const result = addSource(store, c.get("principal"), c.req.param("space")!, {
        url: link.url, ...(link.words ? { note: link.words } : { tags: ["via-" + channel] }),
      }, now(), { reportedVia: channel, skipRelated: true });
      if (!result.ok) refused++;
      else if (result.status === "unchanged") unchanged++;
      else saved++;
    }
    return c.json({ saved, unchanged, refused });
  });
  space.post("/private-import", writable, async (c) => {
    const input = await body(c, AddSourceSchema);
    if (!input.ok) return input.response;
    if (!privateDestination(c)) return failed(c, fail(403, "private_only", "Import requires a space only you can read."));
    const result = addSource(store, c.get("principal"), c.req.param("space") ?? "", input.value, now(), { privateImport: true });
    return result.ok ? c.json(result) : failed(c, result);
  });
  space.post("/contributions", writable, async c => {
    const input = await body(c, Contribution);
    if (!input.ok) return input.response;
    const result = contribute(store, c.get("principal"), c.req.param("space")!, input.value, now());
    return result.ok ? c.json(result) : failed(c, result);
  });
  space.post("/insights", async c => {
    const input = await body(c, Insight);
    if (!input.ok) return input.response;
    const result = await explore(store, c.get("principal"), c.req.param("space")!, input.value);
    return result.ok ? c.json(result) : failed(c, result);
  });
  space.post("/sources", writable, async (c) => {
    const input = await body(c, AddSourceSchema);
    if (!input.ok) return input.response;
    const result = addSource(store, c.get("principal"), c.req.param("space") ?? "", input.value, now());
    return result.ok ? c.json(result) : failed(c, result);
  });
  space.get("/search", async (c) => {
    const at = PinSchema.optional().safeParse(c.req.query("at"));
    if (!at.success) return failed(c, fail(400, "invalid", "`at` is a change number from the space's log."));
    const query = c.req.query("q") ?? "";
    const limit = Number(c.req.query("limit") ?? 20);
    const tags = tagsFrom(c.req.queries("tag") ?? []);
    if (!tags.ok) return failed(c, tags);
    const read = await rankedRead(store, c.get("principal"), c.req.param("space") ?? "", at.data, query,
      reader => search(reader, query, Number.isInteger(limit) && limit > 0 ? Math.min(limit, 50) : 20, tags.tags));
    return read.ok ? c.json(read.value) : failed(c, read);
  });
  /** Tags are current: these routes take no `at`. People and agents tag; only a person renames. */
  space.post("/sources/:id/tags", writable, async (c) => {
    const input = await body(c, TagRequestSchema);
    if (!input.ok) return input.response;
    const result = tagSource(store, c.get("principal"), c.req.param("space") ?? "", c.req.param("id"), input.value, now());
    return result.ok ? c.json(result) : failed(c, result);
  });
  space.get("/tags", (c) => {
    const current = file(c);
    return current ? c.json({ tags: readerOf(current).tagCounts() }) : c.notFound();
  });
  space.post("/tags/rename", writable, async (c) => {
    const input = await body(c, RenameTagSchema);
    if (!input.ok) return input.response;
    const result = renameTag(store, c.get("principal"), c.req.param("space") ?? "", input.value, now());
    return result.ok ? c.json(result) : failed(c, result);
  });
  space.get("/entries", (c) => {
    const current = file(c);
    return current ? c.json({ entries: views(current).map(entrySummary) }) : c.notFound();
  });
  space.get("/entries/:id", (c) => {
    const read = reading(c);
    if (!read.ok) return failed(c, read);
    const entry = entryView(read.reader, c.req.param("id"));
    return entry ? c.json({ entry }) : failed(c, { status: 404, code: "not_found", message: `No entry ${c.req.param("id")} here.` });
  });
  /** The change log: which records changed, how, when and by whom, never what they say. */
  space.get("/log", (c) => {
    const input = LogQuerySchema.safeParse({ since: c.req.query("since"), limit: c.req.query("limit") });
    if (!input.success) return failed(c, { status: 400, code: "invalid", message: z.prettifyError(input.error) });
    return c.json(store.log(c.req.param("space") ?? "", input.data.since, input.data.limit));
  });
  space.post("/writes", writable, async (c) => {
    const input = await body(c, WriteRequestSchema);
    if (!input.ok) return input.response;
    const result = write(store, c.get("principal"), c.req.param("space") ?? "", input.value, now());
    return result.ok ? c.json(result) : failed(c, result);
  });
  space.get("/review", (c) => {
    const current = file(c);
    return c.json({ items: current ? review(current) : [] });
  });
  space.post("/context", async (c) => {
    const input = await body(c, ContextRequestSchema);
    if (!input.ok) return input.response;
    const read = await rankedRead(store, c.get("principal"), c.req.param("space") ?? "", input.value.at, input.value.task,
      reader => context(reader, input.value));
    return read.ok ? c.json(read.value) : failed(c, read);
  });
  /** Routes: only people use these. An agent token gets 403 from each, so an agent can't start, consent to or feed one. */
  const name = (c: Context<Env>) => c.req.param("space") ?? "";
  const answer = (c: Context<Env>, result: { ok: true } | Failure) => (result.ok ? c.json(result) : failed(c, result));
  space.get("/routes", (c) => {
    const current = file(c);
    if (c.get("principal").kind !== "person") return failed(c, { status: 403, code: "people_route", message: "Only a person can list routes." });
    return current ? c.json({ routes: listRoutes(store, current) }) : c.notFound();
  });
  space.post("/routes/preview", async (c) => {
    const input = await body(c, RouteRequestSchema);
    return input.ok ? answer(c, previewRoute(store, c.get("principal"), name(c), input.value, now())) : input.response;
  });
  space.post("/routes", writable, async (c) => {
    const input = await body(c, RouteRequestSchema);
    return input.ok ? answer(c, createRoute(store, c.get("principal"), name(c), input.value, now())) : input.response;
  });
  space.post("/routes/:id/consent", writable, async (c) => {
    const input = await body(c, z.object({ version: z.number().int().min(1) }));
    return input.ok ? answer(c, consentRoute(store, c.get("principal"), name(c), c.req.param("id"), input.value.version, now())) : input.response;
  });
  space.post("/routes/:id/stop", (c) => answer(c, stopRoute(store, c.get("principal"), name(c), c.req.param("id"), now())));
  space.delete("/routes/:id", (c) => answer(c, withdrawRoute(store, c.get("principal"), name(c), c.req.param("id"), now())));
  space.post("/routes/:id/events", writable, async (c) => {
    const input = await body(c, z.object({ events: z.array(SharedEventSchema).max(500) }));
    return input.ok ? answer(c, receiveEvents(store, c.get("principal"), name(c), c.req.param("id"), input.value.events, now())) : input.response;
  });
  space.post("/events", writable, async (c) => {
    const input = await body(c, z.strictObject({ events: z.array(SharedEventSchema).min(1).max(500) }));
    if (!input.ok) return input.response;
    const { events } = input.value;
    const route = events[0]!.route;
    if (events.some(event => event.route !== route)) return failed(c, fail(400, "mixed_routes", "Send one route per batch."));
    return answer(c, receiveEvents(store, c.get("principal"), name(c), route, events, now(), { unordered: true }));
  });
  space.delete("/messages/:id", (c) => answer(c, withdrawMessage(store, c.get("principal"), name(c), c.req.param("id"), now())));
  api.route("/spaces/:space", space);
  app.route("/v1", api);

  const mcp = createMcpHandler(async (ctx) => {
    const who = authenticate(store.access(), ctx.authInfo?.token ?? null);
    if (!who.ok || who.principal.kind !== "agent") throw new Error("An agent token is required.");
    return createSpaceMcp(store, who.principal, options.version);
  });
  app.all("/mcp", async (c) => {
    const token = bearer(c.req.header("authorization"));
    const keys = authKeys(c, token);
    const wait = limits.auth.wait(keys);
    if (wait) return tooMany(c, wait);
    if (isAdmin(token, options.adminHash)) return failed(c, { status: 403, code: "admin_token", message: "The admin token is never accepted at /mcp. Issue an agent token." });
    const who = authenticate(store.access(), token);
    if (!who.ok) {
      limits.auth.fail(keys);
      return failed(c, who);
    }
    if (who.principal.kind !== "agent") return failed(c, { status: 403, code: "agent_token_required", message: "/mcp takes agent tokens only. Issue one with `secondary space admin token <person> --agent <name>`." });
    return mcp.fetch(c.req.raw, { authInfo: { token: token ?? "", clientId: who.principal.tokenId, scopes: who.principal.spaces } });
  });
  return app;
}
