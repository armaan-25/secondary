// Who is calling. Every person and every agent has its own token, stored only as a hash and
// limited to the spaces it lists. The admin token comes from the environment and works only on
// /admin, so it can't be handed to an agent by mistake and still read or write a space. An owner's
// person token can also create spaces and invite people; an invite is exchanged once, at /v1/join,
// for a person token and agent tokens. A person issues and revokes their own agents' tokens.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { type Author, PERSON_ID } from "@secondary/knowledge";
import type { AccessFile, Actor, InviteRecord, Store, TokenRecord } from "./store";

export type Principal =
  | { kind: "person"; tokenId: string; person: string; spaces: string[]; author: Author; owner?: boolean }
  | { kind: "agent"; tokenId: string; person: string; agent: string; spaces: string[]; author: Author };

/** How the change log names whoever holds this token. */
export const actorOf = (principal: Principal): Actor => (principal.kind === "person" ? `person:${principal.person}` : `agent:${principal.agent}@${principal.person}`);

export type Authenticated = { ok: true; principal: Principal } | { ok: false; status: 401 | 403; code: "no_token" | "unknown_token" | "revoked"; message: string };

export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export function bearer(header: string | undefined): string | null {
  const match = /^Bearer\s+(\S+)$/i.exec(header?.trim() ?? "");
  return match?.[1] ?? null;
}

export function isAdmin(token: string | null, adminHash: string): boolean {
  if (!token) return false;
  return timingSafeEqual(Buffer.from(hashToken(token), "hex"), Buffer.from(adminHash, "hex"));
}

function principalOf(record: TokenRecord): Principal {
  if (record.kind === "agent") {
    const agent = record.agent ?? "agent";
    return { kind: "agent", tokenId: record.id, person: record.person, agent, spaces: record.spaces, author: { kind: "agent", name: agent, for: record.person } };
  }
  return { kind: "person", tokenId: record.id, person: record.person, spaces: record.spaces, author: { kind: "person", id: record.person }, ...(record.owner ? { owner: true } : {}) };
}

export function authenticate(access: AccessFile, token: string | null): Authenticated {
  if (!token) return { ok: false, status: 401, code: "no_token", message: "Send a token as `Authorization: Bearer <token>`." };
  const hash = hashToken(token);
  const record = access.tokens.find((t) => t.hash === hash);
  if (!record) return { ok: false, status: 401, code: "unknown_token", message: "This token isn't known to the server." };
  if (record.revokedAt) return { ok: false, status: 403, code: "revoked", message: `This token was revoked at ${record.revokedAt}.` };
  return { ok: true, principal: principalOf(record) };
}

export const AGENT_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** A new token and the record that keeps only its hash. */
function mint(input: { person: string; agent?: string; spaces: readonly string[]; owner?: boolean }, now: string): { record: TokenRecord; token: string } {
  const token = `sec_${randomBytes(32).toString("base64url")}`;
  const record: TokenRecord = {
    id: `t-${randomBytes(6).toString("hex")}`,
    hash: hashToken(token),
    kind: input.agent ? "agent" : "person",
    person: input.person,
    ...(input.agent ? { agent: input.agent } : {}),
    spaces: [...new Set(input.spaces)].sort(),
    createdAt: now,
    ...(input.owner ? { owner: true } : {}),
  };
  return { record, token };
}

export type Issued = { ok: true; id: string; token: string } | { ok: false; message: string };

export function privateOwner(access: AccessFile, space: string) {
  return access.people.find(person => person.privateSpaces?.includes(space))?.id;
}

export function issueToken(store: Store, input: { person: string; agent?: string; spaces: string[]; owner?: boolean }, now: string): Issued {
  return store.updateAccess<Issued>((access) => {
    if (!access.people.some((p) => p.id === input.person)) return { result: { ok: false, message: `No person ${input.person}. Add them first.` } };
    if (input.agent !== undefined && !AGENT_NAME.test(input.agent)) return { result: { ok: false, message: "An agent name is lowercase letters, digits and dashes." } };
    if (input.owner && input.agent !== undefined) return { result: { ok: false, message: "Only a person token can be an owner's. An agent's can't." } };
    const unknown = input.spaces.filter((space) => !store.space(space));
    if (unknown.length || !input.spaces.length) return { result: { ok: false, message: unknown.length ? `No space named ${unknown.join(", ")}.` : "Name at least one space." } };
    if (input.spaces.some(space => (privateOwner(access, space) ?? input.person) !== input.person))
      return { result: { ok: false, message: "A private capture space cannot be granted to another person." } };
    const { record, token } = mint(input, now);
    return { next: { ...access, tokens: [...access.tokens, record] }, result: { ok: true, id: record.id, token } };
  });
}

export function addPerson(store: Store, input: { id: string; name: string }): { ok: boolean; message?: string } {
  return store.updateAccess<{ ok: boolean; message?: string }>((access) => {
    if (!PERSON_ID.test(input.id)) return { result: { ok: false, message: "A person's id is lowercase letters, digits and dashes." } };
    if (access.people.some((p) => p.id === input.id)) return { result: { ok: true } };
    return { next: { ...access, people: [...access.people, { id: input.id, name: input.name }] }, result: { ok: true } };
  });
}

