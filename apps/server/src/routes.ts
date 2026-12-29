// Routes: a standing, two-person agreement to share one conversation into one space. The server
// keeps the agreement and is the only place that accepts its messages. A route's status is computed
// on every request from its consents and the space's current audience, never stored, so a new
// member of the space pauses it on the next delivery without anyone remembering to.
import { randomBytes } from "node:crypto";
import { ModeSchema, PersonIdSchema, type SharedEvent, scrubText } from "@secondary/knowledge";
import { z } from "zod";
import { actorOf, type Principal } from "./access";
import { type Draft, draft } from "./draft";
import { eraseMessages, type Failure, fail, newSource, normalUrl, settleErasure, withdrawSources } from "./spaces";
import type { AccessFile, LedgerLine, Occurrence, Route, SpaceFile, SpaceReader, Source, Store } from "./store";

export type RouteStatus = "active" | "waiting_for_consent" | "audience_changed" | "stopped";

/** Everyone who can read a space now: the person behind every token for it that isn't revoked. */
export function audienceOf(access: AccessFile, space: string): string[] {
  return [...new Set(access.tokens.filter((t) => !t.revokedAt && t.spaces.includes(space)).map((t) => t.person))].sort();
}

export function routeStatus(route: Route, audience: readonly string[]): RouteStatus {
  if (route.stopped) return "stopped";
  if (route.audience.join() !== audience.join()) return "audience_changed";
  return route.participants.every((p) => route.consents[p] === route.version) ? "active" : "waiting_for_consent";
}

/** What a route shares, in the words the preview and the consent show. */
export const FIELDS = ["who sent it", "when it was sent", "its text, with credentials removed", "its links", "which shared message it answers"];

export const RouteRequestSchema = z.object({
  with: PersonIdSchema,
  channel: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  label: z.string().trim().max(200).default(""),
  mode: ModeSchema.default("links-and-replies"),
  explainWithinSeconds: z.number().int().min(10).max(600).default(120),
});
type RouteRequest = z.output<typeof RouteRequestSchema>;

type Person = Extract<Principal, { kind: "person" }>;
const asPerson = (principal: Principal): Person | Failure => (principal.kind === "person" ? principal : fail(403, "people_route", "Only a person can preview, consent to, stop, withdraw or deliver a route. An agent can't."));

function checkRequest(store: Store, principal: Person, space: string, input: RouteRequest): { audience: string[] } | Failure {
  const audience = audienceOf(store.access(), space);
  if (input.with === principal.person) return fail(400, "invalid", "A route is between you and someone else.");
  if (!audience.includes(input.with)) return fail(400, "not_in_space", `${input.with} has no access to ${space}. A route shares only with people already in the space.`);
  return { audience };
}

/** What creating the route would do. It writes nothing. */
export function previewRoute(store: Store, principal: Principal, space: string, input: RouteRequest, now: string) {
  const who = asPerson(principal);
  if ("ok" in who) return who;
  const checked = checkRequest(store, who, space, input);
  if ("ok" in checked) return checked;
  return {
    ok: true as const,
    space,
    participants: [who.person, input.with],
    publisher: who.person,
    audience: checked.audience,
    fields: FIELDS,
    mode: input.mode,
    explainWithinSeconds: input.mode === "with-explanations" ? input.explainWithinSeconds : null,
    startsAt: `when ${input.with} consents (after ${now}); nothing earlier is shared`,
    warnings: [
      ...(checked.audience.length > 2 ? [`Everyone in ${space} can read what this route shares: ${checked.audience.join(", ")}.`] : []),
      ...(input.mode === "with-explanations" ? [`The next message from the same person within ${input.explainWithinSeconds} seconds of a link, with nothing between and no link of its own, is shared as its explanation, even if it's about something else.`] : []),
    ],
  };
}

export type RouteView = Route & { status: RouteStatus };
const view = (route: Route, audience: readonly string[]): RouteView => ({ ...route, status: routeStatus(route, audience) });

export function createRoute(store: Store, principal: Principal, space: string, input: RouteRequest, now: string): { ok: true; route: RouteView } | Failure {
  const who = asPerson(principal);
  if ("ok" in who) return who;
  const checked = checkRequest(store, who, space, input);
  if ("ok" in checked) return checked;
  const route: Route = {
    id: `r-${randomBytes(6).toString("hex")}`,
    channel: input.channel,
    label: scrubText(input.label),
    participants: [who.person, input.with],
    publisher: who.person,
    mode: input.mode,
    explainWithinSeconds: input.mode === "with-explanations" ? input.explainWithinSeconds : 0,
    version: 1,
    audience: checked.audience,
    consents: { [who.person]: 1 },
    createdAt: now,
  };
  return store.changeSpace(space, () => ({ write: { put: { route: [route] } }, result: { ok: true as const, route: view(route, checked.audience) } }), { actor: actorOf(principal), at: now });
}

