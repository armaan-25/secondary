// The viewer's state and every rule about keys, with no terminal and no network. `reduce` takes a
// state and one key and gives back the next state and at most one effect: a write, a new source, a
// tags on a source, a tag rename, an invite, a route consent, stop or withdrawal, a token
// revocation, a reload, a link to open or quitting. Only run.ts carries an effect out, so every key
// here is tested as a plain function call.
import { normalizeTag } from "@secondary/knowledge";
import type { HookClient } from "../hooks";
import type { createInvite } from "../space-client";
import type { Contribution, Report, ReportOptions } from "../collaboration";
import { typedText } from "../add";
import { domain } from "../render/cards";
import { type Integration, providers, slackAccess } from "./integrations";
import { KINDS, type Kind, type NewSource, type SharedSpace, type SpaceAuthor, type SpaceChange, type SpaceEntry, type SpaceReview, type SpaceRoute, type SpaceSource, type SpaceTag, type SpaceToken, type WriteBody } from "./data";

/** Settings keeps the original space-wide tools even when its content spans several projects. */
export const FOLDERS = ["sources", "tags", "trash", "log", "routes", "entries", "review"] as const;
export type Folder = (typeof FOLDERS)[number];
export type Setting = "team" | "connect" | "integrations" | "server";
export type Server = { address: string; local: boolean; serving: boolean; alternatives?: string[]; directory?: string };

export type Directory = {
  space: number;
  /** Undefined for an unclassified space, null for its Unsorted directory. */
  project?: string | null;
  items: Item[];
  pending: number;
  recent?: number[];
  firstPending?: number;
};

type MainCursor =
  | { at: "directory"; index: number }
  | { at: "settings" }
  | { at: "list"; directory: number; index: number };

export type Cursor =
  | MainCursor
  | { at: "search"; back: MainCursor; matches: { directory: number; item: Item }[]; index: number }
  | { at: "space"; space: number }
  | { at: "team"; space: number }
  | { at: "connect"; space: number }
  | { at: "integrations"; space: number }
  | { at: "server"; space: number }
  | { at: "folder"; space: number; folder: Folder }
  | { at: "item"; space: number; folder: Folder; index: number; shortcut?: boolean; collection?: string }
  | { at: "tokens" }
  | { at: "token"; index: number };

/**
 * A question in the path bar, one step at a time. Each names its space and entry by id and carries
 * the version that was on screen when its key was pressed, so a reload underneath can't change what
 * the answer writes: a correction always starts from the version shown.
 */
export type Ask =
  | { kind: "role"; space: string; member: string; role: "viewer" | "editor"; draft: string }
  | { kind: "newTag"; space: string; draft: string }
  | { kind: "project"; space: string; change: "bind" | "folder"; draft: string }
  | { kind: "server"; address: string; draft: string }
  | { kind: "export"; space: string; directory: string; draft: string }
  | { kind: "team"; action: Contribution | "people" | "recall"; space: string; source?: string; confirm?: string; draft: string }
  | { kind: "filter"; draft: string }
  | { kind: "source"; space: string; step: "url" | "title" | "note" | "tags"; url: string; title: string; note: string; draft: string }
  | { kind: "tags"; space: string; source: string; before: string[]; draft: string }
  | { kind: "invite"; space: string; draft: string }
  | { kind: "withdrawRoute"; space: string; route: string; label: string; draft: string }
  | { kind: "pickKind"; space: string; target: string | null; index: number }
  | { kind: "text"; space: string; record: Kind; target: string | null; draft: string }
  | { kind: "cites"; space: string; record: Kind; target: string | null; text: string; picked: string[]; index: number }
  | { kind: "correct"; space: string; entryId: string; base: number; cites: string[]; draft: string }
  | { kind: "retire"; space: string; entryId: string; base: number; draft: string }
  | { kind: "resolve"; space: string; entryId: string; base: number; draft: string }
  | { kind: "reject"; space: string; entryId: string; proposalId: string; draft: string }
  | { kind: "withdraw"; space: string; source: string; title: string; draft: string }
  | { kind: "renameTag"; space: string; from: string; draft: string }
  | { kind: "renameSpace"; space: string; from: string; draft: string }
  | { kind: "revoke"; token: string; label: string; draft: string }

/**
 * The space the nearest `.secondary.json` names, read once by run.ts: its folder copy as the binding
 * writes it, and the change the copy last caught up to, or null when it hasn't been written.
 */
export type Project = { space: string; folder: string | null; copied: number | null };

export type Hosting = {
  host: "local" | "cloudflare";
  step: "choose" | "name" | "space" | "confirm";
  name: string;
  space: string;
  draft: string;
};
export type Launch = { type: "launch"; host: Hosting["host"]; name: string; space: string } | { type: "loginCloudflare" };
export const hostingMenu = (): Hosting => ({ host: "local", step: "choose", name: "", space: "", draft: "" });

export interface State {
  /** The person the token belongs to, so their own writes can be told apart. */
  me: string;
  panel?: { space: string; request: ReportOptions; result?: Report; index: number; page: number };
  seen?: Record<string, number>;
  spaces: SharedSpace[];
  directories: Directory[];
  server?: Server;
  invite?: Awaited<ReturnType<typeof createInvite>> & { name: string; space: string; manual?: string };
  hosting?: Hosting;
  client?: HookClient;
  integration?: Integration;
  help: boolean;
  more?: boolean;
  assigningTag?: string;
  memberIndex?: number;
  back?: MainCursor;
  /** This project's space, when a binding above the folder browse started in names one on this server. */
  project: Project | null;
  /** The person's tokens and their agents', or null when the server doesn't list them. */
  tokens: SpaceToken[] | null;
  cursor: Cursor;
  /** Quick Look: the focused item over the whole screen. */
  look: boolean;
  lookPage: number;
  /** Search text, or the filter in a settings list. */
  filter: string;
  ask: Ask | null;
  /** What the path bar says in place of the path: a result, or a refusal such as stale_base. */
  status: string;
}

export type Effect =
  | Launch
  | { type: "prepareHost"; host: Hosting["host"] }
  | { type: "role"; space: string; member: string; role: "viewer" | "editor" }
  | { type: "organize"; space: string; source: string; action: "block" | "trash" | "restore" }
  | { type: "capture"; space: string; route: string; action: "pause" | "resume" }
  | { type: "project"; space: string; folder?: string | null }
  | { type: "server"; address: string }
  | { type: "export"; space: string; directory: string; path: string }
  | { type: "report"; space: string; request: ReportOptions }
  | { type: "contribute"; space: string; source?: string; action: Contribution; value: string }
  | { type: "write"; space: string; body: WriteBody }
  | { type: "addSource"; space: string; source: NewSource }
  | { type: "withdraw"; space: string; source: string }
  | { type: "tag"; space: string; source: string; add: string[]; remove: string[] }
  | { type: "renameTag"; space: string; from: string; to: string }
  | { type: "renameSpace"; space: string; title: string }
  | { type: "invite"; space: string; name: string }
  | { type: "copyInvite"; command: "install" | "join" }
  | { type: "setupIntegration"; action: "open" | "existing" | "copy" }
  | { type: "consent"; space: string; route: string; version: number }
  | { type: "stopRoute"; space: string; route: string }
  | { type: "withdrawRoute"; space: string; route: string }
  | { type: "revoke"; token: string }
  | { type: "reload" }
  | { type: "open"; url: string }
  | { type: "quit" };

export type Key = { name: string; text?: string; ctrl?: boolean };
export type Step = { state: State; effect: Effect | null };

