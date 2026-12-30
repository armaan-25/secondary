// This machine's side of every route: which conversation it reads, who each sender is, how far it
// has read, and the outbox of messages waiting for the space server. It lives in a server-specific
// capture database, written only by this CLI. The outbox is the record of what still has to be sent, so
// it isn't in the rebuildable index. Capturing appends to the outbox and moves the cursor in one
// transaction: a crash either keeps both or neither, so a message is never skipped or queued twice.
// A row's words are kept only while it waits. Once delivered, cancelled or failed its body is emptied,
// and the row stays for counts and so the same message is never queued again.
import { classify, digest, type LocalEvent, type Mode, ModeSchema, type Previous, type RouteRule, type SharedEvent, SharedEventSchema } from "@secondary/knowledge";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";

/** After this many failed tries to reach the server, a message stops being retried and shows as failed. */
export const MAX_ATTEMPTS = 20;

const PreviousSchema = z.object({ author: z.string().nullable(), at: z.string(), event: z.string().nullable(), kind: z.enum(["link", "explanation", "reply"]).nullable() });

export const LocalRouteSchema = z.object({
  id: z.string(),
  space: z.string(),
  label: z.string(),
  channel: z.string(),
  account: z.string(),
  conversation: z.string(),
  self: z.string(),
  handles: z.record(z.string(), z.string()),
  mode: ModeSchema,
  explainWithinSeconds: z.number(),
  startAt: z.string(),
  cursor: z.string().nullable(),
  participants: z.array(z.string()).nullable(),
  previous: PreviousSchema.nullable(),
  state: z.enum(["on", "paused", "participants_changed", "stopped"]),
  lastScanAt: z.string().nullable(),
  lastScanError: z.string().nullable(),
  lastDeliveryAt: z.string().nullable(),
  lastDeliveryError: z.string().nullable(),
  kept: z.record(z.string(), z.number()),
});
export type LocalRoute = z.infer<typeof LocalRouteSchema>;

export type NewRoute = Pick<LocalRoute, "id" | "space" | "label" | "channel" | "account" | "conversation" | "self" | "handles" | "explainWithinSeconds" | "startAt" | "cursor" | "participants"> & { mode: Mode };

/** What a route's owner sees: counts and times, never a message's words. */
type Timing = { everySeconds: number | null; lastSyncAt: string | null; lastSuccessAt: string | null; nextEligibleAt: string | null };
export type RouteStatus = Timing & Omit<LocalRoute, "previous" | "handles" | "account" | "conversation" | "participants"> & { pending: number; delivered: number; cancelled: number; failed: number; lastCancel: string | null };

/** What the space server said about one delivered message. `held` keeps it waiting; `refused` cancels it. */
export const ReceiptSchema = z.union([
  z.object({ id: z.string(), status: z.enum(["accepted", "duplicate", "updated"]) }),
  z.object({ id: z.string(), status: z.enum(["held", "refused"]), code: z.string() }),
]);
export type Receipt = z.infer<typeof ReceiptSchema>;

const JSON_COLUMNS = ["handles", "participants", "previous", "kept"] as const;

export type RouteStore = ReturnType<typeof openRouteStore>;

