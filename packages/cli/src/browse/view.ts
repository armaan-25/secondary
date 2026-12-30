// Pure terminal layout. Home lists directories, while a selection inside a directory drives
// the metadata pane. The same frame is used by browse and by the interactive server.
import { domain, fit, wrap } from "../render/cards";
import { fitSpans, justify, paint, plainText, type Span, span, widthOf } from "../render/spans";
import type { SharedSpace } from "./data";
import { type Action, actions, type Ask, changeName, changeWhat, type Cursor, directoryAt, directoryName, type Folder, focus, type Item, itemsIn, kindsFor, needsConsent, sameRow, type Setting, shownItems, shownTokens, sourceName, type State, spaceAt, spaceLabel, treeRows, waiting } from "./model";
import { fileMark } from "./file-icons";
import { entryState, previewLines, sourceMark } from "./preview";
import { authorTag, counted, fullDate, section, SHARED_COLOR, type Theme, WAITING_COLOR } from "./theme";

export interface Screen {
  width: number;
  height: number;
}

const FOLDER_ICONS: Record<Folder, string> = { sources: "↗", trash: "⌫", entries: "✎", review: "!", tags: "#", routes: "⇄", log: "↻" };
const SETUP: Record<Setting, [string, string]> = {
  team: ["@", "Team members"], connect: ["+", "Connect an agent"],
  integrations: ["⇄", "Integrations"], server: ["◉", "Server settings"],
};
const FOLDER_NAMES: Record<Folder, string> = { sources: "Sources", trash: "Trash", entries: "Entries", review: "Review", tags: "Tags", routes: "Capture routes", log: "Log" };

/** Render only the visible rows, keeping the cursor near the middle when possible. */
function windowed<T, R = Span[]>(rows: T[], index: number, height: number, render: (row: T, selected: boolean) => R): R[] {
  const top = Math.max(0, Math.min(index - Math.floor(height / 2), rows.length - height));
  return rows.slice(top, top + height).map((row, i) => render(row, top + i === index));
}

const marker = (selected: boolean, theme: Theme): Span => span(selected ? "› " : "  ", theme.accent);

/** Routes waiting for this person's consent. */
const toConsent = (space: SharedSpace, me: string) => space.routes.filter((route) => needsConsent(route, me)).length;

const SILVER = [
  [255, "      ▄████████▄                            ████"],
  [255, "    ▄███████████▌                          ▐███▌"],
  [253, "   ▐███▀    ▐███▌   ███▄██████▄     ▄██████████"],
  [251, "         ▄▄████▀   ▐████▀▀▀████▌   ▄████▀▀▀███▌"],
  [248, "     ▄▄██████▀     ████    ████  ████▀    ████"],
  [249, "  ▄█████▀▀        ▐███▌   ▐███▌ ▐███▌    ▐███▌"],
  [251, "▄█████▄▄▄▄▄▄▄▄    ████    ████  ▀████▄▄▄█████"],
  [253, "█████████████▀   ▐███▌   ▐███▌    ▀█████▀███▌"],
] as const;
const COMPACT = [
  [255, "  ▄▄▄▄             ██"],
  [253, " ▀▀ ▄██  ████▄  ▄████"],
  [249, " ▄██▀   ██  ██ ██  ██"],
  [252, "██████  ██  ██ ▀██▀██"],
] as const;

const EMPTY_FOLDER = [
  "┏━━━━┓",
  "┃    ┗━━━━━━━┓",
  "┃            ┃",
  "┃            ┃",
  "┗━━━━━━━━━━━━┛",
];
const FOLDER_WIDTH = Math.max(...EMPTY_FOLDER.map(row => row.length));

const center = (width: number, used: number) => " ".repeat(Math.max(0, Math.floor((width - used) / 2)));

function centerRows(rows: string[], height: number): string[] {
  const top = Math.max(0, Math.floor((height - rows.length) / 2));
  return Array.from({ length: height }, (_, i) => rows[i - top] ?? "");
}

function identity(me: string, space: SharedSpace | undefined, width: number, theme: Theme): string {
  const people = space?.browse?.people;
  const tone = people === 1 ? theme.accent : theme.fg(SHARED_COLOR);
  let details = [span("Signed in as ", theme.dim), span(me, theme.accent)];
  if (space) details.push(span("   ·   Space ", theme.dim), span(spaceLabel(space), theme.bold));
  if (people) details.push(span("   ·   ", theme.dim), span(people === 1 ? "Only you have access" : `${people} people have access`, tone));
  if (widthOf(details) > width) {
    const label = !people ? "" : people === 1 ? "Private" : `${people} people`;
    const room = Math.max(1, width - (label ? label.length + 3 : 0));
    const name = space ? `@${me} · ${spaceLabel(space)}` : `@${me}`;
    details = [span(fit(name, room).trimEnd(), theme.accent)];
    if (label) details.push(span(" · ", theme.dim), span(label, tone));
  }
  const used = Math.min(width, widthOf(details));
  return center(width, used) + paint(fitSpans(details, used));
}

function homeHeader(state: State, width: number, height: number, theme: Theme, menuRows: number): string[] {
  if (height < 3) return [];
  const rows = menuRows || Math.max(1, state.directories.length) + 2;
  const room = height - rows - 1;
  const space = spaceAt(state) ?? (state.spaces.length === 1 ? state.spaces[0] : undefined);
  const logo = width >= SILVER[0][1].length && room >= SILVER.length + 5 ? SILVER
    : width >= COMPACT[0][1].length && room >= COMPACT.length + 3 ? COMPACT : null;
  if (!logo) return [center(width, 3) + theme.bold(fit("2nd", Math.min(width, 3))), ...(room > 1 ? [""] : [])];

  const pad = center(width, Math.max(...logo.map(([, row]) => row.length)));
  const header = logo.map(([gray, row]) => pad + theme.fg(gray)(row));
  header.push("", identity(state.me, space, width, theme), "");
  if (room >= logo.length + 6) header.push("");
  return header;
}