/** One row inside a folder. A review item carries its entry when it has one. */
export type Item =
  | { kind: "source"; source: SpaceSource }
  | { kind: "entry"; entry: SpaceEntry }
  | { kind: "review"; review: SpaceReview; entry: SpaceEntry | undefined }
  | { kind: "tag"; tag: SpaceTag }
  | { kind: "route"; route: SpaceRoute }
  | { kind: "change"; change: SpaceChange };

/** Build once per server snapshot. Moving the selection never walks the source list. */
function directoriesFor(spaces: SharedSpace[]): Directory[] {
  return spaces.flatMap((space, i) => {
    const grouped = space.browse?.projects || space.sources.some(source => source.project);
    const groups = new Map<Directory["project"], Directory>();
    const group = (project: Directory["project"]) => {
      let dir = groups.get(project);
      if (!dir) {
        dir = { space: i, project, items: [], pending: 0 };
        groups.set(project, dir);
      }
      return dir;
    };
    const changed = new Map(space.log.changes.map(c => [c.id, c.seq]));
    function add(dir: Directory, id: string, item: Item) {
      dir.items.push(item);
      const seq = changed.get(id);
      if (seq !== undefined) (dir.recent ??= []).push(seq);
    }
    const labels = new Map<string, string>();
    for (const source of space.sources) {
      if (source.project) labels.set(source.id, source.project);
      if (space.hidden?.has(source.id)) continue;
      add(group(grouped ? source.project || null : undefined), source.id, { kind: "source", source });
    }
    // A decision belongs with its citations only when all of them agree.
    const byEvidence = (evidence: { saveId: string }[]) => {
      if (!grouped) return group(undefined);
      const first = evidence[0] && labels.get(evidence[0].saveId);
      return group(first && evidence.every(e => labels.get(e.saveId) === first) ? first : null);
    };
    for (const entry of listed(space)) add(byEvidence(entry.current!.evidence), entry.id, { kind: "entry", entry });
    space.review.forEach((item, index) => {
      if (item.type !== "proposal") return;
      const dir = byEvidence(item.proposal.evidence);
      dir.firstPending ??= index;
      dir.pending++;
    });
    if (!groups.size) group(grouped ? null : undefined);
    const dirs = [...groups.values()];
    return grouped ? dirs.sort((a, b) => a.project == null ? 1 : b.project == null ? -1 : a.project.localeCompare(b.project)) : dirs;
  });
}

export const spaceLabel = (space: SharedSpace) => space.browse?.title || space.name;
export const directoryName = (dir: Directory, spaces: SharedSpace[]) =>
  dir.project === null ? "Unsorted" : dir.project ?? spaceLabel(spaces[dir.space]!);

function home(directories: Directory[], spaces: SharedSpace[], project: Project | null): MainCursor {
  const bound = project ? directories.findIndex(dir => spaces[dir.space]?.name === project.space) : -1;
  return directories.length ? { at: "directory", index: Math.max(0, bound) } : { at: "settings" };
}

export function initial(me: string, spaces: SharedSpace[], tokens: SpaceToken[] | null = null, project: Project | null = null): State {
  const directories = directoriesFor(spaces);
  return { me, spaces, directories, project, tokens, cursor: home(directories, spaces, project), help: false, look: false, lookPage: 0, filter: "", ask: null, status: "" };
}

/** Entries a person adopted at least once. One that only an agent proposed waits in Review. */
export const listed = (space: SharedSpace) => space.entries.filter((entry) => entry.current);

export const waiting = (space: SharedSpace) => space.review.filter((item) => item.type === "proposal").length;

/** A route that waits for this person's consent to the version it's at now. */
export const needsConsent = (route: SpaceRoute, me: string) => route.status !== "stopped" && route.status !== "active" && route.participants.includes(me) && route.consents[me] !== route.version;

/** Only a person in the conversation can stop a route or take back what it shared. */
const inRoute = (route: SpaceRoute, me: string) => route.participants.includes(me);

/** Who made a change: a person, an agent for its person, or the server's admin. */
export const changedBy = (by: SpaceAuthor | null) => (!by ? "the server" : by.kind === "person" ? by.id : by.for ? `${by.name} for ${by.for}` : by.name);

const NOUNS: Record<string, string> = { source: "source", text: "page text", entry: "entry", route: "route", occurrence: "message", withdrawn: "withdrawal", erased: "erasure" };

/** What a change did, in two words: "saved entry", "removed source". The log never says what an item holds. */
export const changeWhat = (change: SpaceChange) => `${change.op === "put" ? "saved" : "removed"} ${NOUNS[change.kind] ?? change.kind}`;

/** What a change was about, named from what's already loaded. A withdrawn source has no words left, so it's named only as withdrawn. */
export function changeName(space: SharedSpace, change: SpaceChange): string {
  if (change.kind === "space_title") return "Renamed space";
  if (change.kind === "source" || change.kind === "text" || change.kind === "withdrawn") {
    const source = space.sources.find((s) => s.id === change.id);
    if (source) return sourceName(source);
    return space.withdrawn.some((w) => w.id === change.id) ? "withdrawn source" : change.id;
  }
  if (change.kind === "entry") {
    const entry = space.entries.find((e) => e.id === change.id);
    return entry?.current?.text ?? entry?.pending[0]?.text ?? change.id;
  }
  if (change.kind === "route") {
    const route = space.routes.find((r) => r.id === change.id);
    return route ? route.label || `a ${route.channel} conversation` : change.id;
  }
  return change.kind === "occurrence" ? "a message" : change.id;
}

/** Where a change's item shows now: its row in Sources, Entries, Review or Routes, or null once it's gone. */
export function changeTarget(space: SharedSpace, change: SpaceChange): { folder: Folder; index: number } | null {
  const find = (folder: Folder, matches: (item: Item) => boolean) => {
    const index = itemsIn(space, folder).findIndex(matches);
    return index < 0 ? null : { folder, index };
  };
  if (change.kind === "source" || change.kind === "text") return find("sources", (item) => item.kind === "source" && item.source.id === change.id);
  if (change.kind === "entry") return find("entries", (item) => item.kind === "entry" && item.entry.id === change.id) ?? find("review", (item) => item.kind === "review" && "entryId" in item.review && item.review.entryId === change.id);
  if (change.kind === "route") return find("routes", (item) => item.kind === "route" && item.route.id === change.id);
  return null;
}

/**
 * Tags as typed: words split at spaces and commas, a leading # dropped, each made canonical with the
 * server's own `normalizeTag`, so retyping a tag in another form never reads as removing it. A word
 * that isn't a tag is sent as typed, for the server to refuse with its reason.
 */