export function openRouteStore(file: string) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA fullfsync = ON;
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS routes (
      id TEXT PRIMARY KEY, space TEXT NOT NULL, label TEXT NOT NULL, channel TEXT NOT NULL, account TEXT NOT NULL, conversation TEXT NOT NULL,
      self TEXT NOT NULL, handles TEXT NOT NULL, mode TEXT NOT NULL, explainWithinSeconds INTEGER NOT NULL, startAt TEXT NOT NULL,
      cursor TEXT, participants TEXT, previous TEXT, state TEXT NOT NULL DEFAULT 'on',
      lastScanAt TEXT, lastScanError TEXT, lastDeliveryAt TEXT, lastDeliveryError TEXT, kept TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS route_sync (
      route TEXT PRIMARY KEY, everySeconds INTEGER, lastSyncAt TEXT, lastSuccessAt TEXT
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS seen (route TEXT NOT NULL, local TEXT NOT NULL, shared TEXT, PRIMARY KEY (route, local));
    CREATE TABLE IF NOT EXISTS private_start (scope TEXT PRIMARY KEY, since INTEGER NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS revisions (
      route TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, identity TEXT NOT NULL, previous TEXT,
      PRIMARY KEY (route, id)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS outbox (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, route TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, code TEXT, UNIQUE (route, id)
    );
    CREATE INDEX IF NOT EXISTS outbox_route_state ON outbox(route, state, seq);
    CREATE INDEX IF NOT EXISTS routes_conversation ON routes(channel, account, conversation);
  `);
  /** Drops pages that still hold emptied bodies from the write-ahead log. */
  const flush = () => void db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  function transaction<Args extends unknown[], Result>(change: (...args: Args) => Result) {
    return (...args: Args): Result => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = change(...args);
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    };
  }
  const sql = {
    all: db.prepare("SELECT * FROM routes ORDER BY rowid"),
    matching: db.prepare("SELECT * FROM routes WHERE channel = ? AND account = ? AND conversation = ? AND state IN ('on', 'paused') ORDER BY rowid"),
    suspend: db.prepare("UPDATE routes SET state = 'paused', previous = NULL WHERE id = ? AND state = 'on'"),
    resume: db.prepare("UPDATE routes SET state = 'on', startAt = ?, cursor = coalesce(?, cursor) WHERE id = ? AND state = 'paused'"),
    one: db.prepare("SELECT * FROM routes WHERE id = ?"),
    add: db.prepare(`INSERT INTO routes (id, space, label, channel, account, conversation, self, handles, mode, explainWithinSeconds, startAt, cursor, participants)
      VALUES (@id, @space, @label, @channel, @account, @conversation, @self, @handles, @mode, @explainWithinSeconds, @startAt, @cursor, @participants)`),
    seen: db.prepare("SELECT shared FROM seen WHERE route = ? AND local = ?"),
    recent: db.prepare("SELECT local FROM seen WHERE route = ? ORDER BY rowid DESC LIMIT 500"),
    startPrivate: db.prepare("INSERT OR IGNORE INTO private_start(scope, since) VALUES (?, ?)"),
    privateSince: db.prepare("SELECT since FROM private_start WHERE scope = ?"),
    see: db.prepare("INSERT OR IGNORE INTO seen (route, local, shared) VALUES (?, ?, ?)"),
    forget: db.prepare("UPDATE seen SET shared = NULL WHERE route = ? AND local = ?"),
    revision: db.prepare("SELECT revision, identity, previous FROM revisions WHERE route = ? AND id = ?"),
    remember: db.prepare("INSERT INTO revisions VALUES (?, ?, ?, ?, ?)"),
    revised: db.prepare("UPDATE revisions SET revision = ? WHERE route = ? AND id = ?"),
    edit: db.prepare("UPDATE outbox SET body = ?, state = 'pending', attempts = 0, code = NULL WHERE route = ? AND id = ? AND state != 'cancelled'"),
    queue: db.prepare("INSERT OR IGNORE INTO outbox (route, id, body) VALUES (?, ?, ?)"),
    advance: db.prepare("UPDATE routes SET previous = ?, cursor = coalesce(?, cursor), kept = ? WHERE id = ?"),
    scanned: db.prepare("UPDATE routes SET lastScanAt = ?, lastScanError = ? WHERE id = ?"),
    state: db.prepare("UPDATE routes SET state = ? WHERE id = ? AND state != 'stopped'"),
    timing: db.prepare("SELECT everySeconds, lastSyncAt, lastSuccessAt FROM route_sync WHERE route = ?"),
    schedule: db.prepare(`INSERT INTO route_sync (route, everySeconds) VALUES (?, ?)
      ON CONFLICT(route) DO UPDATE SET everySeconds = excluded.everySeconds`),
    sync: db.prepare(`INSERT INTO route_sync (route, lastSyncAt, lastSuccessAt) VALUES (?, ?, ?)
      ON CONFLICT(route) DO UPDATE SET
        lastSyncAt = max(coalesce(lastSyncAt, ''), excluded.lastSyncAt),
        lastSuccessAt = CASE WHEN excluded.lastSuccessAt > coalesce(lastSuccessAt, '')
          THEN excluded.lastSuccessAt ELSE lastSuccessAt END`),
    waiting: db.prepare("SELECT 1 FROM outbox WHERE route = ? AND state = 'pending' LIMIT 1"),
    active: db.prepare("SELECT id, space FROM routes WHERE state = 'on'"),
    pending: db.prepare("SELECT seq, body FROM outbox WHERE route = ? AND state = 'pending' ORDER BY seq LIMIT ?"),
    settle: db.prepare("UPDATE outbox SET state = ?, code = ?, body = '' WHERE route = ? AND id = ? AND state = 'pending' AND json_extract(nullif(body, ''), '$.revision') = ?"),
    cancelAll: db.prepare("UPDATE outbox SET state = 'cancelled', code = ?, body = '' WHERE route = ? AND state = 'pending'"),
    tried: db.prepare("UPDATE outbox SET attempts = attempts + 1, code = ? WHERE route = ? AND id = ? AND state = 'pending' AND json_extract(nullif(body, ''), '$.revision') = ? RETURNING attempts"),
    delivered: db.prepare("UPDATE routes SET lastDeliveryAt = ?, lastDeliveryError = NULL WHERE id = ?"),
    deliveryError: db.prepare("UPDATE routes SET lastDeliveryError = ? WHERE id = ?"),
    counts: db.prepare("SELECT state, count(*) AS n FROM outbox WHERE route = ? GROUP BY state"),
    lastCancel: db.prepare("SELECT code FROM outbox WHERE route = ? AND state = 'cancelled' ORDER BY seq DESC LIMIT 1"),
  };

  function timing(id: string): Timing {
    const row = sql.timing.get(id);
    const everySeconds = typeof row?.everySeconds === "number" ? row.everySeconds : null;
    const lastSyncAt = typeof row?.lastSyncAt === "string" ? row.lastSyncAt : null;
    const lastSuccessAt = typeof row?.lastSuccessAt === "string" ? row.lastSuccessAt : null;
    const nextEligibleAt = everySeconds && lastSyncAt ? new Date(Date.parse(lastSyncAt) + everySeconds * 1000).toISOString() : null;
    return { everySeconds, lastSyncAt, lastSuccessAt, nextEligibleAt };
  }

  const parse = (row: unknown): LocalRoute => {
    const raw = z.record(z.string(), z.unknown()).parse(row);
    for (const column of JSON_COLUMNS) if (typeof raw[column] === "string") raw[column] = JSON.parse(raw[column]);
    return LocalRouteSchema.parse(raw);
  };
  const get = (id: string): LocalRoute | null => {
    const row = sql.one.get(id);
    return row ? parse(row) : null;
  };
  const rule = (route: LocalRoute): RouteRule => ({ route: route.id, channel: route.channel, mode: route.mode, explainWithinSeconds: route.explainWithinSeconds, startAt: route.startAt, self: route.self, handles: route.handles });

  // Older rows have only the edit fingerprint. A deletion can omit links and reply targets.
  const identity = (event: LocalEvent) => digest([event.channel, event.account, event.conversation, event.sender, event.at, event.links, event.replyTo, ...(event.thread ? [event.thread] : [])]);
  const origin = (event: LocalEvent) => digest([event.channel, event.account, event.conversation, event.sender, event.at]);
  const capture = transaction((id: string, events: readonly LocalEvent[], cursor: string | null) => {
    const route = get(id);
    if (!route || route.state !== "on" || (cursor !== null && Number(cursor) <= Number(route.cursor))) return { shared: 0, kept: 0 };
    let previous: Previous | null = route.previous;
    const kept: Record<string, number> = { ...route.kept };
    let shared = 0;
    let privately = 0;
    const policy = rule(route);
    const sharedId = (local: string) => {
      const value = sql.seen.get(id, local)?.shared;
      return typeof value === "string" ? value : undefined;
    };
    for (const event of events) {
      const seen = sql.seen.get(id, event.id);
      if (seen) {
        if (!event.revision || typeof seen.shared !== "string") continue;
        const last = sql.revision.get(id, seen.shared);
        if (!last || event.revision <= Number(last.revision)) continue;
        const [original, sender] = String(last.identity).split(".");
        if (event.deleted ? origin(event) !== sender : identity(event) !== original) continue;
        const prior = PreviousSchema.nullable().parse(JSON.parse(String(last.previous)));
        const edit = classify(policy, prior, event, sharedId);
        if (!("shared" in edit) || edit.shared.id !== seen.shared) continue;
        if (sql.edit.run(JSON.stringify(edit.shared), id, seen.shared).changes) {
          sql.revised.run(event.revision, id, seen.shared);
          if (event.deleted) {
            sql.forget.run(id, event.id);
            if (previous?.event === seen.shared) previous = null;
          }
          shared++;
        }
        continue;
      }
      const out = classify(policy, previous, event, sharedId);
      if ("shared" in out) {
        sql.see.run(route.id, event.id, out.shared.id);
        sql.queue.run(route.id, out.shared.id, JSON.stringify(out.shared));
        if (route.channel !== "messages") sql.remember.run(id, out.shared.id, event.revision, identity(event) + "." + origin(event), JSON.stringify(previous));
        shared++;
      } else {
        sql.see.run(route.id, event.id, null);
        kept[out.private] = (kept[out.private] ?? 0) + 1;
        privately++;
      }
      previous = out.previous;
    }
    sql.advance.run(JSON.stringify(previous), cursor, JSON.stringify(kept), route.id);
    return { shared, kept: privately };
  });

  /** Records what the server said. Anything accepted is done; anything refused is cancelled for good, and a stopped route stops here too. */
  const ack = transaction((id: string, receipts: readonly Receipt[], at: string, sent: readonly SharedEvent[]) => {
    let delivered = 0;
    let refused = 0;
    let stopped = false;
    let held: string | null = null;
    const revisions = new Map(sent.map(event => [event.id, event.revision]));
    for (const receipt of receipts) {
      const revision = revisions.get(receipt.id);
      if (revision === undefined) continue;
      if (receipt.status === "held") {
        held = receipt.code;
        continue;
      }
      if (receipt.status === "refused") {
        refused += Number(sql.settle.run("cancelled", receipt.code, id, receipt.id, revision).changes);
        if (receipt.code === "route_stopped") stopped = true;
        continue;
      }
      delivered += Number(sql.settle.run("delivered", null, id, receipt.id, revision).changes);
    }
    let cleared = delivered + refused;
    if (stopped) {
      sql.state.run("stopped", id);
      cleared += Number(sql.cancelAll.run("route_stopped", id).changes);
    }
    if (delivered) sql.delivered.run(at, id);
    if (held) sql.deliveryError.run(held, id);
    return { delivered, refused, held: held !== null, cleared };
  });

  /** A batch failure must never exhaust retries for a later batch that hasn't been sent. */
  const tried = transaction((id: string, code: string, events: readonly SharedEvent[]): number => {
    let cleared = 0;
    for (const event of events) {
      const row = sql.tried.get(code, id, event.id, event.revision);
      if (row && Number(row.attempts) >= MAX_ATTEMPTS) cleared += Number(sql.settle.run("failed", code, id, event.id, event.revision).changes);
    }
    return cleared;
  });

  const stop = transaction((id: string): number => {
    sql.state.run("stopped", id);
    return Number(sql.cancelAll.run("stopped_here", id).changes);
  });

  return {
    add(route: NewRoute): LocalRoute {
      const existing = get(route.id);
      if (existing) return existing;
      sql.add.run({ ...route, handles: JSON.stringify(route.handles), participants: route.participants ? JSON.stringify(route.participants) : null });
      const added = get(route.id);
      if (!added) throw new Error(`Route ${route.id} wasn't saved.`);
      return added;
    },
    get,
    recentIds: (id: string) => sql.recent.all(id).map(row => String(row.local)),
    hasImported: (scope: string, key: string) => Boolean(sql.seen.get("private:" + scope, digest(key))),
    privateSince: transaction((scope: string, now: number) => {
      sql.startPrivate.run(scope, now);
      return z.number().int().positive().parse(sql.privateSince.get(scope)?.since);
    }),
    markImported: transaction((scope: string, keys: string[]) => {
      for (const key of keys) sql.see.run("private:" + scope, digest(key), null);
    }),
    list: (): LocalRoute[] => sql.all.all().map(parse),
    /** A paused route still claims the conversation so it cannot fall into a private import. */
    forConversation: (channel: string, account: string, conversation: string): LocalRoute[] =>
      sql.matching.all(channel, account, conversation).map(parse),
    suspend: (id: string) => Boolean(sql.suspend.run(id).changes),
    resume: (id: string, startAt: string, cursor: string | null) => Boolean(sql.resume.run(startAt, cursor, id).changes),
    capture(id: string, events: readonly LocalEvent[], cursor: string | null) {
      const result = capture(id, events, cursor);
      if (result.shared && events.some(e => e.deleted)) flush();
      return result;
    },
    scanned: (id: string, at: string, error: string | null) => void sql.scanned.run(at, error, id),
    pause: (id: string) => void sql.state.run("participants_changed", id),
    /** Stops reading here and cancels what was waiting. The server's own stop is separate. */
    stop(id: string): void {
      if (stop(id)) flush();
    },
    /** Messages waiting to be sent, oldest first, grouped by route, at most `limit` per route. */
    pending(limit = 500, skip?: ReadonlySet<string>, selected?: ReadonlySet<string>): { route: string; space: string; events: SharedEvent[] }[] {
      const groups = [];
      for (const row of sql.active.all()) {
        const route = String(row.id);
        if (skip?.has(route) || (selected && !selected.has(route))) continue;
        const rows = sql.pending.all(route, limit);
        if (!rows[0]) continue;
        const events = rows.map(item => SharedEventSchema.parse(JSON.parse(String(item.body))));
        groups.push({ first: Number(rows[0].seq), batch: { route, space: String(row.space), events } });
      }
      return groups.sort((a, b) => a.first - b.first).map(group => group.batch);
    },
    ack(id: string, receipts: readonly Receipt[], at: string, sent: readonly SharedEvent[]) {
      const { cleared, ...result } = ack(id, receipts, at, sent);
      if (cleared) flush();
      return result;
    },
    /**
     * The server couldn't be asked. A connection or server error counts as a try; a refused token
     * doesn't, because trying again can't help until the person logs in again, and the work waits.
     */
    failed(id: string, code: string, counts: boolean, events: readonly SharedEvent[]) {
      if (counts && tried(id, code, events)) flush();
      sql.deliveryError.run(code, id);
    },
    setSchedule(id: string, seconds: number | null) {
      const route = get(id);
      if (!route || route.state === "stopped") throw Error("No active local route with that id.");
      sql.schedule.run(id, seconds);
      return timing(id);
    },
    syncPlan(now: number, only?: string) {
      const selected = new Set<string>();
      for (const row of sql.active.all()) {
        const id = String(row.id);
        const { everySeconds, nextEligibleAt } = timing(id);
        if (only ? only === id : everySeconds !== 0 && (!nextEligibleAt || Date.parse(nextEligibleAt) <= now)) selected.add(id);
      }
      return selected;
    },
    synced: transaction((routes: Set<string>, incomplete: Set<string>, at: string) => {
      for (const id of routes) sql.sync.run(id, at, incomplete.has(id) || sql.waiting.get(id) ? null : at);
    }),
    status(): RouteStatus[] {
      return sql.all.all().map((row) => {
        const { previous: _p, handles: _h, account: _a, conversation: _c, participants: _people, ...route } = parse(row);
        const counts = Object.fromEntries(sql.counts.all(route.id).map((r) => { const c = z.object({ state: z.string(), n: z.number() }).parse(r); return [c.state, c.n]; }));
        const cancel = z.object({ code: z.string().nullable() }).optional().parse(sql.lastCancel.get(route.id));
        const times = timing(route.id);
        if (route.state !== "on") times.nextEligibleAt = null;
        return { ...route, ...times, pending: counts.pending ?? 0, delivered: counts.delivered ?? 0, cancelled: counts.cancelled ?? 0, failed: counts.failed ?? 0, lastCancel: cancel?.code ?? null };
      });
    },
    close: (): void => void db.close(),
  };
}