function homeLines(state: State, width: number, height: number, theme: Theme): Span[][] {
  const { cursor, directories, spaces } = state;
  const inset = width >= 26 ? " " : "";
  const option = (label: string, selected: boolean) => [span(inset), marker(selected, theme), span(label)];
  const rows = directories.map((dir, i) => {
    const selected = cursor.at === "directory" && cursor.index === i;
    const space = spaces[dir.space]!;
    const label = directoryName(dir, spaces);
    const suffix = dir.project !== undefined && spaces.length > 1 ? spaceLabel(space) : "";
    const here = spaces.length > 1 && state.project?.space === space.name;
    const name = option(label, selected);
    const seen = state.seen?.[space.name];
    const count = seen === undefined ? 0 : dir.recent?.filter(seq => seq > seen).length ?? 0;
    if (count) name.push(span(`  +${count}`, theme.accent));
    if (suffix) name.push(span(`  ${suffix}`, theme.dim));
    if (here) name.push(span("  here", theme.dim));
    const right = dir.pending && width >= 24 ? [span(`${dir.pending} waiting   `, theme.fg(WAITING_COLOR))] : [];
    const row = justify(name, [...right, span(String(dir.items.length) + inset, theme.dim)], width);
    return selected ? selectedLine(row, width, theme) : row;
  });
  if (!rows.length) rows.push([span("  No spaces on this login.", theme.dim)]);
  if (height > 2) rows.push([span(inset + "─".repeat(Math.max(0, width - 2 * inset.length)), theme.rule)]);
  const settings = cursor.at === "settings";
  const row = option("Settings", settings);
  rows.push(settings ? selectedLine(row, width, theme) : row);
  return windowed(rows, cursor.at === "directory" ? cursor.index : rows.length - 1, height, line => line);
}

const ENTRY_MARKS = new Map([["constraint", "!"], ["preference", "★"], ["lesson", "✎"], ["objection", "×"]]);

function fileIcon(item: Item, theme: Theme): Span {
  if (item.kind === "source") return sourceMark(item.source, theme);
  if (item.kind === "entry" && item.entry.kind === "decision") return fileMark("✓", "Decision", theme);
  const symbol = item.kind === "entry" ? ENTRY_MARKS.get(item.entry.kind) ?? "✎" : "";
  return span(symbol.padEnd(3), theme.accent);
}