export const typedTags = (text: string) => [...new Set(text.split(/[\s,]+/).map((word) => word.replace(/^#+/, "")).filter(Boolean).map((word) => normalizeTag(word) ?? word))];

// A reload or personal visibility change replaces the space snapshot. Reuse its rows between keystrokes.
const sourceRows = new WeakMap<SharedSpace, { sources: Item[]; trash: Item[] }>();
type SourceRow = Extract<Item, { kind: "source" }>;
const lastCollection = new WeakMap<SharedSpace, { tag: string; items: SourceRow[] }>();

export function taggedItems(space: SharedSpace, tag: string): SourceRow[] {
  const last = lastCollection.get(space);
  if (last?.tag === tag) return last.items;
  const items = itemsIn(space, "sources").filter((item): item is SourceRow => item.kind === "source" && !space.hidden?.has(item.source.id) && item.source.tags.includes(tag));
  lastCollection.set(space, { tag, items });
  return items;
}

export function itemsIn(space: SharedSpace, folder: Folder): Item[] {
  if (folder === "sources" || folder === "trash") {
    let rows = sourceRows.get(space);
    if (!rows) {
      rows = { sources: [], trash: [] };
      for (const source of space.sources) {
        const hidden = space.hidden?.get(source.id);
        if (typeof hidden !== "number") rows.sources.push({ kind: "source", source });
        else if (hidden > 0) rows.trash.push({ kind: "source", source });
      }
      sourceRows.set(space, rows);
    }
    return rows[folder];
  }
  if (folder === "entries") return listed(space).map((entry) => ({ kind: "entry", entry }));
  if (folder === "tags") return space.tags.map((tag) => ({ kind: "tag", tag }));
  if (folder === "routes") return space.routes.map((route) => ({ kind: "route", route }));
  if (folder === "log") return [...space.log.changes].reverse().map((change) => ({ kind: "change", change }));
  return space.review.map((review) => ({ kind: "review", review, entry: "entryId" in review ? space.entries.find((entry) => entry.id === review.entryId) : undefined }));
}

const has = (text: string, filter: string) => !filter.trim() || text.toLowerCase().includes(filter.trim().toLowerCase());

/** The words `/` looks through for an item. */
function itemWords(item: Item, space: SharedSpace): string {
  if (item.kind === "source") return [item.source.title, item.source.url, ...item.source.tags, ...item.source.notes.map((note) => note.text), ...(item.source.exchange ?? []).flatMap(m => [m.author, m.text])].join(" ");
  if (item.kind === "entry") return `${item.entry.kind} ${item.entry.current?.text ?? ""}`;
  if (item.kind === "tag") return item.tag.tag;
  if (item.kind === "route") return `${item.route.label} ${item.route.participants.join(" ")} ${item.route.channel} ${item.route.status}`;
  if (item.kind === "change") return `${item.change.seq} ${changeName(space, item.change)} ${changedBy(item.change.by)} ${changeWhat(item.change)}`;
  return item.review.type === "proposal" ? item.review.proposal.text : (item.entry?.current?.text ?? "");
}

function matches(item: Item, space: SharedSpace, filter: string): boolean {
  const contributor = /^(from|saved):([a-z0-9-]+)(?:\s+(.+))?$/i.exec(filter.trim());
  if (contributor) {
    if (item.kind !== "source") return false;
    const source = item.source;
    const person = contributor[2]!.toLowerCase();
    const attributed = contributor[1]!.toLowerCase() === "from"
      ? source.exchange?.some(m => m.kind === "link" && m.author?.toLowerCase() === person)
      : source.saves?.some(({ by }) => by.kind === "person" && by.id === person)
        ?? (!source.route && !source.discussion && source.addedBy.kind === "person" && source.addedBy.id === person);
    return Boolean(attributed) && has(itemWords(item, space), contributor[3] ?? "");
  }
  return has(itemWords(item, space), filter);
}

function search(state: State, back: MainCursor, query: string): Cursor {
  if (!query.trim()) return back;
  const results: Extract<Cursor, { at: "search" }>["matches"] = [];
  state.directories.forEach((dir, directory) => {
    const space = state.spaces[dir.space]!;
    const all = !/^(saved|from):/i.test(query.trim()) && (has(directoryName(dir, state.spaces), query) || has(space.name, query) || has(spaceLabel(space), query));
    for (const item of dir.items) if (all || matches(item, space, query)) results.push({ directory, item });
  });
  return { at: "search", back, matches: results, index: 0 };
}

/** A settings list can still be narrowed independently, including tags, routes and log records. */
export function shownItems(state: State, space: number, folder: Folder): Item[] {
  const found = state.spaces[space];
  if (!found) return [];
  const { cursor } = state;
  if (cursor.at !== "item" || cursor.space !== space || cursor.folder !== folder) return itemsIn(found, folder);
  const all = cursor.collection ? taggedItems(found, cursor.collection) : itemsIn(found, folder);
  return state.filter.trim() ? all.filter(item => matches(item, found, state.filter)) : all;
}

export const tokenLabel = (token: SpaceToken) => (token.agent ? `${token.agent}'s token` : "your token");

export function shownTokens(state: State): SpaceToken[] {
  const tokens = state.tokens ?? [];
  return state.cursor.at === "token" ? tokens.filter((token) => has(`${tokenLabel(token)} ${token.id} ${token.spaces.join(" ")}`, state.filter)) : tokens;
}

type TreeRow = Extract<Cursor, { at: "space" | "folder" | Setting | "tokens" }>;

/** Only Settings expands a space into its management tools. */
export function treeRows(state: State): TreeRow[] {
  const open = "space" in state.cursor ? state.cursor.space : state.cursor.at === "tokens" ? state.spaces.length - 1 : -1;
  const rows: TreeRow[] = [];
  state.spaces.forEach((space, i) => {
    if (state.cursor.at !== "item" && !has(space.name, state.filter) && !has(spaceLabel(space), state.filter)) return;
    rows.push({ at: "space", space: i });
    if (i === open) {
      for (const folder of FOLDERS) {
        if (!state.more && (folder === "entries" || folder === "review" || folder === "routes")) continue;
        rows.push({ at: "folder", space: i, folder });
      }
      rows.push({ at: "team", space: i });
    }
  });
  // Global tools keep the selected space for project defaults and the return path.
  if (rows.some(row => row.at === "team")) rows.push({ at: "connect", space: open }, { at: "integrations", space: open }, { at: "server", space: open });
  if (state.tokens && (state.more || !state.spaces.length)) rows.push({ at: "tokens" });
  return rows;
}

export const sameRow = (a: Cursor, b: Cursor) => a.at === b.at && ("space" in a ? a.space : -1) === ("space" in b ? b.space : -1) && ("folder" in a ? a.folder : "") === ("folder" in b ? b.folder : "");

export function directoryAt(state: State): Directory | undefined {
  const { cursor } = state;
  if (cursor.at === "directory") return state.directories[cursor.index];
  if (cursor.at === "list") return state.directories[cursor.directory];
  if (cursor.at === "search") return state.directories[cursor.matches[cursor.index]?.directory ?? -1];
  return undefined;
}

export function spaceAt(state: State): SharedSpace | undefined {
  const index = "space" in state.cursor ? state.cursor.space : directoryAt(state)?.space;
  return index === undefined ? undefined : state.spaces[index];
}

export type Focus =
  | { kind: "space"; space: SharedSpace; project: Project | null }
  | { kind: "folder"; space: SharedSpace; folder: Folder }
  | { kind: "setting"; page: Setting; space: SharedSpace; server?: Server; client: HookClient; project: Project | null; member?: string; integration?: Integration }
  | { kind: "item"; space: SharedSpace; folder: Folder | "directory" | "search"; item: Item }
  | { kind: "tokens"; tokens: SpaceToken[] }
  | { kind: "token"; token: SpaceToken }
  | { kind: "none" };

function editableMembers(space: SharedSpace, me: string) {
  const access = space.browse;
  if (!access?.owner || !access.viewers) return [];
  return access.members?.filter(id => id !== me && !access.owners?.includes(id)) ?? [];
}

/** What the preview shows. */
export function focus(state: State): Focus {
  const { cursor } = state;
  const space = spaceAt(state);
  if (cursor.at === "settings") return { kind: "none" };
  if (cursor.at === "tokens") return { kind: "tokens", tokens: state.tokens ?? [] };
  if (cursor.at === "token") {
    const token = shownTokens(state)[cursor.index];
    return token ? { kind: "token", token } : { kind: "none" };
  }
  if (!space) return { kind: "none" };
  if (cursor.at === "space" || cursor.at === "directory") return { kind: "space", space, project: state.project?.space === space.name ? state.project : null };
  if (cursor.at === "folder") return { kind: "folder", space, folder: cursor.folder };
  if (cursor.at === "team" || cursor.at === "connect" || cursor.at === "integrations" || cursor.at === "server") {
    const members = cursor.at === "team" ? editableMembers(space, state.me) : [];
    const member = members.length ? members[(state.memberIndex ?? 0) % members.length] : undefined;
    return { kind: "setting", page: cursor.at, space, server: state.server, client: state.client ?? "codex", project: state.project, member, integration: state.integration };
  }
  if (cursor.at === "list" || cursor.at === "search") {
    const item = cursor.at === "list" ? state.directories[cursor.directory]?.items[cursor.index] : cursor.matches[cursor.index]?.item;
    return item ? { kind: "item", space, folder: cursor.at === "search" ? "search" : "directory", item } : { kind: "none" };
  }
  const item = shownItems(state, cursor.space, cursor.folder)[cursor.index];
  return item ? { kind: "item", space, folder: cursor.folder, item } : { kind: "none" };
}

const focusedItem = (state: State): Item | undefined => {
  const shown = focus(state);
  return shown.kind === "item" ? shown.item : undefined;
};

/** An entry a person can still correct, retire or object to. */
const liveEntry = (item: Item | undefined): SpaceEntry | undefined => (item?.kind === "entry" && item.entry.state === "active" && item.entry.current ? item.entry : undefined);

export type Action = Setting | "client" | "manage" | "inbox" | "in" | "out" | "look" | "open" | "follow" | "source" | "withdraw" | "tag" | "record" | "invite" | "correct" | "retire" | "resolve" | "review" | "rename" | "consent" | "stop" | "withdrawRoute" | "revoke" | "find" | "reload" | "quit";

/** A token that still works. Revoking it is for good. */
const liveToken = (state: State): SpaceToken | undefined => {
  const shown = focus(state);
  return shown.kind === "token" && !shown.token.revokedAt ? shown.token : undefined;
};

/** A source this person added, or their agent did. Only they can take it back. */
const ownSource = (state: State, item: Item | undefined): SpaceSource | undefined => (item?.kind === "source" && (item.source.addedBy.kind === "person" ? item.source.addedBy.id : item.source.addedBy.for) === state.me ? item.source : undefined);

/** The keys that work on the focused row. The key bar shows exactly these, and `reduce` refuses the rest. */
export function actions(state: State): Action[] {
  const { cursor } = state;
  const item = focusedItem(state);
  const entry = liveEntry(item);
  const space = spaceAt(state);
  const route = item?.kind === "route" && inRoute(item.route, state.me) ? item.route : undefined;
  const setup = "space" in cursor && cursor.at !== "item";
  const list: (Action | false)[] = [
    (cursor.at === "directory" || cursor.at === "settings" || setup || cursor.at === "tokens") && "in",
    cursor.at !== "directory" && cursor.at !== "settings" && "out",
    (Boolean(item) || (setup && cursor.at !== "folder") || cursor.at === "token") && "look",
    cursor.at === "connect" && "client",
    setup && "team",
    setup && "connect",
    setup && "integrations",
    setup && "server",
    item?.kind === "source" && /^https?:\/\//i.test(item.source.url) && "open",
    item?.kind === "change" && Boolean(space && changeTarget(space, item.change)) && "follow",
    Boolean(space) && "source",
    Boolean(space) && "record",
    (cursor.at === "space" || cursor.at === "team" || cursor.at === "directory") && space?.browse?.owner !== false && "invite",
    (cursor.at === "list" || cursor.at === "directory") && "manage",
    (cursor.at === "list" || cursor.at === "directory") && Boolean(space?.review.length) && "inbox",
    Boolean(ownSource(state, item)) && "withdraw",
    item?.kind === "source" && "tag",
    Boolean(entry) && "correct",
    Boolean(entry) && "retire",
    entry?.kind === "objection" && "resolve",
    item?.kind === "review" && item.review.type === "proposal" && "review",
    item?.kind === "tag" && "rename",
    item?.kind === "route" && needsConsent(item.route, state.me) && "consent",
    Boolean(route) && route?.status !== "stopped" && "stop",
    Boolean(route) && "withdrawRoute",
    Boolean(liveToken(state)) && "revoke",
    "find",
    "reload",
    "quit",
  ];
  return list.filter((action): action is Action => action !== false);
}

/** The kinds `d` offers. An objection needs an entry to dispute, so it's offered only with one focused. */
export const kindsFor = (target: string | null): readonly Kind[] => (target ? KINDS : KINDS.filter((kind) => kind !== "objection"));

const clamp = (value: number, length: number) => Math.min(Math.max(0, length - 1), Math.max(0, value));

/** Keeps the cursor on a row that exists after a reload or a filter. */
export function settle(state: State): State {
  const { cursor } = state;
  if (cursor.at === "directory" || cursor.at === "settings") return state;
  if (cursor.at === "list" || cursor.at === "search") {
    const size = cursor.at === "list" ? state.directories[cursor.directory]?.items.length ?? 0 : cursor.matches.length;
    return { ...state, cursor: { ...cursor, index: clamp(cursor.index, size) }, look: state.look && size > 0 };
  }
  if (cursor.at === "item") {
    if (!state.spaces[cursor.space]) return { ...state, cursor: { at: "space", space: clamp(cursor.space, state.spaces.length) }, look: false };
    return { ...state, cursor: { ...cursor, index: clamp(cursor.index, shownItems(state, cursor.space, cursor.folder).length) } };
  }
  if (cursor.at === "token") return state.tokens ? { ...state, cursor: { at: "token", index: clamp(cursor.index, shownTokens(state).length) } } : { ...state, cursor: initial(state.me, state.spaces, null).cursor };
  const rows = treeRows(state);
  if (rows.some((row) => sameRow(row, cursor))) return state;
  return { ...state, cursor: rows[0] ?? cursor };
}

/** Reload the spaces, with the selection kept where it fits. */
export function loaded(state: State, data: { me: string; spaces: SharedSpace[]; tokens?: SpaceToken[] | null; project?: Project | null }): State {
  const directories = directoriesFor(data.spaces);
  const next = { ...state, ...data, directories, panel: undefined };
  const restore = (old: MainCursor): MainCursor => {
    if (old.at === "settings") return old;
    const dir = state.directories[old.at === "list" ? old.directory : old.index];
    const index = dir ? directories.findIndex(d => data.spaces[d.space]?.name === state.spaces[dir.space]?.name && d.project === dir.project) : -1;
    if (index === -1) return home(directories, data.spaces, next.project);
    if (old.at === "directory") return { at: "directory", index };
    return { at: "list", directory: index, index: clamp(old.index, directories[index]!.items.length) };
  };
  if (state.back) next.back = restore(state.back);
  const { cursor } = state;
  if (cursor.at === "search") {
    next.cursor = search(next, restore(cursor.back), state.filter);
    if (next.cursor.at === "search") next.cursor.index = cursor.index;
  } else if (cursor.at === "list" || cursor.at === "directory") {
    next.cursor = restore(cursor);
    if (next.cursor.at !== "list") next.look = false;
  } else if ("space" in cursor) {
    const index = data.spaces.findIndex(s => s.name === state.spaces[cursor.space]?.name);
    if (index === -1) return { ...next, cursor: home(directories, data.spaces, next.project), look: false, filter: "", back: undefined };
    next.cursor = { ...cursor, space: index };
  }
  return settle(next);
}

function move(state: State, delta: number): State {
  const { cursor } = state;
  if (cursor.at === "directory" || cursor.at === "settings") {
    const size = state.directories.length;
    const index = clamp((cursor.at === "settings" ? size : cursor.index) + delta, size + 1);
    return { ...state, cursor: index === size ? { at: "settings" } : { at: "directory", index } };
  }
  if (cursor.at === "list" || cursor.at === "search") return settle({ ...state, cursor: { ...cursor, index: cursor.index + delta } });
  if (cursor.at === "item") return { ...state, cursor: { ...cursor, index: clamp(cursor.index + delta, shownItems(state, cursor.space, cursor.folder).length) } };
  if (cursor.at === "token") return { ...state, cursor: { at: "token", index: clamp(cursor.index + delta, shownTokens(state).length) } };
  const rows = treeRows(state);
  const here = rows.findIndex((row) => sameRow(row, cursor));
  return { ...state, cursor: rows[clamp(here + delta, rows.length)] ?? cursor };
}

function goIn(state: State): State {
  const { cursor } = state;
  if (cursor.at === "directory") return { ...state, cursor: { at: "list", directory: cursor.index, index: 0 }, filter: "" };
  if (cursor.at === "settings") {
    const bound = state.spaces.findIndex(s => s.name === state.project?.space);
    return { ...state, cursor: state.spaces.length ? { at: "space", space: Math.max(0, bound) } : { at: "tokens" }, filter: "" };
  }
  if (cursor.at === "space" || cursor.at === "team" || cursor.at === "connect" || cursor.at === "integrations" || cursor.at === "server") return { ...state, look: true, lookPage: 0 };
  if (cursor.at === "folder") return { ...state, cursor: { at: "item", space: cursor.space, folder: cursor.folder, index: 0 }, filter: "" };
  if (cursor.at === "item" && cursor.folder === "tags") {
    const item = focusedItem(state);
    if (item?.kind === "tag") return { ...state, cursor: { at: "item", space: cursor.space, folder: "sources", collection: item.tag.tag, index: 0 }, filter: "" };
  }
  if (cursor.at === "tokens") return { ...state, cursor: { at: "token", index: 0 }, filter: "" };
  return state;
}

function goOut(state: State): State {
  const { cursor } = state;
  if (cursor.at === "list") return { ...state, cursor: { at: "directory", index: cursor.directory }, filter: "" };
  if (cursor.at === "search") return { ...state, cursor: cursor.back, filter: "" };
  if (cursor.at === "space" || cursor.at === "tokens" || (cursor.at === "item" && cursor.shortcut)) {
    return { ...state, cursor: state.back ?? { at: "settings" }, back: undefined, filter: "" };
  }
  if (cursor.at === "folder" || cursor.at === "team" || cursor.at === "connect" || cursor.at === "integrations" || cursor.at === "server") return { ...state, cursor: { at: "space", space: cursor.space }, filter: "" };
  if (cursor.at === "item" && cursor.collection) {
    const index = state.spaces[cursor.space]!.tags.findIndex(t => t.tag === cursor.collection);
    return { ...state, cursor: { at: "item", space: cursor.space, folder: "tags", index: Math.max(0, index) }, filter: "", look: false };
  }
  if (cursor.at === "item") return { ...state, cursor: { at: "folder", space: cursor.space, folder: cursor.folder }, filter: "", look: false };
  if (cursor.at === "token") return { ...state, cursor: { at: "tokens" }, filter: "" };
  return state;
}

const stay = (state: State): Step => ({ state, effect: null });
const asking = (state: State, ask: Ask): Step => ({ state: { ...state, ask, status: "", look: false }, effect: null });
const finish = (state: State, effect: Effect): Step => ({ state: { ...state, ask: null }, effect });

/** Backspace and typing change a draft; any other key leaves it alone. */
function edited(draft: string, key: Key): string | null {
  if (key.name === "backspace") return [...draft].slice(0, -1).join("");
  const typed = typedText(key);
  return typed === null ? null : draft + typed;
}

/** Moves the highlighted row of a menu. Menus take no typing, so j and k move too. */
const pick = (index: number, length: number, key: Key): number | null => {
  if (key.name === "up" || key.name === "k") return clamp(index - 1, length);
  if (key.name === "down" || key.name === "j") return clamp(index + 1, length);
  return null;
};

function recordBody(record: Kind, text: string, cites: string[], target: string | null): WriteBody {
  return { type: "record", kind: record, text, cites: cites.map((source) => ({ source })), ...(target ? { targets: [target] } : {}) };
}

function showReport(state: State, space: string, request: ReportOptions): Step {
  return {
    state: { ...state, ask: null, status: "", panel: { space, request, index: 0, page: 0 } },
    effect: { type: "report", space, request },
  };
}

function panelKey(state: State, panel: NonNullable<State["panel"]>, key: Key): Step {
  const { result, index, space, request } = panel;
  const rows = result?.rows ?? [];
  const row = rows[index];
  const back = { ...state, panel: undefined, status: "" };
  if (key.name === "q") return finish(back, { type: "quit" });
  if (["escape", "h", "left", "backspace"].includes(key.name)) return stay(back);
  if (key.name === "]" && result?.more) {
    return showReport(back, space, request.type === "catchup" ? request : { ...request, offset: (request.offset ?? 0) + rows.length });
  }
  if (key.name === "[" && request.offset) return showReport(back, space, { ...request, offset: Math.max(0, request.offset - (request.limit ?? 30)) });
  if (!row) return stay(state);
  if (request.type === "private" && key.name === "s" && request.source) {
    return asking(state, { kind: "team", action: "promote", space, source: request.source, confirm: row.ref, draft: "" });
  }
  if (request.type === "questions" && key.name === "y" && row.question) {
    return asking(state, { kind: "team", action: "answer", space, source: row.question, confirm: row.ref, draft: "" });
  }
  if (key.name === "return" && request.type !== "private") {
    const ref = row.ref.split("@")[0];
    for (const [directory, dir] of state.directories.entries()) {
      if (state.spaces[dir.space]?.name !== space) continue;
      const found = dir.items.findIndex(i => i.kind === "entry" ? i.entry.id === ref : i.kind === "source" && i.source.id === ref);
      if (found >= 0) return stay({ ...back, filter: "", cursor: { at: "list", directory, index: found } });
    }
    return stay({ ...state, status: " No current item. Esc then r to refresh." });
  }
  if (key.name === "pageup" || key.name === "pagedown") {
    return stay({ ...state, panel: { ...panel, page: panel.page + (key.name === "pageup" ? -1 : 1) } });
  }
  const next = key.name === "home" ? 0 : key.name === "end" ? rows.length - 1 : pick(index, rows.length, key);
  return next === null ? stay(state) : stay({ ...state, status: "", panel: { ...panel, index: next, page: 0 } });
}

/** A key while the path bar asks something. */
function answer(state: State, ask: Ask, key: Key): Step {
  if (key.name === "escape") {
    const cleared = ask.kind === "filter" && state.cursor.at === "search" ? goOut(state) : state;
    return stay({ ...cleared, ask: null, ...(ask.kind === "filter" ? { filter: "" } : {}) });
  }
  const enter = key.name === "return";
  if (key.name === "tab" && ask.kind === "source" && state.spaces.length > 1) {
    const index = state.spaces.findIndex(space => space.name === ask.space);
    return stay({ ...state, ask: { ...ask, space: state.spaces[(index + 1) % state.spaces.length]!.name } });
  }
  if (key.name === "tab" && ask.kind === "server") {
    const choices = state.server?.alternatives ?? [];
    const address = choices[(choices.indexOf(ask.address) + 1) % choices.length];
    return address ? stay({ ...state, ask: { ...ask, address, draft: "" } }) : stay(state);
  }
  switch (ask.kind) {
    case "filter": {
      if (enter) return stay({ ...state, ask: null });
      if (key.name === "up" || key.name === "down") return stay(move(state, key.name === "up" ? -1 : 1));
      const draft = edited(ask.draft, key);
      if (draft === null) return stay(state);
      const { cursor } = state;
      const next = { ...state, ask: { ...ask, draft }, filter: draft };
      if (cursor.at === "directory" || cursor.at === "settings" || cursor.at === "list" || cursor.at === "search") {
        return stay({ ...next, cursor: search(state, cursor.at === "search" ? cursor.back : cursor, draft) });
      }
      if (cursor.at === "item" || cursor.at === "token") next.cursor = { ...cursor, index: 0 };
      return stay(settle(next));
    }
    case "pickKind": {
      const kinds = kindsFor(ask.target);
      const chosen = kinds[ask.index];
      if (enter && chosen) return stay({ ...state, ask: { kind: "text", space: ask.space, record: chosen, target: chosen === "objection" ? ask.target : null, draft: "" } });
      const index = pick(ask.index, kinds.length, key);
      return stay(index === null ? state : { ...state, ask: { ...ask, index } });
    }
    case "cites": {
      const sources = state.spaces.find((space) => space.name === ask.space)?.sources ?? [];
      if (enter) return finish(state, { type: "write", space: ask.space, body: recordBody(ask.record, ask.text, ask.picked, ask.target) });
      const source = sources[ask.index];
      if (key.name === "space" && source) return stay({ ...state, ask: { ...ask, picked: ask.picked.includes(source.id) ? ask.picked.filter((id) => id !== source.id) : [...ask.picked, source.id] } });
      const index = pick(ask.index, sources.length, key);
      return stay(index === null ? state : { ...state, ask: { ...ask, index } });
    }
    default:
      break;
  }
  if (!enter) {
    const draft = edited(ask.draft, key);
    return stay(draft === null ? state : { ...state, ask: { ...ask, draft } });
  }
  const text = ask.draft.trim();
  switch (ask.kind) {
    case "role":
      return text === "yes" ? finish(state, { type: "role", space: ask.space, member: ask.member, role: ask.role }) : stay({ ...state, ask: null });
    case "newTag": {
      if (!text) return stay(state);
      const space = state.spaces.findIndex(s => s.name === ask.space);
      if (space < 0 || !itemsIn(state.spaces[space]!, "sources").length) return stay({ ...state, ask: null, status: " Add a source before tagging it." });
      return stay({ ...state, ask: null, assigningTag: text, filter: "", cursor: { at: "item", space, folder: "sources", index: 0 } });
    }
    case "server":
      return text === "yes" ? finish(state, { type: "server", address: ask.address }) : stay({ ...state, ask: null });
    case "project":
      if (ask.change === "bind") return text === "yes" ? finish(state, { type: "project", space: ask.space }) : stay({ ...state, ask: null });
      return text ? finish(state, { type: "project", space: ask.space, folder: text === "-" ? null : text }) : stay(state);
    case "export":
      return text ? finish(state, { type: "export", space: ask.space, directory: ask.directory, path: text }) : stay(state);
    case "team": {
      if (ask.confirm && text !== "yes") return stay({ ...state, ask: null });
      if (!text) return stay(state);
      if (ask.action === "people" || ask.action === "recall") return showReport(state, ask.space, { type: ask.action, query: text });
      return finish({ ...state, panel: undefined }, { type: "contribute", space: ask.space, action: ask.action, source: ask.source, value: ask.confirm ?? text });
    }
    case "source": {
      if (ask.step === "url") return text ? stay({ ...state, ask: { ...ask, step: "title", url: text, draft: "" } }) : stay(state);
      if (ask.step === "title") return stay({ ...state, ask: { ...ask, step: "note", title: text, draft: "" } });
      if (ask.step === "note") return stay({ ...state, ask: { ...ask, step: "tags", note: text, draft: state.cursor.at === "item" ? state.cursor.collection ?? "" : "" } });
      const tags = typedTags(text);
      return finish(state, { type: "addSource", space: ask.space, source: { url: ask.url, ...(ask.title ? { title: ask.title } : {}), ...(ask.note ? { note: ask.note } : {}), ...(tags.length ? { tags } : {}) } });
    }
    case "tags": {
      const now = typedTags(text);
      const add = now.filter((tag) => !ask.before.includes(tag));
      const remove = ask.before.filter((tag) => !now.includes(tag));
      return add.length || remove.length ? finish(state, { type: "tag", space: ask.space, source: ask.source, add, remove }) : stay({ ...state, ask: null, status: " The tags didn't change." });
    }
    case "invite":
      return text ? finish(state, { type: "invite", space: ask.space, name: text }) : stay(state);
    /** Taking back a whole conversation's messages and sources is for good too. */
    case "withdrawRoute":
      return text.toLowerCase() === "yes" ? finish(state, { type: "withdrawRoute", space: ask.space, route: ask.route }) : stay({ ...state, ask: null, status: " Kept. Nothing was taken back." });
    case "text": {
      if (!text) return stay(state);
      const sources = state.spaces.find((space) => space.name === ask.space)?.sources ?? [];
      /** With nothing to cite, the cite step is skipped. Citing nothing is allowed, as the server allows it. */
      if (!sources.length) return finish(state, { type: "write", space: ask.space, body: recordBody(ask.record, text, [], ask.target) });
      return stay({ ...state, ask: { kind: "cites", space: ask.space, record: ask.record, target: ask.target, text, picked: [], index: 0 } });
    }
    case "correct":
      return text ? finish(state, { type: "write", space: ask.space, body: { type: "correct", entryId: ask.entryId, base: ask.base, text, cites: ask.cites.map((source) => ({ source })) } }) : stay(state);
    case "retire":
      return finish(state, { type: "write", space: ask.space, body: { type: "retire", entryId: ask.entryId, base: ask.base, ...(text ? { reason: text } : {}) } });
    case "resolve":
      return finish(state, { type: "write", space: ask.space, body: { type: "resolve", entryId: ask.entryId, base: ask.base, ...(text ? { note: text } : {}) } });
    /** Nothing brings a withdrawn source back, so one key isn't enough: the answer has to be "yes". */
    case "withdraw":
      return text.toLowerCase() === "yes" ? finish(state, { type: "withdraw", space: ask.space, source: ask.source }) : stay({ ...state, ask: null, status: " Kept. Nothing was withdrawn." });
    case "reject":
      return text ? finish(state, { type: "write", space: ask.space, body: { type: "reject", entryId: ask.entryId, proposalId: ask.proposalId, reason: text } }) : stay(state);
    case "renameSpace":
      if (text.length > 64) return stay({ ...state, status: "Use a name up to 64 characters." });
      return text && text !== ask.from ? finish({ ...state, filter: "" }, { type: "renameSpace", space: ask.space, title: text }) : stay({ ...state, ask: null });
    case "renameTag":
      return text && text !== ask.from ? finish(state, { type: "renameTag", space: ask.space, from: ask.from, to: text }) : stay({ ...state, ask: null });
    /** Nothing brings a revoked token back either. */
    case "revoke":
      return text.toLowerCase() === "yes" ? finish(state, { type: "revoke", token: ask.token }) : stay({ ...state, ask: null, status: " Kept. Nothing was revoked." });
  }
}

/** Quick Look: ←→ (and ↑↓) step through the folder's items, ⏎ opens a source, Space or Esc closes. */
function lookKey(state: State, key: Key): Step {
  if (key.name === "q") return { state, effect: { type: "quit" } };
  if (key.name === "space" || key.name === "escape" || key.name === "backspace") return stay({ ...state, look: false, status: "" });
  if (state.cursor.at === "integrations") {
    const { provider = "Slack", access = slackAccess[0] } = state.integration ?? {};
    const select = (update: Integration) => stay({ ...state, integration: { ...state.integration, ...update }, status: "", lookPage: 0 });
    const delta = ["left", "up", "h", "k"].includes(key.name) ? -1 : ["right", "down", "l", "j", "tab"].includes(key.name) ? 1 : 0;
    if (delta) return select({ provider: providers[(providers.indexOf(provider) + delta + providers.length) % providers.length] });
    if (key.name === "s" && provider === "Slack") return select({ access: slackAccess[(slackAccess.indexOf(access) + 1) % slackAccess.length] });
    const action = key.name === "return" ? "open" : key.name === "c" ? "copy" : key.name === "a" && provider !== "Messages" ? "existing" : null;
    if (action) return { state, effect: { type: "setupIntegration", action } };
  }
  if (state.cursor.at === "team" && key.name === "i" && actions(state).includes("invite")) {
    return asking(state, { kind: "invite", space: spaceAt(state)!.name, draft: "" });
  }
  if (key.name === "return") {
    const item = focusedItem(state);
    return item?.kind === "source" && actions(state).includes("open") ? { state, effect: { type: "open", url: item.source.url } } : stay(state);
  }
  if (key.name === "pageup" || key.name === "pagedown") return stay({ ...state, lookPage: state.lookPage + (key.name === "pageup" ? -1 : 1) });
  if (state.cursor.at !== "item" && state.cursor.at !== "token" && state.cursor.at !== "list" && state.cursor.at !== "search") {
    return stay(key.name === "left" || key.name === "h" ? { ...state, look: false } : state);
  }
  if (["left", "h", "up", "k"].includes(key.name)) return stay(move({ ...state, lookPage: 0 }, -1));
  if (["right", "l", "down", "j"].includes(key.name)) return stay(move({ ...state, lookPage: 0 }, 1));
  return stay(state);
}

function hostingKey(state: State, form: Hosting, key: Key): Step {
  const change = (patch: Partial<Hosting>, status = "") =>
    stay({ ...state, status, hosting: { ...form, draft: "", ...patch } });
  const { host, step, name, space, draft } = form;
  if (key.name === "escape" || (step === "choose" && key.name === "q")) {
    if (step !== "choose") return change({ ...hostingMenu(), host });
    return state.server ? stay({ ...state, hosting: undefined, status: "" }) : finish(state, { type: "quit" });
  }
  if (step === "choose") {
    if (key.name === "i") return finish(state, { type: "loginCloudflare" });
    if (key.name === "return") {
      if (host === "local" && state.server?.local) return stay({ ...state, hosting: undefined, status: "" });
      return finish(state, { type: "prepareHost", host });
    }
    const index = pick(host === "local" ? 0 : 1, 2, key);
    return index === null ? stay(state) : change({ host: index ? "cloudflare" : "local" });
  }
  if (key.name !== "return") {
    const next = edited(draft, key);
    return next === null ? stay(state) : change({ draft: next.slice(0, 100) });
  }
  if (step === "name") {
    if (!/[a-z0-9]/i.test(draft.normalize("NFKD"))) return change({ draft }, "Enter a name with a letter or number.");
    return change({ step: "space", name: draft.trim() });
  }
  if (step === "space") {
    const id = draft.trim() || "main";
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) return change({ draft }, "Use lowercase letters, numbers and dashes.");
    return change({ step: "confirm", space: id });
  }
  if (host === "cloudflare" && draft !== "deploy") return change({}, "Type deploy to confirm or Esc to cancel.");
  return finish(state, { type: "launch", host, name, space });
}

export function reduce(state: State, key: Key): Step {
  if (key.ctrl && key.name === "c") return { state, effect: { type: "quit" } };
  if (state.invite) {
    if (key.name === "escape" || key.name === "q" || key.name === "return") return stay({ ...state, invite: undefined, status: "" });
    if (key.name === "c" || key.name === "j") return { state, effect: { type: "copyInvite", command: key.name === "c" ? "install" : "join" } };
    return stay(state);
  }
  if (state.hosting) return hostingKey(state, state.hosting, key);
  if (state.ask) return answer(state, state.ask, key);
  if (state.panel) return panelKey(state, state.panel, key);
  if (state.cursor.at === "integrations" && state.look) return lookKey(state, key);
  if (state.cursor.at === "connect" && key.name === "tab" && !state.help) {
    return stay({ ...state, client: state.client === "claude-code" ? "codex" : "claude-code", lookPage: 0, status: "" });
  }
  const at = state.cursor;
  if ((at.at === "space" || at.at === "server") && key.name === "n" && !state.help) {
    const space = state.spaces[at.space];
    if (space?.browse?.owner) return asking(state, { kind: "renameSpace", space: space.name, from: spaceLabel(space), draft: "" });
  }
  if (state.assigningTag) {
    const pick = focusedItem(state);
    const space = spaceAt(state);
    if (key.name === "escape") return stay({ ...state, assigningTag: undefined });
    if (key.name === "return" && pick?.kind === "source" && space) {
      return finish({ ...state, assigningTag: undefined }, { type: "tag", space: space.name, source: pick.source.id, add: [state.assigningTag], remove: [] });
    }
    return stay(["up", "k"].includes(key.name) ? move(state, -1) : ["down", "j"].includes(key.name) ? move(state, 1) : state);
  }
  if (at.at === "team" && !state.help) {
    const space = state.spaces[at.space]!;
    const members = editableMembers(space, state.me);
    if (members.length) {
      const index = (state.memberIndex ?? 0) % members.length;
      if (key.name === "e") {
        const member = members[index]!;
        const role = space.browse?.viewers?.includes(member) ? "editor" : "viewer";
        return asking(state, { kind: "role", member, role, space: space.name, draft: "" });
      }
      if (key.name === "right" || key.name === "left") {
        return stay({ ...state, memberIndex: (index + (key.name === "left" ? -1 : 1) + members.length) % members.length, status: "" });
      }
    }
  }
  if (!state.help && key.name === "tab" && state.spaces.length > 1) {
    if ("space" in at && at.at !== "item") {
      return stay({ ...state, cursor: { ...at, space: (at.space + 1) % state.spaces.length }, memberIndex: 0, filter: "", lookPage: 0, status: "" });
    }
    if (at.at === "directory" && !state.look) {
      const next = state.directories.findIndex((dir, i) => i > at.index && dir.space !== state.directories[at.index]?.space);
      return stay({ ...state, cursor: { at: "directory", index: Math.max(0, next) }, status: "" });
    }
  }
  if (at.at === "server" && !state.help) {
    if (key.name === "S") return stay({ ...state, hosting: hostingMenu(), status: "" });
    const space = state.spaces[at.space]!.name;
    const address = state.server?.alternatives?.[0];
    if (key.name === "v" && address) return asking(state, { kind: "server", address, draft: "" });
    if (key.name === "b" && state.project?.space !== space) return asking(state, { kind: "project", change: "bind", space, draft: "" });
    if (key.name === "f" && state.project?.space === space) return asking(state, { kind: "project", change: "folder", space, draft: "" });
  }
  if (state.look) return lookKey(state, key);
  if (key.name === "?") return stay({ ...state, help: !state.help, status: "" });
  const now = { ...state, status: "", help: false };
  const { cursor } = state;
  if (key.name === "escape" && state.help) return stay(now);
  if (key.name === "escape" && state.filter && cursor.at !== "search") return stay({ ...now, filter: "" });
  if (key.name === "up" || key.name === "k") return stay(move(now, -1));
  if (key.name === "down" || key.name === "j") return stay(move(now, 1));
  if (key.name === "home" || key.name === "end") return stay(move(now, key.name === "home" ? -Infinity : Infinity));
  if (key.name === "pageup" || key.name === "pagedown") return stay(move(now, key.name === "pageup" ? -10 : 10));
  const can = actions(state);
  const space = spaceAt(state);
  const item = focusedItem(state);
  const entry = liveEntry(item);
  if ("space" in cursor && cursor.at !== "item") {
    if (key.name === "m") return stay(settle({ ...now, more: !state.more }));
    if (key.name === "I") return stay({ ...now, cursor: { at: "integrations", space: cursor.space }, look: true, lookPage: 0 });
    const page = key.name === "t" ? "team" : key.name === "c" ? "connect" : key.name === "s" ? "server" : null;
    if (page) return stay({ ...now, cursor: { at: page, space: cursor.space } });
  }
  if (space && cursor.at === "item") {
    if (cursor.folder === "tags" && key.name === "a") return asking(now, { kind: "newTag", space: space.name, draft: "" });
    if (item?.kind === "source" && (cursor.folder === "trash" || cursor.folder === "sources")) {
      const source = item.source.id;
      if (cursor.folder === "trash" && key.name === "u") return finish(now, { type: "organize", space: space.name, source, action: "restore" });
      if (cursor.folder === "sources") {
        const blocked = space.hidden?.get(source) === "blocked";
        if (key.name === "b") return finish(now, { type: "organize", space: space.name, source, action: blocked ? "restore" : "block" });
        if (key.name === "x" && !blocked) return finish(now, { type: "organize", space: space.name, source, action: "trash" });
      }
      if (key.name === "x") return stay(now);
    }
    if (key.name === "p" && item?.kind === "route" && item.route.publisher === state.me && item.route.local && item.route.status !== "stopped") {
      return finish(now, { type: "capture", space: space.name, route: item.route.id, action: item.route.local === "paused" ? "resume" : "pause" });
    }
  }
  if (space && (cursor.at === "directory" || cursor.at === "list" || cursor.at === "search")) {
    const source = item?.kind === "source" ? item.source : undefined;
    const form = (action: Extract<Ask, { kind: "team" }>["action"]) =>
      asking(now, { kind: "team", action, space: space.name, source: source?.id, draft: "" });
    switch (key.name) {
      case "e": {
        const dir = directoryAt(now);
        return dir && cursor.at !== "search" ? asking(now, { kind: "export", space: space.name, directory: directoryName(dir, state.spaces), draft: "" }) : stay(now);
      }
      case "u": return showReport(now, space.name, { type: "catchup" });
      case "o": return showReport(now, space.name, { type: "questions" });
      case "b": return showReport(now, space.name, { type: "handoffs" });
      case "f": return showReport(now, space.name, { type: "freshness" });
      case "G": return form("people");
      case "R": return form("recall");
      case "H": return form("handoff");
      case "Q": return form("question");
    }
    if (source) switch (key.name) {
      case "g": return showReport(now, space.name, { type: "related", source: source.id });
      case "P": return showReport(now, space.name, { type: "private", source: source.id });
      case "n": return form("note");
      case "p": return form("private");
      case "F": return /^https?:/i.test(source.url) ? form("flag") : stay(now);
      case "Y": return source.discussion === "question" ? form("answer") : stay(now);
      case "U": return source.discussion === "question" ? asking(now, { kind: "team", action: "reopen", space: space.name, source: source.id, confirm: "yes", draft: "" }) : stay(now);
    }
  }
  switch (key.name) {
    case ",":
    case "w": {
      if (cursor.at !== "directory" && cursor.at !== "list") return stay(now);
      const dir = directoryAt(state);
      if (!dir || (key.name === "w" && !can.includes("inbox"))) return stay(now);
      return stay({ ...now, back: cursor, filter: "", cursor: key.name === "w"
        ? { at: "item", space: dir.space, folder: "review", index: dir.firstPending ?? 0, shortcut: true }
        : { at: "space", space: dir.space } });
    }
    case "right":
    case "l":
      return stay(goIn(now));
    case "left":
    case "h":
    case "backspace":
    case "escape":
      return stay(goOut(now));
    case "return": {
      if (can.includes("open") && item?.kind === "source") return { state: now, effect: { type: "open", url: item.source.url } };
      if (space && item?.kind === "change" && state.cursor.at === "item") {
        const found = changeTarget(space, item.change);
        return stay(found ? { ...now, cursor: { at: "item", space: state.cursor.space, folder: found.folder, index: found.index }, filter: "" } : { ...now, status: " That's no longer in the space." });
      }
      return stay(goIn(now));
    }
    case "space":
      return stay(can.includes("look") ? { ...now, look: true, lookPage: 0 } : now);
    case "a":
      return space ? asking(now, { kind: "source", space: space.name, step: "url", url: "", title: "", note: "", draft: "" }) : stay(now);
    case "t":
      return space && item?.kind === "source" ? asking(now, { kind: "tags", space: space.name, source: item.source.id, before: item.source.tags, draft: item.source.tags.join(" ") }) : stay(now);
    case "i":
      return space && can.includes("invite") ? asking(now, { kind: "invite", space: space.name, draft: "" }) : stay(now);
    case "s":
      return space && item?.kind === "route" && can.includes("stop") ? { state: now, effect: { type: "stopRoute", space: space.name, route: item.route.id } } : stay(now);
    case "d":
      return space ? asking(now, { kind: "pickKind", space: space.name, target: entry?.id ?? null, index: 0 }) : stay(now);
    case "c":
      return space && entry?.current ? asking(now, { kind: "correct", space: space.name, entryId: entry.id, base: entry.current.version, cites: entry.current.evidence.map((e) => e.saveId).filter((id) => space.sources.some((source) => source.id === id)), draft: entry.current.text }) : stay(now);
    case "x": {
      const token = liveToken(state);
      if (token) return asking(now, { kind: "revoke", token: token.id, label: tokenLabel(token), draft: "" });
      if (space && item?.kind === "route") return can.includes("withdrawRoute") ? asking(now, { kind: "withdrawRoute", space: space.name, route: item.route.id, label: item.route.label || item.route.channel, draft: "" }) : stay(now);
      const own = ownSource(state, item);
      if (space && own) return asking(now, { kind: "withdraw", space: space.name, source: own.id, title: sourceName(own), draft: "" });
      return space && entry ? asking(now, { kind: "retire", space: space.name, entryId: entry.id, base: entry.version, draft: "" }) : stay(now);
    }
    case "v":
      return space && entry && can.includes("resolve") ? asking(now, { kind: "resolve", space: space.name, entryId: entry.id, base: entry.version, draft: "" }) : stay(now);
    case "y":
      if (space && item?.kind === "review" && item.review.type === "proposal") return { state: now, effect: { type: "write", space: space.name, body: { type: "accept", entryId: item.review.entryId, proposalId: item.review.proposal.proposalId } } };
      /** The version on screen goes with the consent, so a route that changed underneath is refused, never agreed to unseen. */
      if (space && item?.kind === "route" && can.includes("consent")) return { state: now, effect: { type: "consent", space: space.name, route: item.route.id, version: item.route.version } };
      return stay(now);
    case "m":
      return space && item?.kind === "tag" ? asking(now, { kind: "renameTag", space: space.name, from: item.tag.tag, draft: item.tag.tag }) : stay(now);
    case "n":
      if (space && item?.kind === "review" && item.review.type === "proposal") return asking(now, { kind: "reject", space: space.name, entryId: item.review.entryId, proposalId: item.review.proposal.proposalId, draft: "" });
      return stay(now);
    case "/":
      return asking(now, { kind: "filter", draft: state.filter });
    case "r":
      return { state: { ...now, status: " Reloading…" }, effect: { type: "reload" } };
    case "q":
      return { state: now, effect: { type: "quit" } };
    default:
      return stay(now);
  }
}

/** A short name for a source, for lists and the cite checklist. */
export const sourceName = (source: SpaceSource) => source.title || domain(source.url);