function participantRoute(reader: SpaceReader, principal: Principal, id: string): Route | Failure {
  const [route] = reader.get("route", [id]);
  if (!route) return fail(404, "not_found", `No route ${id} in ${reader.name}.`);
  if (!route.participants.includes(principal.person)) return fail(403, "not_participant", `Only ${route.participants.join(" and ")} can change route ${id}.`);
  return route;
}

/** Stops the route in the change, unless it already was. */
export function stopIn(change: Draft, route: Route, by: string, at: string): void {
  if (!route.stopped) change.put("route", { ...route, stopped: { by, at } });
}

/**
 * Stops the route and takes back everything it shared: its messages, and the sources it brought in,
 * found through the index. Nothing is left to take when it's done, so replaying it changes nothing.
 */
export function takeBackRoute(change: Draft, route: Route, by: string, at: string): { messages: string[]; sources: string[] } {
  const author = { kind: "person" as const, id: by };
  stopIn(change, route, by, at);
  const brought = change.reader.routed(route.id);
  const sources = brought.flatMap((item) => (item.kind === "source" ? [item.id] : []));
  const withdrawn = sources.length ? withdrawSources(change, sources, author, at) : [];
  const rest = eraseMessages(change, brought.flatMap((item) => (item.kind === "occurrence" ? [item.id] : [])), author, at);
  return { messages: [...withdrawn, ...rest], sources };
}

/**
 * Records a participant's consent to the version they previewed. If the space's audience changed
 * since, the route gets a new version with no consents, and the caller is told to look again.
 */
export function consentRoute(store: Store, principal: Principal, space: string, id: string, version: number, now: string): { ok: true; route: RouteView } | Failure {
  const who = asPerson(principal);
  if ("ok" in who) return who;
  const audience = audienceOf(store.access(), space);
  return store.changeSpace<{ ok: true; route: RouteView } | Failure>(space, (reader) => {
    const route = participantRoute(reader, principal, id);
    if ("ok" in route) return { result: route };
    if (route.stopped) return { result: fail(409, "route_stopped", `Route ${id} was stopped by ${route.stopped.by}. Create a new one to share again.`) };
    if (route.audience.join() !== audience.join()) {
      const next: Route = { ...route, version: route.version + 1, audience, consents: {} };
      delete next.activeSince;
      return { write: { put: { route: [next] } }, result: fail(409, "audience_changed", `Who can read ${space} changed. It's ${audience.join(", ")} now. Look at route ${id} again and consent to version ${next.version}.`, view(next, audience)) };
    }
    if (version !== route.version) return { result: fail(409, "stale_route", `Route ${id} is at version ${route.version}, not ${version}. Look at it again before consenting.`, view(route, audience)) };
    if (route.consents[principal.person] === version) return { result: { ok: true, route: view(route, audience) } };
    const consented: Route = { ...route, consents: { ...route.consents, [principal.person]: version } };
    const active = consented.participants.every((p) => consented.consents[p] === version);
    const next = active ? { ...consented, activeSince: now } : consented;
    return { write: { put: { route: [next] } }, result: { ok: true, route: view(next, audience) } };
  }, { actor: actorOf(principal), at: now });
}

/** Stops future sharing. What was shared stays until someone withdraws it. */
export function stopRoute(store: Store, principal: Principal, space: string, id: string, now: string): { ok: true; route: RouteView } | Failure {
  const who = asPerson(principal);
  if ("ok" in who) return who;
  const audience = audienceOf(store.access(), space);
  return store.changeSpace<{ ok: true; route: RouteView } | Failure>(space, (reader) => {
    const route = participantRoute(reader, principal, id);
    if ("ok" in route) return { result: route };
    if (route.stopped) return { result: { ok: true, route: view(route, audience) } };
    const next: Route = { ...route, stopped: { by: principal.person, at: now } };
    return { write: { put: { route: [next] } }, result: { ok: true, route: view(next, audience) } };
  }, { actor: actorOf(principal), at: now, removal: { op: "stop_route", space, id, by: principal.person, at: now } });
}

export function listRoutes(store: Store, file: SpaceFile): RouteView[] {
  const audience = audienceOf(store.access(), file.name);
  return file.routes.map((route) => view(route, audience));
}

/**
 * What happened to each delivered message. `held` means try again later (the route is waiting for
 * consent); `refused` means never (stopped, withdrawn, from before the route was on).
 */
export type Receipt = { id: string; status: "accepted" | "duplicate" | "updated" } | { id: string; status: "held" | "refused"; code: string };

/**
 * Accepts a batch of messages from a route's publisher, in order, in one transaction. A message is
 * identified by its id alone, so the same one from a second machine, or resent after a lost reply, is
 * a duplicate however its URL or text compare. The submitter is the token's person, never the body's.
 */