function fileName(item: Item, width: number): string {
  if (item.kind !== "source") return item.kind === "entry" ? item.entry.current!.text : "";
  const name = sourceName(item.source);
  if (name.length <= width || item.source.url.replace(/^https?:\/\//, "").split(/[?#]/, 1)[0] !== name) return name;
  const [host, ...path] = name.split("/");
  const last = path.filter(Boolean).at(-1);
  return last ? `${last}  ·  ${host}` : name;
}

export type Arrival = { id: string; step: number };

function directoryContents(state: State, width: number, height: number, theme: Theme, arrival?: Arrival): Span[][] {
  const dir = directoryAt(state);
  if (!dir) return [section("Settings", width, theme), [],
    [span("  ↗  ", theme.accent), span("Content")],
    [span("  @  ", theme.accent), span("Team members")],
    [span("  +  ", theme.accent), span("Connect an agent")],
    [span("  ⇄  ", theme.accent), span("Integrations")],
    [span("  ◉  ", theme.accent), span("Server settings")],
    [], [span("  ⏎  Open settings", theme.dim)]];
  if (!dir.items.length) return [[span("No items yet.", theme.dim)], [span("Open the directory and press a to add a link.", theme.dim)]];
  const saved = arrival && dir.items.find(item => item.kind === "source" && item.source.id === arrival.id);
  const receipt: Span[][] = [];
  if (saved?.kind === "source" && arrival) {
    const source = saved.source;
    const by = source.addedBy;
    const message = by.kind === "person" && source.exchange?.find(line => line.kind === "explanation" && line.author === by.id);
    const note = (message && message.text) || source.notes.find(n => n.by.kind === "person" && by.kind === "person" && n.by.id === by.id)?.text;
    const green = theme.fg(SHARED_COLOR);
    receipt.push([span("✓  Saved ", green), span("·  ", theme.dim), authorTag(source.addedBy, state.me, theme)]);
    receipt.push(arrival.step >= 1 ? [fileIcon(saved, theme), span(fileName(saved, width - 3), theme.bold)] : []);
    if (note) {
      for (const line of wrap("“" + note + "”", width - 3, 2)) {
        receipt.push(arrival.step >= 2 ? [span("│  ", green), span(line)] : []);
      }
    }
    receipt.push([]);
  }
  const limit = Math.max(0, Math.min(6, height) - receipt.length);
  const visible = dir.items.slice(0, limit + (saved ? 1 : 0)).filter(item => item !== saved).slice(0, limit);
  const rows = visible.map(item => {
    const by = item.kind === "source" ? item.source.addedBy : item.kind === "entry" ? item.entry.current?.adoptedBy : undefined;
    const author = authorTag(by, state.me, theme);
    author.text = "  " + fit(author.text, 14).trimEnd();
    const icon = fileIcon(item, theme);
    return justify([icon, span(fileName(item, width - widthOf([icon, author]) - 1))], [author], width);
  });
  const more = dir.items.length - rows.length - (saved ? 1 : 0);
  if (more > 0 && height > rows.length + receipt.length) rows.push([span(`   +${more} more`, theme.dim)]);
  return [...receipt, ...rows];
}

function selectedLine(row: Span[], width: number, theme: Theme, keepIcon = false): Span[] {
  const prefix = keepIcon ? row.slice(0, 1) : [];
  const text = fitSpans(row.slice(prefix.length), width - widthOf(prefix));
  return [...prefix, span(plainText(text), theme.inverse)];
}

/** An empty list has no selection or preview. Center its next step across the whole page. */
function emptyPage(title: string, hint: string, width: number, height: number, theme: Theme): Span[][] {
  const centered = (text: string, style: Span["paint"]) => {
    const label = fit(text, width).trimEnd();
    return [span(center(width, [...label].length)), span(label, style)];
  };
  const rows = [centered(title, theme.bold)];
  if (hint) {
    const lines = wrap(hint, Math.min(54, width), 3);
    if (height >= lines.length + 4) rows.push([]);
    rows.push(...lines.map(line => centered(line, theme.dim)));
    if (height >= rows.length + EMPTY_FOLDER.length + 3 && width >= FOLDER_WIDTH) {
      const pad = center(width, FOLDER_WIDTH);
      rows.unshift(...EMPTY_FOLDER.map(row => [span(pad), span(row, theme.accent)]), []);
    }
  }
  return rows.slice(0, height);
}

/** Directory contents and search results share the same row and preview. */
function contentLines(state: State, cursor: Extract<Cursor, { at: "list" | "search" }>, width: number, height: number, theme: Theme): Span[][] {
  const rows = cursor.at === "list" ? state.directories[cursor.directory]!.items : cursor.matches;
  if (!rows.length) return cursor.at === "search"
    ? emptyPage("No matches", "Press / to search again.", width, height, theme)
    : emptyPage("No items yet", "Press a to add a link.", width, height, theme);
  return windowed<Item | { item: Item; directory: number }>(rows, cursor.index, height, (row, selected) => {
    const item = "item" in row ? row.item : row;
    const dir = "directory" in row ? state.directories[row.directory] : undefined;
    const name = [marker(selected, theme)];
    if (width >= 20) name.unshift(fileIcon(item, theme));
    if (item.kind === "entry") name.push(span(item.entry.kind + "  ", theme.dim));
    const suffix = dir && width >= 26 ? [span(fit(directoryName(dir, state.spaces), Math.min(16, Math.floor(width / 3))).trimEnd(), theme.dim)] : [];
    name.push(span(fileName(item, width - widthOf(name) - widthOf(suffix) - (suffix.length ? 1 : 0))));
    const line = justify(name, suffix, width);
    return selected ? selectedLine(line, width, theme, width >= 20) : line;
  });
}

function settingsLines(state: State, width: number, height: number, theme: Theme): Span[][] {
  const { cursor } = state;
  const lines: Span[][] = [];
  let at = 0;
  const group = (name: string) => {
    if (lines.length && height >= 14) lines.push([]);
    lines.push(section(name, width, theme));
  };
  for (const row of treeRows(state)) {
    const here = sameRow(row, cursor);
    const option = (icon: string, label: string, detail: string, queued = 0) => {
      if (here) at = lines.length;
      const total = queued && detail !== String(queued) ? ` · ${detail} total` : "";
      const right = queued && width >= 32 ? [span(`${queued} waiting`, theme.fg(WAITING_COLOR)), span(total, theme.dim)] : [span(detail, theme.dim)];
      lines.push(justify([span(icon.padEnd(3), queued ? theme.fg(WAITING_COLOR) : theme.accent), marker(here, theme),
        span(label, row.at === "space" ? theme.bold : undefined)], right, width));
    };
    if (row.at === "connect" || (row.at === "tokens" && !lines.length)) group("Global settings");
    if (row.at === "tokens") {
      option("◇", "Agent access & tokens", String(state.tokens?.filter(token => !token.revokedAt).length ?? 0));
      continue;
    }
    const space = state.spaces[row.space]!;
    if (row.at === "space") {
      if (!lines.length) group("Space settings");
      else if (height >= 14) lines.push([]);
      option("◆", spaceLabel(space) + (state.project?.space === space.name ? "  here" : ""), space.browse ? space.browse.owner ? "owner" : "member" : "");
    } else if (row.at === "folder") {
      if (row.folder === "routes") group("More");
      const queued = row.folder === "review" ? waiting(space) : row.folder === "routes" ? toConsent(space, state.me) : 0;
      const count = row.folder === "log" ? `latest ${space.log.last}` : itemsIn(space, row.folder).length;
      option(FOLDER_ICONS[row.folder], FOLDER_NAMES[row.folder], String(count), queued);
    } else {
      const detail = row.at === "team" ? String(space.browse?.people ?? "") : row.at === "connect" ? "MCP"
        : row.at === "integrations" ? "3 sources"
        : state.server ? state.server.local ? "local" : "remote" : "";
      option(...SETUP[row.at], detail);
    }
  }
  if (!lines.length) return [[span(state.filter ? "Nothing matches." : "No spaces or tokens available.", theme.dim)]];
  return windowed(lines, at, height, (line, selected) => selected ? selectedLine(line, width, theme, true) : line);
}

function itemRow(item: Item, space: SharedSpace, selected: boolean, me: string, width: number, theme: Theme): Span[] {
  const name = (text: string): Span => span(text, selected ? theme.bold : undefined);
  if (item.kind === "source") {
    const prefix = space.hidden?.get(item.source.id) === "blocked"
      ? [marker(selected, theme), span("blocked  ", theme.fg(WAITING_COLOR))]
      : [fileIcon(item, theme), marker(selected, theme)];
    return [...prefix, name(fileName(item, width - widthOf(prefix)))];
  }
  if (item.kind === "entry") {
    const shown = entryState(space, item.entry);
    return justify(
      [fileIcon(item, theme), marker(selected, theme), span(`${item.entry.kind}  `, theme.dim), ...(shown === "active" ? [] : [span(`${shown} `, theme.fg(WAITING_COLOR))]), name(item.entry.current?.text ?? "")],
      [span(`v${item.entry.version}  `, theme.dim), authorTag(item.entry.current?.adoptedBy, me, theme)],
      width,
    );
  }
  if (item.kind === "tag") return justify([marker(selected, theme), name(`#${item.tag.tag}`)], [span(counted(item.tag.count, "source", "sources"), theme.dim)], width);
  if (item.kind === "route") {
    const { route } = item;
    const waits = needsConsent(route, me);
    return justify(
      [marker(selected, theme), name(route.label || route.channel), span(`  ${route.participants.join(" and ")}`, theme.dim)],
      [span(waits ? "needs your consent" : route.status.replace(/_/g, " "), waits ? theme.fg(WAITING_COLOR) : theme.dim), span(`  v${route.version}`, theme.dim)],
      width,
    );
  }
  if (item.kind === "change") {
    const { change } = item;
    return justify(
      [marker(selected, theme), span(String(change.seq).padStart(5), theme.dim), span("  "), name(changeName(space, change))],
      [change.by ? authorTag(change.by, me, theme) : span("the server", theme.dim), span(`  ${changeWhat(change)}`, theme.dim)],
      width,
    );
  }
  const { review } = item;
  const label = review.type === "proposal" ? (review.proposal.inference ? "inference" : review.newEntry ? "proposal" : "correction") : review.type === "stale_evidence" ? "stale evidence" : review.type === "conflict" ? "conflict" : "possible duplicate";
  const words = review.type === "proposal" ? review.proposal.text : review.type === "possible_duplicate" ? review.entries.map((ref) => ref.entryId).join(" and ") : (item.entry?.current?.text ?? "");
  return justify([marker(selected, theme), span(`${label}  `, theme.fg(WAITING_COLOR)), name(words)], review.type === "proposal" ? [authorTag(review.proposal.by, me, theme)] : [], width);
}

function itemLines(state: State, cursor: Extract<Cursor, { at: "item" }>, width: number, height: number, theme: Theme): Span[][] {
  const space = state.spaces[cursor.space]!;
  const items = shownItems(state, cursor.space, cursor.folder);
  if (!items.length) {
    if (state.filter) return emptyPage("No matches", "Press Esc to clear the filter.", width, height, theme);
    const hints: Record<Folder, [string, string]> = {
      sources: ["No sources yet", "Press a to add a link."],
      entries: ["No entries yet", "Press d to record an entry."],
      review: ["Review is clear", "Proposals and changes that need attention appear here."],
      tags: ["No tags yet", "Press a to define a tag and choose its first source."],
      trash: ["Trash is empty", "Items stay recoverable here for 30 days."],
      routes: ["No capture routes", "Conversations appear here after you set up capture."],
      log: ["No changes yet", "Updates appear here as people add material."],
    };
    return emptyPage(...hints[cursor.folder], width, height, theme);
  }
  return windowed(items, cursor.index, height, (item, selected) => {
    const row = itemRow(item, space, selected, state.me, width, theme);
    return selected ? selectedLine(row, width, theme, item.kind === "source" || item.kind === "entry") : row;
  });
}

function tokenLines(state: State, index: number, width: number, height: number, theme: Theme): Span[][] {
  const tokens = shownTokens(state);
  if (!tokens.length) return state.filter
    ? emptyPage("No matches", "Press Esc to clear the filter.", width, height, theme)
    : emptyPage("No tokens", "Your logins and connected agents appear here.", width, height, theme);
  return windowed(tokens, index, height, (token, selected) => {
    const row = justify(
      [span(token.agent ? "◇  " : "@  ", token.revokedAt ? theme.dim : theme.accent), marker(selected, theme),
        span(token.agent || token.person, theme.bold), span(token.agent ? "  agent" : "  person", theme.dim)],
      [span(token.revokedAt ? "revoked" : "active", theme.fg(token.revokedAt ? WAITING_COLOR : SHARED_COLOR))],
      width,
    );
    return selected ? selectedLine(row, width, theme, true) : row;
  });
}

function heading(state: State, width: number, theme: Theme): Span[] {
  const { cursor } = state;
  const space = spaceAt(state);
  const dir = directoryAt(state);
  const parts = [span("secondary", theme.dim)];
  const add = (text: string) => parts.push(span(" / ", theme.dim), span(text, theme.bold));
  let detail = "";
  let tone = theme.dim;
  let position = "";
  if (cursor.at === "list" || cursor.at === "search") {
    if (cursor.at === "search") add("Search");
    else if (dir) add(directoryName(dir, state.spaces));
    const count = cursor.at === "search" ? cursor.matches.length : dir?.items.length ?? 0;
    if (count && width >= 50) position = `${cursor.index + 1} / ${count}`;
    const access = space?.browse;
    if (access && access.people > 1) tone = theme.fg(SHARED_COLOR);
    const visibility = access && (access.people === 1 ? "private" : `shared · ${access.people} people`);
    detail = [cursor.at === "search" || dir?.project !== undefined ? space && spaceLabel(space) : "", visibility].filter(Boolean).join(" · ");
  } else if (cursor.at !== "directory" && cursor.at !== "settings") {
    add("Settings");
    if (cursor.at === "item" && space) {
      add(spaceLabel(space));
      add(cursor.collection ? "#" + cursor.collection : FOLDER_NAMES[cursor.folder]);
    } else if (cursor.at === "token") add("Your tokens");
    else if (cursor.at === "team" || cursor.at === "connect" || cursor.at === "integrations" || cursor.at === "server") add(SETUP[cursor.at][1]);
    if (cursor.at === "connect" || cursor.at === "integrations" || cursor.at === "server" || cursor.at === "tokens" || cursor.at === "token") detail = "Global";
    else if (cursor.at === "team" || cursor.at === "folder") detail = space ? spaceLabel(space) : "";
  }
  if (state.filter && !state.ask) parts.push(span(`  “${state.filter}”`, theme.dim));
  const right: Span[] = [];
  if (state.look && !(cursor.at in SETUP)) add("Quick Look");
  if (detail && widthOf(parts) + [...detail].length + position.length + 7 <= width) right.push(span(detail, tone));
  if (position) right.push(span((right.length ? "    " : "") + position, theme.accent));
  return headerParts(parts, right, width);
}

function headerParts(left: Span[], right: Span[], width: number): Span[] {
  const title = right.length ? [...left, span("    "), ...right] : left;
  return widthOf(title) <= width ? title : justify(left, right, width);
}

/** The same compact masthead and content edge on every page below home. */
function pageHeader(width: number, height: number, theme: Theme, symbol: string, title: (room: number) => Span[]): string[] {
  if (height < 3) return [];
  const mark = width >= 42 ? symbol + "  " : "";
  const parts = title(width - mark.length);
  const lines = [center(width, mark.length + widthOf(parts)) + theme.accent(mark) + paint(parts)];
  if (height >= 6) lines.push(theme.rule("─".repeat(width)));
  if (height >= 16) lines.push("");
  return lines;
}

const LABELS: Record<Action, string> = {
  client: "tab client",
  team: "t team",
  connect: "c connect",
  integrations: "I integrations",
  server: "s server",
  manage: ", settings",
  inbox: "w review",
  in: "⏎ open",
  out: "⌫ up",
  look: "space preview",
  open: "⏎ open link",
  follow: "⏎ show it",
  source: "a add",
  withdraw: "x withdraw",
  tag: "t tag",
  record: "d record",
  invite: "i invite",
  correct: "c correct",
  retire: "x retire",
  resolve: "v resolve",
  review: "y/n review",
  rename: "m rename",
  consent: "y consent",
  stop: "s stop",
  withdrawRoute: "x withdraw",
  revoke: "x revoke",
  find: "/ search",
  reload: "r reload",
  quit: "q quit",
};

/** All contextual shortcuts are available under ? even when the footer is narrow. */
export function keyBar(state: State): string {
  if (state.cursor.at === "item" && state.cursor.folder === "trash") return "↑↓ select  u restore  esc back";
  if (state.cursor.at === "item" && state.cursor.folder === "sources") {
    const shown = focus(state);
    const blocked = shown.kind === "item" && shown.item.kind === "source" && shown.space.hidden?.get(shown.item.source.id) === "blocked";
    return "↑↓ select  a add  " + (blocked ? "b unblock" : "t tags  b block  x trash") + "  / search  esc back";
  }
  if (state.cursor.at === "item" && state.cursor.folder === "tags") return "↑↓ select  ⏎ open  a new tag  m rename  / search  esc back";
  if (state.cursor.at === "server") return serverKeys(state).concat("esc back", "q quit").join("  ");
  if (state.look && state.cursor.at === "space" && spaceAt(state)?.browse?.owner) return "n rename  space close  q quit";
  if (state.look && state.cursor.at === "connect") return "tab client  esc back  q quit";
  if (state.cursor.at === "integrations") {
    if (!state.look) return "⏎ integrations  ↑↓ select  ⌫ back";
    const provider = state.integration?.provider ?? "Slack";
    const extra = provider === "Slack" ? "s scope  a my apps  " : provider === "Gmail" ? "a clients  " : "";
    return `←→ source  ⏎ open  ${extra}c copy link  esc back`;
  }
  if (state.look && state.cursor.at === "team" && actions(state).includes("invite")) return "i invite  esc back  q quit";
  if (state.look) return `${focus(state).kind === "item" ? "←→ previous and next  " : ""}${actions(state).includes("open") ? "⏎ open link  " : ""}space close  q quit`;
  const keys = actions(state).map(action => LABELS[action]);
  if (state.cursor.at === "space" && spaceAt(state)?.browse?.owner) keys.unshift("n rename");
  const { cursor } = state;
  if (spaceAt(state) && (cursor.at === "directory" || cursor.at === "list" || cursor.at === "search")) {
    keys.push("u catch up", "o questions", "Q ask", "b handoffs", "H leave handoff", "G contributors", "R recall", "f freshness");
    if (cursor.at !== "search") keys.push("e export Markdown");
    const shown = focus(state);
    if (shown.kind === "item" && shown.item.kind === "source") {
      const { source } = shown.item;
      keys.push("g connections", "n add note", "p private note", "P my notes");
      if (/^https?:/i.test(source.url)) keys.push("F report link");
      if (source.discussion === "question") keys.push("Y answer", "U reopen");
    }
  }
  return keys.join("  ");
}

function shortcuts(state: State): string {
  if (state.assigningTag) return `#${state.assigningTag}  ↑↓ choose source  ⏎ tag  esc cancel`;
  if (state.panel) {
    const { request, index, result } = state.panel;
    const item = result?.rows[index];
    const action = item?.question ? "y confirm answer" : request.type === "private" ? "s promote" : "⏎ locate";
    return ["esc back", item && "↑↓ select", item && action, request.offset && "[ previous", result?.more && "] more", item && "PgUp/PgDn text"].filter(Boolean).join("  ");
  }
  if (state.look || state.cursor.at === "integrations") return keyBar(state);
  if (state.help) return "esc close";
  const { cursor } = state;
  const can = actions(state);
  if (cursor.at === "item" && ["tags", "sources", "trash"].includes(cursor.folder)) return keyBar(state);
  if (cursor.at === "item" && cursor.folder === "routes") {
    const shown = focus(state);
    if (shown.kind === "item" && shown.item.kind === "route" && shown.item.route.local && shown.item.route.status !== "stopped") {
      return "p " + (shown.item.route.local === "on" ? "pause" : "resume") + "  s stop  x withdraw  esc back  ? keys";
    }
  }
  if (can.includes("team")) {
    if (cursor.at === "server") return [...serverKeys(state), "t access", "⏎ details", "⌫ back"].join("  ");
    if (cursor.at === "connect") return "tab client  ⏎ details  ↑↓ select  ⌫ back";
    if (cursor.at === "team") {
      const shown = focus(state);
      return [shown.kind === "setting" && shown.member && "←→ member  e role", can.includes("invite") && "i invite",
        state.spaces.length > 1 && "tab space", "⏎ details", "↑↓ select", "⌫ back"].filter(Boolean).join("  ");
    }
    const open = cursor.at === "folder" ? "⏎ open" : "⏎ details";
    const extra = can.includes("invite") ? [LABELS.invite] : [];
    if (state.spaces.length > 1) extra.unshift("tab space");
    if (cursor.at === "space" && spaceAt(state)?.browse?.owner) extra.unshift("n rename");
    return ["↑↓ select", open, state.more ? "m less" : "m more", ...extra, LABELS.integrations, LABELS.team, LABELS.connect, LABELS.server, "⌫ back", "? keys"].join("  ");
  }
  const main = cursor.at === "list" || cursor.at === "search";
  const home = cursor.at === "directory" || cursor.at === "settings";
  const keys = home ? ["↑↓ navigate"] : focus(state).kind === "none" ? [] : ["↑↓ select"];
  if (can.includes("in") || can.includes("open") || can.includes("follow")) keys.push("⏎ open");
  if (can.includes("look")) keys.push("space preview");
  if (main || home) {
    keys.push("/ search");
    if (cursor.at === "directory") {
      if (state.spaces.length > 1) keys.push("tab space");
      const space = spaceAt(state);
      const seen = space && state.seen?.[space.name];
      keys.push(seen !== undefined && space && space.log.last > seen ? "u updates*" : "u updates");
    }
    if (home && directoryAt(state)?.pending) keys.push("w review");
  } else {
    const extra = can.filter(a => !["in", "out", "look", "open", "follow", "source", "record", "find", "reload", "quit"].includes(a));
    keys.push(...extra.map(a => LABELS[a]));
  }
  if (!home) keys.push("⌫ back");
  keys.push("? keys");
  if (home) keys.push("q quit");
  return keys.join("  ");
}

function serverKeys(state: State): string[] {
  const keys = ["S hosting", state.project?.space === spaceAt(state)?.name ? "f copy folder" : "b set default"];
  if (spaceAt(state)?.browse?.owner) keys.push("n rename");
  if (state.spaces.length > 1) keys.push("tab space");
  if (state.server?.alternatives?.length) keys.push("v server");
  return keys;
}

/** The path bar's question, and the keys that answer it. */
export function prompt(ask: Ask, state: State): { left: string; keys: string } {
  const cancel = "esc cancel ";
  switch (ask.kind) {
    case "role":
      return { left: ` ${ask.space} · set ${ask.member} to ${ask.role}? Type yes  ${ask.draft}█`, keys: `⏎ apply   ${cancel}` };
    case "newTag":
      return { left: ` New tag · ${ask.space}  ${ask.draft}█`, keys: `⏎ choose source   ${cancel}` };
    case "server":
      return { left: ` Use ${ask.address}? yes  ${ask.draft}█`, keys: `tab next   ⏎ switch   ${cancel}` };
    case "project":
      return ask.change === "bind"
        ? { left: ` Set .secondary.json to ${ask.space}? yes  ${ask.draft}█`, keys: `⏎ apply   ${cancel}` }
        : { left: ` ${ask.space} · folder or - for off  ${ask.draft}█`, keys: `⏎ save   ${cancel}` };
    case "export":
      return { left: ` New Markdown file for ${ask.directory}  ${ask.draft}█`, keys: `⏎ export   ${cancel}` };
    case "team": {
      const labels = {
        note: "Shared note", private: "On this device only", flag: "Link status (broken, outdated, verified)",
        question: "Ask", handoff: "Handoff", recall: "Recall", people: "Who contributed to",
        promote: "Share this note with everyone", discard: "Delete this note", reopen: "Reopen question",
        answer: ask.confirm ? "Confirm this answer" : "Answer with source id or entry id@version",
      };
      const suffix = ask.confirm ? "? type yes" : "";
      return { left: ` ${labels[ask.action]} · ${ask.space}${suffix}  ${ask.draft}█`, keys: `⏎ submit   ${cancel}` };
    }
    case "filter":
      return { left: ` / ${ask.draft}█`, keys: `⏎ keep   esc clear ` };
    case "source": {
      const access = state.spaces.find(s => s.name === ask.space)?.browse;
      const readers = access ? access.people === 1 ? " · private" : ` · ${access.people} people` : "";
      const label = { url: "Link", title: "Title", note: "Note", tags: "Tags (space separated)" }[ask.step];
      const cycle = state.spaces.length > 1 ? "tab space   " : "";
      return { left: ` ${ask.space}${readers} · ${label}  ${ask.draft}█`, keys: `${cycle}⏎ ${ask.step === "tags" ? "add" : "next"}   ${cancel}` };
    }
    case "tags": {
      const source = state.spaces.find((space) => space.name === ask.space)?.sources.find((s) => s.id === ask.source);
      return { left: ` tags on “${source ? sourceName(source) : ask.source}”, separated by spaces: ${ask.draft}█`, keys: `⏎ save   ${cancel}` };
    }
    case "invite":
      return { left: ` invite to ${ask.space}, their name: ${ask.draft}█`, keys: `⏎ invite   ${cancel}` };
    case "withdrawRoute":
      return { left: ` stop “${ask.label}” and take back everything it shared, for good? type yes: ${ask.draft}█`, keys: `⏎ answer   ${cancel}` };
    case "pickKind":
      return { left: ` record in ${ask.space}: pick a kind${ask.target ? " (an objection disputes the focused entry)" : ""}`, keys: `↑↓ choose   ⏎ pick   ${cancel}` };
    case "text":
      return { left: ` ${ask.record}: ${ask.draft}█`, keys: `⏎ next   ${cancel}` };
    case "cites":
      return { left: ` cite sources for “${ask.text}”: ${counted(ask.picked.length, "chosen", "chosen")}`, keys: `↑↓ move   space cite   ⏎ record   ${cancel}` };
    case "correct":
      return { left: ` correct v${ask.base}: ${ask.draft}█`, keys: `⏎ correct   ${cancel}` };
    case "retire":
      return { left: ` retire v${ask.base}, why (optional): ${ask.draft}█`, keys: `⏎ retire   ${cancel}` };
    case "resolve":
      return { left: ` resolve, note (optional): ${ask.draft}█`, keys: `⏎ resolve   ${cancel}` };
    case "reject":
      return { left: ` reject, because: ${ask.draft}█`, keys: `⏎ reject   ${cancel}` };
    case "withdraw":
      return { left: ` erase “${ask.title}” for everyone, for good? type yes: ${ask.draft}█`, keys: `⏎ answer   ${cancel}` };
    case "renameSpace":
      return { left: ` name for ${ask.space}  ›  ${ask.draft}█`, keys: `⏎ rename for everyone   ${cancel}` };
    case "renameTag":
      return { left: ` rename #${ask.from} in ${ask.space} to (a tag in use merges): ${ask.draft}█`, keys: `⏎ rename   ${cancel}` };
    case "revoke":
      return { left: ` revoke ${ask.label} for good? Its next request fails. type yes: ${ask.draft}█`, keys: `⏎ answer   ${cancel}` };
  }
}

/** The dropdown a question opens over the bottom rows: kinds, the cite checklist, or spaces. */
export function menu(ask: Ask, state: State, width: number, theme: Theme): Span[][] {
  const rows = (labels: { text: string; checked?: boolean }[], index: number): Span[][] => [
    section(ask.kind === "cites" ? "Cite sources" : "Record type", width, theme),
    ...labels.map(({ text, checked }, i) => {
      const box = checked === undefined ? "" : checked ? "[x] " : "[ ] ";
      return i === index ? [span(fit(`› ${box}${text}`, width), theme.inverse)] : [span(`  ${box}${text}`)];
    }),
  ];
  if (ask.kind === "pickKind") return rows(kindsFor(ask.target).map((kind) => ({ text: kind })), ask.index);
  if (ask.kind === "cites") {
    const sources = state.spaces.find((space) => space.name === ask.space)?.sources ?? [];
    return rows(sources.map((source) => ({ text: `${sourceName(source)}  ${domain(source.url)}`, checked: ask.picked.includes(source.id) })), ask.index);
  }
  return [];
}

function helpLines(state: State, width: number, theme: Theme): Span[][] {
  const hints = keyBar(state).split("  ");
  const longest = Math.max(...hints.map(hint => [...hint].length)) + 1;
  const columns = Math.max(1, Math.min(5, Math.floor(width / longest)));
  const columnWidth = Math.floor(width / columns);
  const lines = [section("Keyboard shortcuts", width, theme)];
  for (let i = 0; i < hints.length; i += columns) {
    const row = hints.slice(i, i + columns).flatMap(hint => {
      const space = hint.indexOf(" ");
      return fitSpans([span(hint.slice(0, space), theme.accent), span(hint.slice(space), theme.dim)], columnWidth);
    });
    lines.push(row);
  }
  return lines;
}

/** Prompts and server messages take precedence over shortcuts. */
function footer(state: State, screenWidth: number, contentWidth: number, theme: Theme): string {
  const { left, keys } = state.ask ? prompt(state.ask, state) : { left: state.status, keys: shortcuts(state) };
  const width = Math.min(screenWidth, Math.max(contentWidth, [...left].length + 1));
  const band = (text: string) => center(screenWidth, width) + theme.band(text);
  const ask = state.ask;
  if ((ask?.kind === "team" || ask?.kind === "export") && [...left].length > width) {
    const label = ask.kind === "export" ? "File" : ({
      note: "Shared", private: "Private", promote: "Share", discard: "Delete", reopen: "Reopen", flag: "Status",
      question: "Ask", answer: "Answer", people: "Who", recall: "Recall", handoff: "Handoff",
    })[ask.action];
    const confirm = ask.kind === "team" && ask.confirm ? "? yes" : "";
    const prefix = `${label} ${ask.space}${confirm} `;
    const head = [...prefix].length <= width - (confirm ? 4 : 12) ? prefix : `${label}${confirm} `;
    const draft = [...ask.draft, "█"];
    if ([...head].length >= width) return band(fit(label, width - 1).slice(0, width - 1) + "█");
    const room = width - [...head].length;
    const tail = draft.length <= room ? draft.join("") : room === 1 ? "█" : "…" + draft.slice(1 - room).join("");
    return band(fit(head + tail, width));
  }
  const parts = keys.trimEnd().split("  ");
  const room = width - [...left].length - (left ? 2 : 1);
  while (parts.length && [...parts.join("  ")].length > room) parts.pop();
  const shown = parts.join("  ");
  const hotkeys = shown.replace(/(^|  )(\S+)(?= )/g, (_, gap, key) => gap + theme.key(key));
  if (left) return band(fit(left, width - [...shown].length) + hotkeys);
  const indent = center(width, [...shown].length);
  return band(indent + hotkeys + " ".repeat(Math.max(0, width - indent.length - [...shown].length)));
}

function reportFrame(panel: NonNullable<State["panel"]>, me: string, width: number, height: number, theme: Theme, now: number) {
  const { request, result, space, index } = panel;
  const symbols = { related: "↔", questions: "?", people: "@", handoffs: "→", catchup: "↻", recall: "⌕", freshness: "◷", private: "✎" };
  const titles = { related: "Connections", questions: "Open questions", people: "Contributors", handoffs: "Handoffs",
    catchup: "Catch up", recall: "Recall", freshness: "Freshness", private: "Private notes · only on this device" };
  const rows = result?.rows ?? [];
  const current = rows[index];
  const header = pageHeader(width, height + 1, theme, symbols[request.type], room => headerParts(
    [span(space + "  /  ", theme.dim), span(titles[request.type], theme.bold), span(request.query ? "  “" + request.query + "”" : "", theme.dim)],
    current && room >= 30 ? [span(`${index + 1} / ${rows.length}${result?.more ? "+" : ""}`, theme.accent)] : [], room));
  const body = height - header.length;
  if (!current) {
    const empty = {
      questions: ["No open questions", "Press Esc, then Q to ask one."],
      handoffs: ["No handoffs yet", "Press Esc, then H to leave a handoff."],
      catchup: ["You’re caught up", "New changes will appear here."],
      freshness: ["Nothing due for review", "Reported issues and older papers appear here."],
      related: ["No connections yet", "Related sources and decisions will appear here."],
      private: ["No private notes", "Press Esc, then p to add one on this device."],
      recall: ["No matching material", "Press Esc, then R to try another topic."],
      people: ["No matching contributors", "Press Esc, then G to try another topic."],
    } as const;
    const [title, hint] = result ? empty[request.type] : ["Loading…", ""];
    return { header, lines: emptyPage(title, hint, width, body, theme).map(paint) };
  }
  const split = width >= 70;
  const listWidth = split ? columnWidth(width) : width;
  const detailWidth = split ? width - listWidth - 5 : width;
  const listHeight = split ? body : Math.min(rows.length, Math.floor(body / 3));
  const separator = !split && body >= 5 ? 1 : 0;
  const detailHeight = Math.max(1, split ? body : body - listHeight - separator);
  const left = windowed(rows, index, listHeight, (row, selected) => {
    const parts = [marker(selected, theme), span(row.by ? row.by + "  " : "", row.by === me ? theme.accent : theme.fg(SHARED_COLOR))];
    if (request.type === "catchup" || request.type === "freshness" || request.type === "questions") parts.push(span(row.label + "  ", theme.dim));
    parts.push(span(row.detail));
    return selected ? selectedLine(parts, listWidth, theme) : parts;
  });
  const right: Span[][] = [];
  const about = [current.label, current.by, current.at && fullDate(current.at, now)].filter(Boolean).join("  ·  ");
  const question = rows.find(row => row.ref === current.question);
  const add = (text: string, style?: Span["paint"]) => {
    for (const line of wrap(text, detailWidth, Infinity)) right.push([span(line, style)]);
  };
  add(about, theme.bold);
  const prompt = current.prompt ?? question?.detail;
  if (prompt) add(prompt, theme.accent);
  if (current.contributions) add(counted(current.contributions, "contribution", "contributions") + " on matching material", theme.dim);
  right.push([]);
  add(current.detail);
  right.push([], section("Reference", detailWidth, theme));
  add([current.ref, current.message, current.seq && "#" + current.seq].filter(Boolean).join("   "), theme.dim);
  if (current.url) add(current.url, theme.dim);
  if (separator) left.push([span("─".repeat(width), theme.rule)]);
  const pages = Math.max(1, Math.ceil(right.length / detailHeight));
  const page = ((panel.page % pages) + pages) % pages;
  const visible = right.slice(page * detailHeight, (page + 1) * detailHeight);
  const lines = split ? panes(left, visible, width, body, theme) : [...left, ...visible].map(row => paint(fitSpans(row, width)));
  return { header, lines };
}

const columnWidth = (width: number) => Math.floor((width - 5) / 2);

/** A longer detail panel must not move the file under the cursor. */
function panes(left: Span[][], right: Span[][], width: number, height: number, theme: Theme, minimum = 0): string[] {
  const leftWidth = columnWidth(width);
  const rightWidth = width - leftWidth - 5;
  const rows = Math.min(height, Math.max(minimum, left.length, right.length));
  const start = (length: number) => Math.max(0, Math.floor((height - length) / 2) - Math.floor((height - rows) / 2));
  const a = start(left.length);
  const b = start(right.length);
  const divider = theme.rule("  │  ");
  return Array.from({ length: rows }, (_, i) =>
    paint(fitSpans(left[i - a] ?? [], leftWidth)) + divider + paint(fitSpans(right[i - b] ?? [], rightWidth)));
}

function hostingFrame(state: State, width: number, height: number, theme: Theme): string {
  const { host, step, draft, name, space } = state.hosting!;
  const local = host === "local";
  const choosing = step === "choose";
  const size = Math.min(58, width < 28 ? width : width - 4);
  const pad = center(width, size);
  const line = (value: string, tone = theme.dim) => pad + tone(fit(value, size));
  const rows: string[] = [];
  if (height >= 19 && size >= 26) {
    for (const [gray, text] of COMPACT) rows.push(center(width, COMPACT[0][1].length) + theme.fg(gray)(text));
    rows.push("");
  }
  rows.push(pad + paint(section(choosing ? "Server hosting" : local ? "Local server" : "Cloudflare", size, theme)), "");
  if (choosing) {
    const option = (selected: boolean, label: string) =>
      line((selected ? " › " : "   ") + label, selected ? theme.inverse : theme.bold);
    rows.push(option(local, state.server?.local ? "Local server   ·   running" : "Start local server"),
      option(!local, "Deploy to Cloudflare"), "");
    const hint = local ? "On this computer only. Data stays on disk after stop."
      : "HTTPS in your account. Local spaces stay here.";
    rows.push(...wrap(hint, size, 3).map(s => line(s)), line("i  Sign in to Cloudflare", theme.accent));
  } else {
    if (name) rows.push(line("Owner    " + name, theme.bold));
    if (space) rows.push(line("Space    " + space, theme.bold));
    if (step === "confirm") {
      const note = local ? "Starts on loopback. Ctrl-C at the server prompt stops it."
        : "Creates or replaces secondary-spaces and its admin secret. Workers AI off. No local data is copied. Charges may apply.";
      rows.push("", ...wrap(note, size, Infinity).map(s => line(s, local ? theme.dim : theme.fg(WAITING_COLOR))));
    }
    if (step !== "confirm" || !local) {
      const prompt = step === "name" ? "Your name" : step === "space" ? "First space (default main)" : "Type deploy to confirm";
      rows.push("", line(prompt), line([...("› " + draft + "█")].slice(-size).join(""), theme.accent));
    }
  }
  if (state.status) rows.push("", ...wrap(state.status, size, 3).map(s => line(s, theme.fg(WAITING_COLOR))));
  const keys = choosing ? " ↑↓ select   ⏎ open   esc back" : step !== "confirm" ? " ⏎ next   esc cancel"
    : local ? " ⏎ start   esc cancel" : " ⏎ deploy   esc cancel";
  rows.push("", line(keys, theme.band));
  return centerRows(rows.slice(-height), height).join("\r\n");
}

function inviteFrame(invite: NonNullable<State["invite"]>, status: string, width: number, height: number, theme: Theme, now: number): string {
  const size = Math.min(58, width);
  const pad = center(width, size);
  const line = (value: string, tone = theme.dim) => pad + tone(fit(value, size));
  const rows = [
    pad + paint(fitSpans(section("Invite " + invite.name, size, theme), size)),
    line(`${invite.space}  ·  One use  ·  Expires ${fullDate(invite.expiresAt, now)}`),
    "",
    line("c  Copy install and join command", theme.accent),
    line("   First time · Git and Node 24 with npm"),
    line("j  Copy join command", theme.accent),
    line("   Already using Secondary"),
    "",
    ...wrap(invite.local ? "This computer only. For another device, invite from an HTTPS server." : "Send one command privately.", size, Infinity)
      .map(s => line(s, invite.local ? theme.fg(WAITING_COLOR) : theme.dim)),
  ];
  if (status) rows.push(...wrap(status.trim(), size, Infinity).map(s => line(s, theme.bold)));
  if (invite.manual) {
    const command = wrap(invite.manual, width, Infinity);
    rows.push(...(command.length + 3 <= height ? command : [line("Enlarge the terminal to see the full command.")]));
  }
  rows.push("", line(" esc  Done", theme.band));
  return centerRows(rows.slice(-height), height).join("\r\n");
}

/** A single frame, including the footer. No redraws between input, resize and server events. */
export function frame(state: State, screen: Screen, theme: Theme, now: number, arrival?: Arrival): string {
  const width = Math.max(1, screen.width);
  const height = Math.max(1, screen.height);
  if (state.invite) return inviteFrame(state.invite, state.status, width, height, theme, now);
  if (state.hosting) return hostingFrame(state, width, height, theme);
  const settings = ["space", "folder", "team", "server", "connect", "integrations", "tokens", "token"].includes(state.cursor.at);
  const inner = Math.min(settings ? 114 : 136, width >= 40 ? width - 4 : width);
  const pad = center(width, inner);
  if (height === 1) return footer(state, width, width, theme);
  // Move the bars through unused rows only. Lists and pagination keep the whole viewport.
  const page = (header: string[], rows: string[], barWidth: number, paging?: string) => {
    const body = height - header.length - 1;
    const spare = Math.floor((body - rows.length) / 2) - 1;
    const inset = Math.max(0, Math.min(spare, Math.floor((height - 30) / 2)));
    const margin = Array<string>(inset).fill("");
    const bottom = paging ? center(width, barWidth) + theme.band(fit(paging, barWidth)) : footer(state, width, barWidth, theme);
    return [...margin, ...header, ...centerRows(rows, body - 2 * inset), bottom, ...margin].join("\r\n");
  };
  if (state.panel) {
    const { header, lines } = reportFrame(state.panel, state.me, inner, height - 1, theme, now);
    return page(header.map(row => pad + row), lines.map(row => pad + row), inner);
  }
  const line = (spans: Span[], w: number) => paint(fitSpans(spans, w));
  const shown = focus(state);
  if (state.look) {
    const readingWidth = Math.min(90, inner);
    const indent = center(width, readingWidth);
    const header = pageHeader(readingWidth, height, theme, "≡", room => heading(state, room, theme));
    const body = height - 1 - header.length;
    const preview = previewLines(shown, state.me, readingWidth, theme, now, true, body);
    const pages = Math.max(1, Math.ceil(preview.length / body));
    const index = ((state.lookPage % pages) + pages) % pages;
    const paging = pages === 1 ? undefined : ` ${index + 1}/${pages} PgUp/PgDn  ${keyBar(state)}`;
    const text = preview.slice(index * body, (index + 1) * body).map(row => indent + line(row, readingWidth));
    return page(header.map(row => indent + row), text, readingWidth, paging);
  }

  const { cursor } = state;
  const home = cursor.at === "directory" || cursor.at === "settings";
  const menuWidth = Math.min(inner, state.ask?.kind === "pickKind" ? 44 : 94);
  const choices = state.help ? helpLines(state, menuWidth, theme)
    : state.ask ? menu(state.ask, state, menuWidth, theme) : [];
  const symbol = cursor.at === "search" ? "⌕" : cursor.at === "list" ? "▤" : cursor.at === "item" ? FOLDER_ICONS[cursor.folder] : "⚙";
  const header = home ? homeHeader(state, width, height, theme, choices.length)
    : pageHeader(inner, height, theme, symbol, room => heading(state, room, theme)).map(row => pad + row);
  const body = height - header.length - 1;
  const render = (rows: string[]) => home ? page([], [...header, ...rows], Math.min(inner, 114)) : page(header, rows, inner);
  if (choices.length) {
    const index = state.ask?.kind === "cites" || state.ask?.kind === "pickKind" ? state.ask.index : 0;
    const indent = center(width, menuWidth);
    const title = body >= 2 ? [indent + line(choices[0]!, menuWidth)] : [];
    const visible = windowed(choices.slice(1), index, body - title.length, row => indent + line(row, menuWidth));
    return render([...title, ...visible]);
  }
  const split = home ? inner >= 76 && body >= 6 : inner >= 58 && shown.kind !== "none";
  const content = home ? Math.min(inner, split ? 114 : 48) : inner;
  const listWidth = split ? columnWidth(content) : content;
  const previewWidth = content - listWidth - 5;
  const list = home ? homeLines(state, listWidth, body, theme)
    : cursor.at === "list" || cursor.at === "search" ? contentLines(state, cursor, listWidth, body, theme)
    : cursor.at === "item" ? itemLines(state, cursor, listWidth, body, theme)
    : cursor.at === "token" ? tokenLines(state, cursor.index, listWidth, body, theme)
    : settingsLines(state, listWidth, body, theme);
  const pane = !split ? [] : home ? directoryContents(state, previewWidth, body, theme, arrival)
    : shown.kind !== "none" ? previewLines(shown, state.me, previewWidth, theme, now, false, body) : [];
  const indent = home ? center(width, content) : pad;
  const rows = split ? panes(list, pane, content, body, theme, home ? 7 : 0) : list.map(row => line(row, listWidth));
  return render(rows.map(row => indent + row));
}