export function revokeToken(store: Store, id: string, now: string): boolean {
  return store.updateAccess((access) => {
    const record = access.tokens.find((t) => t.id === id);
    if (!record) return { result: false };
    if (record.revokedAt) return { result: true };
    return { next: { ...access, tokens: access.tokens.map((t) => (t.id === id ? { ...t, revokedAt: now } : t)) }, result: true };
  }, { op: "revoke", id, at: now });
}

/** What the admin sees: never a hash, never a token. */
export function listTokens(access: AccessFile) {
  return access.tokens.map(({ hash: _hash, ...rest }) => rest);
}

/** A refusal, in the shape the API answers with. */
export type Refused = { ok: false; status: 400 | 403 | 404 | 409; code: string; message: string };
const refuse = (status: Refused["status"], code: string, message: string): Refused => ({ ok: false, status, code, message });

type Person = Extract<Principal, { kind: "person" }>;
/** Only a person may create spaces, invite or issue tokens. An agent never can, even its person's. */
const asPerson = (principal: Principal, doing: string): Person | Refused => (principal.kind === "person" ? principal : refuse(403, "people_only", `Only a person can ${doing}. An agent can't.`));
const asOwner = (principal: Principal, doing: string): Person | Refused => {
  const person = asPerson(principal, doing);
  return "ok" in person || person.owner ? person : refuse(403, "not_owner", `Only an owner's token can ${doing}.`);
};
const notGranted = (spaces: readonly string[]) => refuse(403, "not_granted", `This token has no access to ${spaces.join(", ")}.`);

export function editorRequired(store: Store, principal: Principal, space: string) {
  const person = store.access().people.find(p => p.id === principal.person);
  if (person?.viewerIn?.includes(space)) return refuse(403, "viewer", "This space is read-only for you and your agents.");
}

export function setMemberRole(store: Store, principal: Principal, space: string, id: string, role: "viewer" | "editor") {
  const owner = asOwner(principal, "change member permissions");
  if ("ok" in owner) return owner;
  if (!owner.spaces.includes(space)) return notGranted([space]);
  return store.updateAccess<Refused | { ok: true; id: string; role: string }>(access => {
    const grants = access.tokens.filter(t => t.person === id && !t.revokedAt && t.spaces.includes(space));
    const person = access.people.find(p => p.id === id);
    if (!person || !grants.length) return { result: refuse(404, "not_member", "No such member in this space.") };
    if (id === owner.person || grants.some(t => t.owner)) return { result: refuse(403, "owner", "Owner permissions cannot be changed here.") };
    const viewerIn = (person.viewerIn ?? []).filter(s => s !== space);
    if (role === "viewer") viewerIn.push(space);
    const people = access.people.map(p => p.id === id ? { ...p, viewerIn } : p);
    return { next: { ...access, people }, result: { ok: true, id, role } };
  });
}

/** Invites and tokens are kept in the access records every request reads, so each person and the server hold only so many. */
const LIVE_TOKENS_PER_PERSON = 50;
const LIVE_INVITES = 100;
export const INVITE_MS = 24 * 3_600_000;

/** Creates a space and adds it to the owner's token in one transaction. A name someone else already has is refused, never shared. */
export function createSpaceFor(store: Store, principal: Principal, name: string, personal = false): { ok: true; status: "created" | "unchanged"; name: string } | Refused {
  const owner = asOwner(principal, "create a space");
  if ("ok" in owner) return owner;
  return store.updateAccess<{ ok: true; status: "created" | "unchanged"; name: string } | Refused>((access) => {
    const token = access.tokens.find((t) => t.id === owner.tokenId);
    if (personal && store.space(name) && privateOwner(access, name) !== owner.person)
      return { result: refuse(409, "space_exists", "Choose a new name for private capture. Existing spaces cannot be converted.") };
    if (store.space(name)) return { result: token?.spaces.includes(name) ? { ok: true, status: "unchanged", name } : refuse(409, "space_exists", `A space named ${name} already exists. Pick another name.`) };
    const tokens = access.tokens.map((t) => (t.id === owner.tokenId ? { ...t, spaces: [...t.spaces, name].sort() } : t));
    const people = personal ? access.people.map(person => person.id === owner.person
      ? { ...person, privateSpaces: [...(person.privateSpaces ?? []), name] } : person) : access.people;
    return { next: { ...access, people, tokens }, create: name, result: { ok: true, status: "created", name } };
  });
}

const live = (invites: readonly InviteRecord[], now: number) => invites.filter((i) => Date.parse(i.expiresAt) > now);