export function receiveEvents(store: Store, principal: Principal, space: string, id: string, events: readonly SharedEvent[], now: string, options?: { unordered: true }): { ok: true; status: RouteStatus; receipts: Receipt[] } | Failure {
  const who = asPerson(principal);
  if ("ok" in who) return who;
  const audience = audienceOf(store.access(), space);
  const removals: LedgerLine[] = [];
  const result = store.changeSpace<{ ok: true; status: RouteStatus; receipts: Receipt[] } | Failure>(space, (reader) => {
    const [route] = reader.get("route", [id]);
    if (!route) return { result: fail(404, "not_found", `No route ${id} in ${space}.`) };
    if (route.publisher !== principal.person) return { result: fail(403, "not_publisher", `Only ${route.publisher} delivers route ${id}.`) };
    const status = routeStatus(route, audience);
    const change = draft(reader);
    const apply = (event: SharedEvent) => {
      const receipt = receiveOne(change, route, status, event, principal, now);
      if (event.kind === "delete" && receipt.status === "updated") {
        removals.push({ op: "withdraw_message", space, id: event.id, route: route.id, by: principal.author, at: now });
      }
      return receipt;
    };
    const receipts = options?.unordered ? receiveUnordered(events, apply) : events.map(apply);
    return { write: change.change(), removals, result: { ok: true as const, status, receipts } };
  }, { actor: actorOf(principal), at: now });
  if (result.ok && events.some(e => e.kind === "delete") && !store.finishErasing()) {
    result.receipts = result.receipts.map((receipt, i) =>
      events[i]?.kind === "delete" && (receipt.status === "updated" || receipt.status === "duplicate")
        ? { id: receipt.id, status: "held", code: "erasing" } : receipt);
  }
  return result;
}

/** Follow reply links within a bounded batch. Receipts retain the caller's order. */
function receiveUnordered(events: readonly SharedEvent[], apply: (event: SharedEvent) => Receipt): Receipt[] {
  const positions = new Map<string, number>();
  events.forEach((event, i) => {
    const previous = positions.get(event.id);
    if (previous === undefined || events[previous]!.revision < event.revision) positions.set(event.id, i);
  });
  const receipts: Receipt[] = [];
  const visiting = new Set<number>();
  function visit(i: number) {
    if (receipts[i]) return;
    const event = events[i]!;
    if (visiting.has(i)) {
      receipts[i] = { id: event.id, status: "refused", code: "reply_cycle" };
      return;
    }
    visiting.add(i);
    const parent = event.replyTo && positions.get(event.replyTo);
    if (typeof parent === "number") visit(parent);
    visiting.delete(i);
    if (receipts[i]) return;
    if (typeof parent === "number" && receipts[parent]?.status === "refused" && receipts[parent]?.code === "reply_cycle") {
      receipts[i] = { id: event.id, status: "refused", code: "reply_cycle" };
      return;
    }
    const result = apply(event);
    receipts[i] = result.status === "refused" && result.code === "unknown_target" ? { ...result, status: "held" } : result;
  }
  events.forEach((_, i) => visit(i));
  return receipts;
}