/** A one-time code for one person and some of the owner's spaces. Only its hash is stored. */
export function createInvite(store: Store, principal: Principal, input: { person: { id: string; name: string }; spaces: string[] }, now: number): { ok: true; code: string; expiresAt: string } | Refused {
  const owner = asOwner(principal, "invite someone");
  if ("ok" in owner) return owner;
  const spaces = [...new Set(input.spaces)].sort();
  const missing = spaces.filter((space) => !owner.spaces.includes(space) || !store.space(space));
  if (missing.length) return notGranted(missing);
  const code = `inv_${randomBytes(24).toString("base64url")}`;
  const invite: InviteRecord = {
    id: `i-${randomBytes(6).toString("hex")}`,
    hash: hashToken(code),
    person: input.person,
    spaces,
    by: owner.person,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + INVITE_MS).toISOString(),
  };
  return store.updateAccess<{ ok: true; code: string; expiresAt: string } | Refused>((access) => {
    if (spaces.some(space => privateOwner(access, space)))
      return { result: refuse(403, "private_only", "Private capture spaces cannot be shared by invitation.") };
    const invites = live(access.invites, now);
    if (invites.length >= LIVE_INVITES) return { result: refuse(409, "too_many_invites", `There are ${invites.length} open invites. Wait for some to be used or to expire.`) };
    return { next: { ...access, invites: [...invites, invite] }, result: { ok: true, code, expiresAt: invite.expiresAt } };
  });
}

export type Joined = { ok: true; person: { id: string; name: string }; spaces: string[]; token: string; agents: { agent: string; id: string; token: string }[] };
const INVALID_INVITE = refuse(403, "invalid_invite", "This invite code is wrong, used or expired. Ask for a new one.");

/**
 * Exchanges an invite for a person token and one agent token per name, and uses the invite up, in one
 * transaction: of two joins with one code, exactly one gets tokens. The ledger keeps the use, so a
 * restored snapshot never takes the code again.
 */
export function join(store: Store, input: { code: string; agents: readonly string[] }, now: number): Joined | Refused {
  const hash = hashToken(input.code);
  const found = store.access().invites.find((i) => i.hash === hash);
  if (!found) return INVALID_INVITE;
  const at = new Date(now).toISOString();
  return store.updateAccess<Joined | Refused>((access) => {
    const invite = access.invites.find((i) => i.id === found.id);
    if (!invite || Date.parse(invite.expiresAt) <= now || invite.spaces.some(space => privateOwner(access, space))) return { result: INVALID_INVITE };
    const known = access.people.find((p) => p.id === invite.person.id);
    const person = known ? { id: known.id, name: known.name } : invite.person;
    const issued = mint({ person: person.id, spaces: invite.spaces }, at);
    const agents = input.agents.map((agent) => ({ agent, ...mint({ person: person.id, agent, spaces: invite.spaces }, at) }));
    return {
      next: {
        people: known ? access.people : [...access.people, person],
        tokens: [...access.tokens, issued.record, ...agents.map((a) => a.record)],
        invites: live(access.invites, now).filter((i) => i.id !== invite.id),
      },
      result: { ok: true, person: { id: person.id, name: person.name }, spaces: issued.record.spaces, token: issued.token, agents: agents.map((a) => ({ agent: a.agent, id: a.record.id, token: a.token })) },
    };
  }, { op: "use_invite", id: found.id, at });
}

/** An agent token for the caller's own person, for the caller's spaces or some of them. */
export function issueAgentToken(store: Store, principal: Principal, input: { agent: string; spaces?: string[]; excludePrivate?: boolean }, now: string): { ok: true; id: string; token: string } | Refused {
  const person = asPerson(principal, "issue a token");
  if ("ok" in person) return person;
  const requested = input.spaces ?? person.spaces.filter(space => store.space(space));
  const spaces = !input.spaces || input.excludePrivate ? requested.filter(space => !privateOwner(store.access(), space)) : requested;
  const missing = spaces.filter((space) => !person.spaces.includes(space) || !store.space(space));
  if (missing.length) return notGranted(missing);
  if (!spaces.length) return refuse(400, "invalid", "Name at least one space.");
  return store.updateAccess<{ ok: true; id: string; token: string } | Refused>((access) => {
    const held = access.tokens.filter((t) => t.person === person.person && !t.revokedAt).length;
    if (held >= LIVE_TOKENS_PER_PERSON) return { result: refuse(409, "too_many_tokens", `${person.person} has ${held} tokens. Revoke some first.`) };
    const { record, token } = mint({ person: person.person, agent: input.agent, spaces }, now);
    return { next: { ...access, tokens: [...access.tokens, record] }, result: { ok: true, id: record.id, token } };
  });
}

/** The caller's own person and agent tokens, without hashes. */
export function ownTokens(store: Store, principal: Principal): { ok: true; tokens: Omit<TokenRecord, "hash">[] } | Refused {
  const person = asPerson(principal, "list tokens");
  if ("ok" in person) return person;
  return { ok: true, tokens: store.access().tokens.filter((t) => t.person === person.person).map(({ hash: _hash, ...rest }) => rest) };
}

/** Revokes one of the caller's own tokens or their agents'. Anyone else's looks like no token at all. */
export function revokeOwnToken(store: Store, principal: Principal, id: string, now: string): { ok: true; id: string; revoked: true } | Refused {
  const person = asPerson(principal, "revoke a token");
  if ("ok" in person) return person;
  if (!store.access().tokens.some((t) => t.id === id && t.person === person.person)) return refuse(404, "not_found", "No such token among yours.");
  revokeToken(store, id, now);
  return { ok: true, id, revoked: true };
}