/** Takes one message into the change, with any sources its links bring, or nothing when it's refused. */
function receiveOne(change: Draft, route: Route, status: RouteStatus, event: SharedEvent, principal: Principal, now: string): Receipt {
  const refuse = (code: string) => ({ id: event.id, status: "refused" as const, code });
  if (event.route !== route.id) return refuse("wrong_route");
  if (status === "stopped") return refuse("route_stopped");
  if (status !== "active" || !route.activeSince) return { id: event.id, status: "held", code: status };
  if (Date.parse(event.at) < Date.parse(route.activeSince)) return refuse("before_start");
  if (!route.participants.includes(event.author)) return refuse("not_participant");
  const gone = change.get("erased", event.id);
  if (gone) return event.kind === "delete" && gone.route === route.id ? { id: event.id, status: "duplicate" } : refuse("withdrawn");
  const existing = change.get("occurrence", event.id);
  if (event.kind === "delete") {
    if (existing && (existing.route !== route.id || existing.author !== event.author || Date.parse(existing.at) !== Date.parse(event.at))) return refuse("identity_changed");
    if (existing && existing.revision >= event.revision) return { id: event.id, status: "duplicate" };
    if (existing) eraseMessages(change, [event.id], principal.author, now);
    else change.put("erased", { id: event.id, route: route.id, by: principal.author, at: now });
    return { id: event.id, status: "updated" };
  }
  const text = scrubText(event.text);
  if (existing) {
    if (existing.route !== route.id || existing.author !== event.author || existing.kind !== event.kind || existing.replyTo !== event.replyTo || existing.thread !== event.thread) return refuse("identity_changed");
    if (event.revision <= existing.revision) return { id: event.id, status: "duplicate" };
    if (Date.parse(existing.at) !== Date.parse(event.at) || event.links.length !== existing.links.length ||
        event.links.some((raw, index) => {
          const link = normalUrl(raw);
          return !link || link.url.href !== existing.links[index] || !existing.sources.includes(link.id);
        })) return refuse("identity_changed");
    change.put("occurrence", { ...existing, text, attachments: event.attachments, revision: event.revision, receivedAt: now });
    return { id: event.id, status: "updated" };
  }
  if (event.kind === "link" ? !event.links.length : event.links.length || !event.replyTo) return refuse("invalid_message");
  const added = new Map<string, Source>();
  const sources: string[] = [];
  const links: string[] = [];
  for (const raw of event.links) {
    const link = normalUrl(raw);
    if (!link) return refuse("invalid_link");
    if (change.get("withdrawn", link.id)) return refuse("withdrawn");
    if (!added.has(link.id) && !change.get("source", link.id)) added.set(link.id, { ...newSource(link, { kind: "person", id: event.author }, now), route: route.id });
    sources.push(link.id);
    links.push(link.url.href);
  }
  if (event.replyTo) {
    const target = change.get("occurrence", event.replyTo);
    if (!target) return refuse(change.get("erased", event.replyTo) ? "withdrawn" : "unknown_target");
    if (target.route !== route.id) return refuse("unknown_target");
    if (event.kind === "explanation") {
      const elapsed = Date.parse(event.at) - Date.parse(target.at);
      if (route.mode !== "with-explanations" || target.kind !== "link" || target.author !== event.author || elapsed < 0 || elapsed > route.explainWithinSeconds * 1000) return refuse("invalid_explanation");
    }
    if (!sources.length) sources.push(...target.sources);
  }
  if (!sources.length) return refuse("nothing_to_attach");
  for (const source of added.values()) change.put("source", source);
  change.put("occurrence", {
    id: event.id,
    route: route.id,
    kind: event.kind,
    author: event.author,
    submittedBy: principal.person,
    ...(event.thread ? { thread: event.thread } : {}),
    ...(event.attachments?.length ? { attachments: event.attachments } : {}),
    at: new Date(event.at).toISOString(),
    receivedAt: now,
    text,
    links,
    sources: [...new Set(sources)],
    ...(event.replyTo ? { replyTo: event.replyTo } : {}),
    revision: event.revision,
  });
  return { id: event.id, status: "accepted" };
}

export type WithdrawnMaterial = { ok: true; status: "withdrawn" | "unchanged" | "erasing"; messages: string[]; sources: string[]; retained?: string };

/**
 * Takes back one shared message. Its author or the person who delivered it can. Replies to it stay
 * with their source. Asking again finishes erasing that a busy file cut short, as for a source.
 */
export function withdrawMessage(store: Store, principal: Principal, space: string, id: string, now: string): WithdrawnMaterial | Failure {
  const who = asPerson(principal);
  if ("ok" in who) return who;
  const result = store.changeSpace<WithdrawnMaterial | Failure>(space, (reader) => {
    if (reader.get("erased", [id]).length) return { result: { ok: true, status: "unchanged", messages: [], sources: [] } };
    const [message] = reader.get("occurrence", [id]);
    if (!message) return { result: fail(404, "not_found", `No message ${id} in ${space}.`) };
    if (message.author !== principal.person && message.submittedBy !== principal.person) return { result: fail(403, "not_yours", `Only ${message.author} or ${message.submittedBy} can withdraw this message.`) };
    const change = draft(reader);
    const erased = eraseMessages(change, [id], principal.author, now);
    return { write: change.change(), result: { ok: true, status: "withdrawn", messages: erased, sources: [] } };
  }, { actor: actorOf(principal), at: now, removal: { op: "withdraw_message", space, id, by: principal.author, at: now } });
  return result.ok ? settleErasure(store, result, true) : result;
}

/** Stops a route and takes back everything it shared: its messages, and the sources it brought in. */
export function withdrawRoute(store: Store, principal: Principal, space: string, id: string, now: string): WithdrawnMaterial | Failure {
  const who = asPerson(principal);
  if ("ok" in who) return who;
  const result = store.changeSpace<WithdrawnMaterial | Failure>(space, (reader) => {
    const route = participantRoute(reader, principal, id);
    if ("ok" in route) return { result: route };
    const change = draft(reader);
    const taken = takeBackRoute(change, route, principal.person, now);
    const status = taken.messages.length || taken.sources.length ? "withdrawn" : "unchanged";
    return { write: change.change(), result: { ok: true, status, messages: taken.messages, sources: taken.sources } };
  }, { actor: actorOf(principal), at: now, removal: { op: "withdraw_route", space, id, by: principal.person, at: now } });
  return result.ok ? settleErasure(store, result, true) : result;
}

