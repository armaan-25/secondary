// The right-hand pane, lsx-style: what the focused row is, then an information panel under it. In
// Quick Look (`full`) nothing is cut: every version's words, every note, waiting and rejected
// proposals. Lines are styled pieces, so the frame can fit each to its column. Pure.
import { changedReferences, evidenceWarning, sourceState } from "@secondary/knowledge";
import { sourceType } from "../folder";
import { domain, wrap } from "../render/cards";
import { sourceKind } from "../render/source-kind";
import { justify, type Span, span, widthOf } from "../render/spans";
import type { SharedSpace, SpaceAuthor, SpaceChange, SpaceEntry, SpaceReview, SpaceRoute, SpaceSource, SpaceTag, SpaceToken } from "./data";
import { fileMark, logoRows } from "./file-icons";
import { integrationLines } from "./integrations";
import { changedBy, changeName, changeTarget, changeWhat, type Focus, type Folder, type Item, listed, needsConsent, type Project, sourceName, spaceLabel, taggedItems, tokenLabel, waiting } from "./model";
import { authorName, authorTag, counted, fullDate, infoRow, section, SHARED_COLOR, shortDate, type Theme, WAITING_COLOR } from "./theme";

type Lines = Span[][];
type Paint = ((text: string) => string) | undefined;

const words = (text: string, width: number, most: number, paint?: Paint): Lines => wrap(text, Math.max(1, width), most).map((line) => [span(line, paint)]);

const capital = (text: string) => text.replace(/^./, (c) => c.toUpperCase());

function info(rows: [string, string][], width: number, theme: Theme): Lines {
  return [[], section("Information", width, theme), ...rows.map(([label, value]) => infoRow(label, value, width, theme))];
}

/** Source titles for cited ids. A withdrawn source has no title left, so it says who withdrew it. */
function cited(space: SharedSpace, ids: string[]): string {
  return ids.map((id) => {
    const source = space.sources.find((s) => s.id === id);
    const gone = space.withdrawn.find((w) => w.id === id);
    return source ? sourceName(source) : gone ? `a source ${authorName(gone.by)} withdrew ${shortDate(gone.at)}` : id;
  }).join(", ");
}

const entryText = (entry: SpaceEntry | undefined) => entry?.current?.text ?? entry?.pending[0]?.text ?? "";

// Each load creates a new snapshot. Build these lookups only when a preview or
// export needs them, and let the snapshot and its lookups expire together.
function indexSpace(space: SharedSpace) {
  const sources = new Map(space.sources.map(s => [s.id, s]));
  const entries = new Map(space.entries.map(e => [e.id, e]));
  const disputed = new Set(space.entries.flatMap(e => e.kind === "objection" && e.state === "active" ? e.targets : []));
  return { source: (id: string) => sources.get(id), entry: (id: string) => entries.get(id), disputed };
}
const lookups = new WeakMap<SharedSpace, ReturnType<typeof indexSpace>>();
function indexOf(space: SharedSpace) {
  let index = lookups.get(space);
  if (!index) lookups.set(space, index = indexSpace(space));
  return index;
}

/** Retired, contested while an active objection disputes it, or as the server says. */
export function entryState(space: SharedSpace, entry: SpaceEntry): string {
  if (entry.state !== "active") return entry.state;
  return indexOf(space).disputed.has(entry.id) ? "contested" : "active";
}

/** An entry's versions, newest first: version, who adopted it, when and how; in Quick Look, its words. */
function history(entry: SpaceEntry, me: string, width: number, theme: Theme, full: boolean): Lines {
  return [...entry.history].reverse().flatMap((version) => {
    const wrote = authorName(version.author) === authorName(version.adoptedBy) ? "" : `, written by ${authorName(version.author)}`;
    const line = [span(`v${version.version}`.padEnd(5), theme.bold), authorTag(version.adoptedBy, me, theme), span(`${wrote}  ${shortDate(version.at)}  ${version.via}`, theme.dim)];
    if (version.backers.length) line.push(span(`  backed by ${version.backers.map(authorName).join(", ")}`, theme.dim));
    return full ? [line, ...words(version.text, width - 2, 50, theme.italic).map((l) => [span("  "), ...l])] : [line];
  });
}

export function sourceStatus(space: SharedSpace, source: SpaceSource): string {
  const { answer, health } = sourceState(source);
  if (!source.discussion && !health) return "";
  const warning = evidenceWarning(source, id => indexOf(space).source(id), id => indexOf(space).entry(id));
  if (source.discussion === "question") return warning ? `Open question · ${warning}` : answer ? `Answered · ${answer}` : "Open question";
  if (source.discussion === "handoff") return "Handoff · unconfirmed";
  return warning ?? (health === "verified" ? "Reported verified" : "");
}

type Badge = [symbol: string, label: string];

function documentType(path: string): Badge | undefined {
  const extension = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase();
  switch (extension) {
    case "xlsx": case "xls": case "xlsm": case "xlsb": case "xlt": case "xltx": case "xltm": return ["X", "Excel workbook"];
    case "docx": case "doc": case "docm": case "dot": case "dotx": case "dotm": return ["W", "Word document"];
    case "pptx": case "ppt": case "pptm": case "pps": case "ppsx": case "potx": return ["P", "PowerPoint presentation"];
    case "one": case "onepkg": return ["N", "OneNote"];
    case "pdf": return ["▤", "PDF"];
    case "csv": case "tsv": case "ods": case "numbers": return ["▦", "Spreadsheet"];
    case "rtf": case "odt": case "pages": return ["▤", "Document"];
    case "odp": case "key": return ["▣", "Presentation"];
    case "md": case "mdx": case "markdown": return ["M↓", "Markdown"];
    case "txt": case "log": return ["≡", "Text"];
    case "ts": case "tsx": case "mts": case "cts": case "js": case "jsx": case "mjs": case "cjs":
    case "vue": case "svelte": case "css": case "scss": case "py": case "pyi": case "rb": case "php":
    case "c": case "h": case "cc": case "cpp": case "hpp": case "cs": case "go": case "rs": case "swift":
    case "java": case "kt": case "kts": case "scala": case "dart": case "lua": case "r": case "sql":
    case "sh": case "bash": case "zsh": case "ps1": return ["<>", "Code"];
    case "json": case "jsonl": case "yaml": case "yml": return ["{}", "Data"];
    case "zip": case "gz": case "7z": case "tar": case "rar": return ["▥", "Archive"];
    case "mp3": case "wav": case "m4a": case "ogg": case "flac": return ["♫", "Audio"];
    case "avif": case "gif": case "jpg": case "jpeg": case "png": case "svg": case "webp": case "heic": return ["◩", "Image"];
    case "mp4": case "webm": case "mov": case "mkv": return ["▶", "Video"];
  }
}

/** Display hints only. A discussion's internal URL never represents a website. */
export function sourceBadge(source: SpaceSource): Badge {
  if (source.discussion === "question") return ["?", "Question"];
  if (source.discussion === "handoff") return ["→", "Handoff"];
  const url = URL.parse(source.url);
  if (!url || !/^https?:$/.test(url.protocol)) return ["✎", "Note"];
  const host = url.hostname;
  const path = url.pathname;
  if (host === "docs.google.com") {
    if (path.startsWith("/spreadsheets/")) return ["▦", "Google Sheets"];
    if (path.startsWith("/document/")) return ["▤", "Google Docs"];
    if (path.startsWith("/presentation/")) return ["▣", "Google Slides"];
  }
  const kind = sourceKind(source.url);
  if (kind === "arXiv paper") return ["▤", kind];
  if (kind === "GitHub repo" || kind === "Gist") return ["<>", kind];
  if (kind?.endsWith(" package")) return ["□", kind];
  const file = documentType(path.replace(/%2e/gi, ".")) ?? (!kind && source.title !== source.url && documentType(source.title));
  if (file) return kind === "GitHub code" && file[1] === "Code" ? ["<>", kind] : file;
  if (host === "drive.google.com") return ["△", "Google Drive"];
  if (host === "notion.so" || host === "www.notion.so" || host.endsWith(".notion.site")) return ["N", "Notion"];
  if (host === "figma.com" || host === "www.figma.com") return ["F", "Figma"];
  if (host === "gitlab.com") return ["<>", "GitLab"];
  if (kind === "YouTube video") return ["▶", kind];
  if (kind === "GitHub issue") return ["!", kind];
  if (kind === "Stack Overflow question") return ["?", kind];
  if (kind === "GitHub pull request") return ["⇄", kind];
  if (kind?.startsWith("GitHub")) return ["<>", kind];
  if (kind?.endsWith(" post")) return ["@", kind];
  if (kind === "Docs" || host.startsWith("developers.")) return ["§", "Docs"];
  if (/\.html?$/i.test(path)) return ["<>", "HTML"];
  switch (sourceType(source.tags)) {
    case "paper": return ["▤", "Paper"];
    case "pdf": return ["▤", "PDF"];
    case "repo": return ["<>", "Repository"];
    case "post": return ["@", "Post"];
    case "video": return ["▶", "Video"];
  }
  if (source.tags.includes("docs")) return ["§", "Docs"];
  if (source.tags.includes("code")) return ["<>", "Code"];
  return ["↗", kind ?? "Link"];
}

export function sourceMark(source: SpaceSource, theme: Theme): Span {
  const [symbol, label] = sourceBadge(source);
  return fileMark(symbol, label, theme);
}

function centered(lines: Lines, width: number): Lines {
  const used = Math.max(0, ...lines.map(widthOf));
  if (used >= width) return lines;
  const pad = span(" ".repeat(Math.floor((width - used) / 2)));
  return lines.map(line => [pad, ...line]);
}

function withMark(label: string, lines: Lines, width: number, height: number, theme: Theme): Lines {
  if (width < 18 || height - lines.length < 9) return lines;
  const logo = logoRows(label, theme);
  return logo.length ? [...centered(logo, width), [], ...lines] : lines;
}

function sameAuthor(a: SpaceAuthor, b: SpaceAuthor): boolean {
  return a.kind === "person" ? b.kind === "person" && a.id === b.id
    : b.kind === "agent" && a.name === b.name && a.for === b.for;
}

function sourceLines(source: SpaceSource, space: SharedSpace, me: string, width: number, theme: Theme, now: number, full: boolean, height: number, inProject: boolean): Lines {
  const status = sourceStatus(space, source);
  const [symbol, type] = sourceBadge(source);
  const host = domain(source.url);
  const display = sourceName(source);
  const name = full && display === source.url.replace(/^https?:\/\/(?:www\.)?/i, "") ? source.url : display;
  const title = words(name, width, full ? Infinity : 3, theme.bold);
  const caption = [span(symbol + "  " + type, theme.accent)];
  const titleHost = name.toLowerCase().replace(/^(?:https?:\/\/)?(?:www\.)?/, "").split(/[/?#]/, 1)[0];
  if (!full && host !== "note" && titleHost !== host) caption.push(span("  ·  " + host, theme.dim));
  const heading = [...title.map(line => centered([line], width)[0]!), ...centered([caption], width)];
  const withLogo = (details: Lines) => withMark(type, [...heading, ...details], width, height, theme);
  const exchange = source.exchange ?? [];
  const links = exchange.filter(m => m.kind === "link");
  const senders = [...new Set(links.map(m => m.author || "unknown"))];
  const citedBy = space.entries.filter((entry) => entry.current?.evidence.some((e) => e.saveId === source.id)).length;
  const routeIds = new Set([source.route, ...links.map(m => m.route)]);
  const channels = [...new Set(space.routes.filter(r => routeIds.has(r.id)).map(r => r.channel))];
  const channel = channels.join(", ");
  const date = fullDate(source.at, now) || "unknown";
  const tags = source.tags.map(t => "#" + t).join(" ");
  const added = authorTag(source.addedBy, me, theme);
  const credit = (by: Span[]): Lines => widthOf(by) + date.length + 2 <= width
    ? [justify(by, [span(date, theme.dim)], width)]
    : [...(widthOf(by) <= width ? [by] : words(by.map(s => s.text).join(""), width, Infinity)), ...words(date, width, Infinity, theme.dim)];
  const addedBy = [span("Added by  ", theme.dim), added];
  const facts: Lines = [];
  const fact = (label: string, value: string, tone?: Paint) => {
    const field = span(label, theme.dim);
    const data = span(value, tone);
    if (widthOf([field, data]) + 2 <= width) facts.push(justify([field], [data], width));
    else facts.push(...words(label + "  " + value, width, full ? Infinity : 2, tone));
  };
  if (status) fact("Status", status, theme.fg(WAITING_COLOR));
  if (channel) fact("Channel", channel);
  const saves = source.saves ?? [];
  const others = saves.filter((save, i) => !sameAuthor(save.by, source.addedBy) && !saves.slice(0, i).some(other => sameAuthor(save.by, other.by)));
  if (others.length) fact("Also saved by", others.map(save => authorTag(save.by, me, theme).text).join(", "), theme.fg(SHARED_COLOR));
  const via = [...new Set(saves.filter(save => save.via !== "direct" && save.by.kind === "person").map(save => save.via))];
  if (via.length) fact("Via", via.join(", "));
  if (source.project && !inProject) fact("Project", source.project);
  if (citedBy) fact("Cited by", counted(citedBy, "entry", "entries"));
  if (tags) fact("Tags", tags, theme.fg(SHARED_COLOR));
  if (!full) {
    const latest = [...exchange].reverse();
    const context = latest.find(m => m.kind === "explanation" && m.text)
      ?? latest.find(m => m.kind === "reply" && m.text)
      ?? latest.find(m => m.kind === "link" && m.text && m.text !== source.url && m.text !== name);
    const notes = source.notes.filter(n => !n.event).slice(-2).reverse();
    const sameSender = source.addedBy.kind === "person" && senders.length === 1 && links[0]?.author === source.addedBy.id;
    const body: Lines = [];
    const quote = (text: string) => body.push(...words(`“${text}”`, width - 3, 5).map(line => [span("│  ", theme.rule), ...line]));
    if (links.length) {
      const label = sameSender ? "Sent and saved by" : "Sent by";
      const times = links.length > 1 ? ` · ${links.length} sends` : "";
      const by = `${label} ${senders.join(", ")}${times}`;
      if (sameSender) body.push(...credit([span(by, theme.fg(SHARED_COLOR))]));
      else body.push(...words(by, width, 2, theme.fg(SHARED_COLOR)));
    }
    const saverExplains = context && source.addedBy.kind === "person" && context.author === source.addedBy.id;
    if (context && !saverExplains) {
      if (!context.author || senders.length !== 1 || context.author !== senders[0]) {
        body.push([span("Context  ", theme.dim), span(context.author || "unknown", theme.bold)]);
      }
      quote(context.text);
    }
    if (!sameSender) body.push(...credit(addedBy));
    if (saverExplains) {
      body.push([span("Context", theme.dim)]);
      quote(context.text);
    }
    let previous = source.addedBy;
    for (const note of notes) {
      if (!sameAuthor(note.by, previous)) {
        const by = authorTag(note.by, me, theme);
        if (note.reportedVia) by.text += " via " + note.reportedVia;
        body.push([span("Note  ", theme.dim), by]);
      } else if (note.reportedVia || (context && note === notes[0])) {
        body.push([span(note.reportedVia ? "Note via " + note.reportedVia : sameSender ? "Saver’s note" : "Note", theme.dim)]);
      }
      quote(note.text);
      previous = note.by;
    }
    return withLogo([[], ...body, ...(facts.length ? [[], ...facts] : [])]);
  }
  fact("Reference", source.id, theme.accent);
  const allNotes: Lines = [];
  let previous = source.addedBy;
  for (const note of source.notes) {
    const by = sameAuthor(note.by, previous) ? [] : [authorTag(note.by, me, theme)];
    const detail = [note.reportedVia && "via " + note.reportedVia, note.at !== source.at && shortDate(note.at)].filter(Boolean).join("  ");
    if (by.length || detail) allNotes.push([...by, span((by.length ? "  " : "") + detail, theme.dim)]);
    allNotes.push(...words(note.event ? `History · ${note.text}` : `“${note.text}”`, width - 2, Infinity, theme.italic).map(line => [span("  "), ...line]));
    previous = note.by;
  }
  return withLogo([
    ...(name === source.url ? [] : words(source.url, width, Infinity, theme.dim).map(line => centered([line], width)[0]!)),
    [], ...credit(addedBy), ...allNotes,
    ...(links.length ? [[], ...words(`Sent by ${senders.join(", ")}`, width, Infinity, theme.dim)] : []),
    ...(exchange.length ? [[], section("Exchange", width, theme), ...exchange.flatMap(m => {
      const time = m.at && fullDate(m.at, now) || "time unknown";
      const via = m.submittedBy && m.submittedBy !== m.author ? ` · imported by ${m.submittedBy}` : "";
      const label = m.kind === "link" ? "sent link" : m.kind;
      return [
        ...words(`${m.author || "unknown"} · ${label} · ${time}${via}`, width, Infinity, theme.bold),
        ...words(`${m.id}${m.replyTo ? ` → ${m.replyTo}` : ""}`, width, Infinity, theme.dim),
        ...words(m.text, width, Infinity),
      ];
    })] : []),
    [], section("Information", width, theme), ...facts,
  ]);
}

export function reviewReasons(space: SharedSpace, entry: SpaceEntry): string[] {
  const index = indexOf(space);
  const reasons = changedReferences(entry.current?.text ?? "", index.entry);
  for (const { saveId } of entry.current?.evidence ?? []) {
    const source = index.source(saveId);
    const reason = source ? evidenceWarning(source, index.source, index.entry) : "withdrawn";
    if (reason) reasons.push(saveId + " " + reason);
  }
  return reasons;
}

function entryLines(entry: SpaceEntry, space: SharedSpace, me: string, width: number, theme: Theme, now: number, full: boolean, height = 0): Lines {
  const first = entry.history[0];
  const latest = entry.history.at(-1);
  const cites = entry.current?.evidence.map((e) => e.saveId) ?? [];
  const state = entryState(space, entry);
  const disputes = entry.targets.map((id) => entryText(space.entries.find((e) => e.id === id)) || id);
  const heading = [span(capital(entry.kind), theme.bold), span(` · v${entry.version} · `, theme.dim), span(state, state === "active" ? theme.dim : theme.fg(WAITING_COLOR))];
  const title = words(entryText(entry), width, full ? 50 : 6);
  const decision = entry.kind === "decision";
  const lines = [
    ...(decision ? [heading, ...title].map(line => centered([line], width)[0]!) : [heading, ...title]),
    ...reviewReasons(space, entry).flatMap(reason => words("Review · " + reason, width, 3, theme.fg(WAITING_COLOR))),
    ...(disputes.length ? [[span(`objects to: ${disputes.join("; ")}`, theme.dim)]] : []),
    ...(entry.ended ? [[span(`${entry.ended.reason} by ${authorName(entry.ended.by)} ${shortDate(entry.ended.at)}${entry.ended.note ? `: ${entry.ended.note}` : ""}`, theme.dim)]] : []),
    [],
    section("History", width, theme),
    ...history(entry, me, width, theme, full),
    ...(cites.length ? [[], [span(`cites: ${cited(space, cites)}`, theme.dim)]] : []),
    ...(full && entry.pending.length ? [[], section("Waiting", width, theme), ...entry.pending.flatMap((p) => words(`${authorName(p.by)}: ${p.text}`, width, 50))] : []),
    ...(full && entry.rejected.length ? [[], section("Rejected", width, theme), ...entry.rejected.flatMap((r) => words(`${r.text} (${r.reason})`, width, 50))] : []),
  ];
  if (!full) return decision ? withMark("Decision", lines, width, height, theme) : lines;
  const details = info([
    ["Reference", `${entry.id}@${entry.version}`],
    ["Kind", entry.kind],
    ["Version", String(entry.version)],
    ["State", state],
    ["First", first ? `${authorName(first.adoptedBy)} · ${fullDate(first.at, now)}` : "none"],
    ["Latest", latest ? `${authorName(latest.adoptedBy)} · ${fullDate(latest.at, now)}` : "none"],
    ["Citations", String(cites.length)],
  ], width, theme);
  if (!decision) return [...lines, ...details];
  return withMark("Decision", [...lines, ...details], width, height, theme);
}

function reviewLines(review: SpaceReview, entry: SpaceEntry | undefined, space: SharedSpace, me: string, width: number, theme: Theme, now: number, full: boolean): Lines {
  if (review.type === "possible_duplicate") {
    return [
      [span("Possible duplicates", theme.bold)],
      ...review.entries.flatMap((ref) => words(entryText(space.entries.find((e) => e.id === ref.entryId)), width, 3)),
      [],
      [span(`Word overlap ${Math.round(review.overlap * 100)}%. Nothing was merged.`, theme.dim)],
    ];
  }
  const head: Lines = [];
  if (review.type === "proposal") {
    head.push(
      [span(review.proposal.inference ? `Unconfirmed inference · ${review.kind}` : review.newEntry ? `A proposed ${review.kind}` : `A proposed correction to v${review.version}`, theme.bold)],
      ...words(review.proposal.text, width, full ? 50 : 6),
      [span("from ", theme.dim), authorTag(review.proposal.by, me, theme), span(`  ${shortDate(review.proposal.at)}`, theme.dim)],
      ...(review.proposal.evidence.length ? [[span(`cites: ${cited(space, review.proposal.evidence.map((e) => e.saveId))}`, theme.dim)]] : []),
    );
    if (!entry?.current) {
      return [
        ...head,
        ...info(
          [
            ["Kind", review.kind],
            ["Proposed by", authorName(review.proposal.by)],
            ["Proposed", fullDate(review.proposal.at, now)],
            ["Citations", String(review.proposal.evidence.length)],
          ],
          width,
          theme,
        ),
      ];
    }
    head.push([], [span("Now:", theme.dim)]);
  } else if (review.type === "stale_evidence") head.push([span("Stale evidence", theme.bold)], [span(`cites ${cited(space, review.evidence.map((e) => e.saveId))}. Correct it with c or retire it with x, from Entries.`, theme.dim)], []);
  else head.push([span("An open objection", theme.bold)], [span(`disputes ${review.targets.map((t) => `${t.entryId}@${t.version}`).join(", ")}`, theme.dim)], []);
  return entry ? [...head, ...entryLines(entry, space, me, width, theme, now, full)] : head;
}

function tagLines(tag: SpaceTag, space: SharedSpace, width: number, theme: Theme, full: boolean): Lines {
  const tagged = taggedItems(space, tag.tag);
  return [
    [span(`#${tag.tag}`, theme.bold)],
    ...tagged.slice(0, full ? undefined : 8).map(({ source }) => [sourceMark(source, theme), span(sourceName(source))]),
    ...info([["Visible", String(tagged.length)]], width, theme),
    [],
    ...words("m renames it on every source that has it. A name already in use merges the two.", width, 3, theme.dim),
  ];
}

const ROUTE_STATUS: Record<SpaceRoute["status"], string> = {
  active: "on",
  waiting_for_consent: "waiting for consent",
  audience_changed: "paused: who can read the space changed",
  stopped: "stopped",
};

function routeLines(route: SpaceRoute, me: string, width: number, theme: Theme): Lines {
  const consented = route.participants.filter((p) => route.consents[p] === route.version);
  return [
    ...words(route.label || `A ${route.channel} conversation`, width, 2, theme.bold),
    [span(`${route.participants.join(" and ")} over ${route.channel}`, theme.dim)],
    ...info(
      [
        ["Status", route.local === "paused" ? "paused here" : ROUTE_STATUS[route.status]],
        ["Version", String(route.version)],
        ["Publisher", route.publisher],
        ["Consented", consented.join(", ") || "no one yet"],
        ["Can read", route.audience.join(", ")],
      ],
      width,
      theme,
    ),
    [],
    ...(route.mode ? words(route.mode === "with-explanations"
      ? `Links, replies and the sender’s next explanation within ${route.explainWithinSeconds ?? 120}s.`
      : "Links and their replies only.", width, 4, theme.accent) : []),
    ...(route.local && route.status !== "stopped" ? words(route.local === "paused" ? "p  Resume from now" : "p  Pause reading and delivery", width, 2, theme.accent) : []),
    ...words(
      needsConsent(route, me)
        ? `y consents to version ${route.version}: messages from this conversation are shared into the space from when everyone in it has consented.`
        : "Nothing waits for you here.",
      width,
      4,
      theme.dim,
    ),
    ...(route.participants.includes(me)
      ? [[], ...words(route.status === "stopped" ? "x takes back everything it shared." : "s stops it from now on, and what it shared stays. x stops it and takes back everything it shared.", width, 3, theme.dim)]
      : []),
  ];
}

/** One line of the log: its number, who, what and when, and the item it touched, named from what's loaded. */
function changeLines(change: SpaceChange, space: SharedSpace, me: string, width: number, theme: Theme, now: number): Lines {
  return [
    [span(`Change ${change.seq}`, theme.bold)],
    [change.by ? authorTag(change.by, me, theme) : span("the server", theme.dim), span(` ${changeWhat(change)}`, theme.dim)],
    ...words(changeName(space, change), width, 3),
    ...info(
      [
        ["Number", String(change.seq)],
        ["When", fullDate(change.at, now)],
        ["Who", changedBy(change.by)],
        ["What", changeWhat(change)],
        ["Item", change.id],
      ],
      width,
      theme,
    ),
    [],
    ...words(changeTarget(space, change) ? "⏎ shows it." : "It's no longer in the space.", width, 1, theme.dim),
    ...words("The log names what changed and who changed it, never what it says.", width, 3, theme.dim),
  ];
}

export function itemLines(item: Item, space: SharedSpace, me: string, width: number, theme: Theme, now: number, full: boolean, height = 0, inProject = false): Lines {
  if (item.kind === "source") return sourceLines(item.source, space, me, width, theme, now, full, height, inProject);
  if (item.kind === "entry") return entryLines(item.entry, space, me, width, theme, now, full, height);
  if (item.kind === "tag") return tagLines(item.tag, space, width, theme, full);
  if (item.kind === "route") return routeLines(item.route, me, width, theme);
  if (item.kind === "change") return changeLines(item.change, space, me, width, theme, now);
  return reviewLines(item.review, item.entry, space, me, width, theme, now, full);
}

/** This project's binding and how far its folder copy has caught up with the space's latest change. */
function projectRows(project: Project, last: number): [string, string][] {
  if (project.folder === null) return [["This project", "bound here, no folder copy"]];
  const copy = project.copied === null ? "not written yet" : project.copied >= last ? "up to date" : `up to change ${project.copied} of ${last}`;
  return [["This project", "bound here"], ["Folder copy", `${project.folder}, ${copy}`]];
}

function spaceLines(space: SharedSpace, project: Project | null, me: string, width: number, theme: Theme, full: boolean): Lines {
  const access = space.browse;
  const newest = space.log.changes.at(-1);
  const behind = project && project.folder !== null && (project.copied === null || project.copied < space.log.last);
  const lines: Lines = [
    section("Space overview", width, theme),
    infoRow("Space", spaceLabel(space), width, theme, theme.bold),
    ...(access?.title ? [infoRow("Space ID", space.name, width, theme)] : []),
    infoRow("Signed in as", me, width, theme, theme.accent),
  ];
  if (access) lines.push(
    infoRow("Access", access.people === 1 ? "private" : `shared · ${access.people} people`, width, theme, theme.fg(SHARED_COLOR)),
    ...(access.members?.length ? [infoRow("Can read", access.members.join(", "), width, theme, theme.accent)] : []),
    infoRow("Your role", access.owner ? "owner" : access.viewers?.includes(me) ? "viewer" : access.viewers ? "editor" : "member", width, theme),
    infoRow("Memory", access.memory, width, theme),
  );
  if (project) {
    lines.push([], section("Project", width, theme), ...projectRows(project, space.log.last).map(([key, value]) => infoRow(key, value, width, theme)));
    if (behind) lines.push(...words("Run `secondary sync` to bring it up to date.", width, 2, theme.dim));
  }
  const queued = waiting(space);
  lines.push([], section("Activity", width, theme),
    infoRow("Latest change", newest ? `${newest.seq}, by ${changedBy(newest.by)}` : "none", width, theme),
    infoRow("Review", queued ? `${queued} waiting` : counted(space.review.length, "item", "items"), width, theme, queued ? theme.fg(WAITING_COLOR) : theme.dim));
  if (full) {
    const authors = [...space.sources.map(s => s.addedBy), ...space.entries.flatMap(e => [...e.history.map(v => v.adoptedBy), ...e.pending.map(p => p.by)])];
    const names = (kind: "person" | "agent") => [...new Set(authors.filter(a => a.kind === kind).map(authorName))].join(", ");
    lines.push(infoRow("Sources", String(space.sources.length), width, theme), infoRow("Entries", String(listed(space).length), width, theme),
      infoRow("Contributors", names("person") || "none yet", width, theme), infoRow("Agents", names("agent") || "none", width, theme));
  }
  return lines;
}

const GUIDES: Record<Folder, [string, string, string]> = {
  sources: ["Sources", "Block a source to hide it from your directories. Trash allows 30 days to restore. Both apply only to Browse on this device.", "b  Block or unblock    x  Trash"],
  trash: ["Trash", "Restore for 30 days. Team access and agent search are unchanged. Permanently withdrawn sources cannot be restored.", "u  Restore"],
  entries: ["Entries", "Read decisions, constraints and lessons with their citations and earlier versions.", "d  Record an entry"],
  review: ["Review", "Check proposals, conflicting decisions and evidence that needs attention.", "y / n  Accept or reject a proposal"],
  tags: ["Tags", "Choose a tag to see matching sources. Tags belong to the space.", "a  New tag    m  Rename"],
  routes: ["Capture routes", "Check which conversations feed this space, who can read them and who still needs to consent.", "y  Consent to a pending route"],
  log: ["Log", "Follow changes to this space, newest first. Select a change to find the affected item.", "⏎  Locate the item"],
};

function folderGuide(space: SharedSpace, folder: Folder, width: number, theme: Theme): Lines {
  const [title, description, hint] = GUIDES[folder];
  const lines = [section(title, width, theme), [], ...words(description, width, Infinity), []];
  if (folder === "routes" && !space.routes.length) {
    lines.push(...words("To set up capture, preview it in another terminal.", width, Infinity, theme.dim),
      ...words("secondary init --host saved", width, Infinity, theme.accent));
  } else {
    lines.push(...words("⏎  Open " + title.toLowerCase(), width, Infinity, theme.accent),
      ...words("Inside  ·  " + hint, width, Infinity, theme.dim));
  }
  return lines;
}

function setupLines(shown: Extract<Focus, { kind: "setting" }>, me: string, width: number, theme: Theme, full: boolean, height: number): Lines {
  const { space, server, page, project } = shown;
  if (page === "integrations") return integrationLines(shown.integration ?? {}, width, height, full, theme);
  const access = space.browse;
  const text = (value: string, tone?: Paint) => words(value, width, Infinity, tone);
  const command = (value: string) => text("secondary " + value, theme.accent);
  if (page === "team") {
    const members = access?.members;
    const lines: Lines = [section("Team members", width, theme)];
    if (access) lines.push(...text(`${spaceLabel(space)}  ·  ${counted(access.people, "person", "people")} with access`, theme.dim));
    lines.push([]);
    if (members) {
      const limit = Math.max(1, height - 11);
      const start = Math.max(0, members.indexOf(shown.member ?? "") - limit + 1);
      const visible = full ? members : members.slice(start, start + limit);
      for (const id of visible) {
        const role = access?.owners?.includes(id) ? "owner" : access?.viewers ? access.viewers.includes(id) ? "viewer" : "editor" : "can read";
        const label = id === me ? access?.owner ? "you · owner" : "you · " + role : role;
        lines.push(justify([span(id === shown.member ? "›  " : "●  ", id === me ? theme.accent : theme.fg(SHARED_COLOR)), authorTag({ kind: "person", id }, me, theme)], [span(label, id === shown.member ? theme.accent : theme.dim)], width));
      }
      if (visible.length < members.length) lines.push(...text(`+${members.length - visible.length} more  ·  ⏎ full list`, theme.accent));
    } else lines.push(...text("This server does not list member names.", theme.dim));
    lines.push([]);
    if (shown.member && access?.viewers) lines.push(...text("← →  Choose member    e  Change role", theme.accent),
      ...text("Viewers read. Editors can also contribute. Their agents follow the same rules.", theme.dim));
    if (access?.owner) lines.push(...text("i  Invite someone", theme.accent), ...text("Copy a one-time command. Valid for 24 hours.", theme.dim));
    else lines.push(...text("Ask the space owner to invite someone.", theme.dim));
    if (server?.local) lines.push([], ...text("Other devices need an HTTPS server.", theme.fg(WAITING_COLOR)),
      ...text("s  Server settings    S  Hosting", theme.accent));
    return lines;
  }
  if (page === "connect") {
    const codex = shown.client === "codex";
    const connect = "connect " + shown.client;
    return [
      section("Connect an agent", width, theme),
      [span(codex ? "› Codex" : "  Codex", codex ? theme.accent : theme.dim),
        span(codex ? "     Claude Code" : "   › Claude Code", codex ? theme.dim : theme.accent), span("    tab", theme.dim)],
      [], ...text("1  Check your login", theme.bold),
      ...command("status"),
      ...(server ? text(server.address, theme.dim) : []),
      [], ...text("2  Preview agent access", theme.bold),
      ...command(connect),
      [], ...text("3  Connect", theme.bold),
      ...command(connect + " --apply"),
      [], ...text(codex ? "Restart Codex and review /hooks." : "Restart Claude Code to load the changes.", theme.dim),
      ...(full ? [...text("Automatic prompt context requires a project with .secondary.json.", theme.dim),
        [], section("Autosave links", width, theme),
        ...text("Replace C123 with a channel your agent can read. Preview, then repeat with --apply.", theme.dim),
        ...command(`settings --agent ${shown.client} --from slack:C123 --space ${space.name}`),
        [], section("Other MCP clients", width, theme),
        ...text("Use the saved agent name for this server.", theme.dim), ...command("mcp --remote --agent <name>")] : []),
    ];
  }
  const lines: Lines = [section("Server settings", width, theme)];
  if (server) lines.push(...text(server.address, theme.accent), ...text(server.local ? "Local  ·  this machine only" : "Remote  ·  HTTPS", theme.fg(SHARED_COLOR)));
  if (server?.alternatives?.length) lines.push(...text("v  Switch saved server", theme.accent));
  lines.push([], section("Selected space", width, theme), infoRow("Space", spaceLabel(space), width, theme, theme.bold));
  if (access?.title) lines.push(infoRow("Space ID", space.name, width, theme));
  if (access?.members?.length) {
    const readers = access.members.join(", ");
    lines.push(infoRow("Can read", readers.length <= width - 10 ? readers : `${access.people} people · t team`, width, theme, theme.accent));
  }
  if (access) lines.push(infoRow("Memory", access.memory, width, theme));
  const channels = [...new Set(space.routes.filter(route => route.status === "active" && route.publisher === me && route.local === "on").map(route => route.channel))];
  const routes = wrap(channels.join(", ") || "none active", Math.max(1, width - 17), Infinity);
  for (const [i, row] of routes.entries()) lines.push(infoRow(i ? "" : "Your routes", row, width, theme));
  lines.push([], section("Project defaults", width, theme));
  if (server?.directory) lines.push(...text(server.directory, theme.dim));
  lines.push(infoRow("Default space", project?.space ?? "unset", width, theme));
  if (project?.space === space.name) {
    lines.push(infoRow("Local copy", project.folder || "off", width, theme),
      ...text("f  Set copy folder · - turns it off", theme.accent),
      ...text("Read-only Markdown. Local edits stay here.", theme.dim));
  } else {
    lines.push(...text(`b  Use ${space.name} in this project`, theme.accent),
      ...text("Existing files and routes stay in place.", theme.dim));
  }
  if (server?.serving) lines.push([], section("Server controls", width, theme),
    ...text("q  Return to the server prompt", theme.accent), ...text("Then Enter reopens Browse or Ctrl-C stops the server.", theme.dim));
  if (full) {
    lines.push([], section("In another terminal", width, theme),
      ...command("status"), ...command(`settings --space ${space.name}`));
    if (access?.owner) lines.push(...text("To change memory, add --memory with manual, balanced or automatic.", theme.dim));
  }
  return lines;
}

function tokenPreview(token: SpaceToken, width: number, theme: Theme, now: number): Lines {
  return [
    [span(tokenLabel(token), theme.bold)],
    ...info(
      [
        ["Id", token.id],
        ["For", token.agent ? `${token.agent}, acting for ${token.person}` : token.person],
        ["Spaces", token.spaces.join(", ") || "none"],
        ["Issued", token.createdAt ? fullDate(token.createdAt, now) : "unknown"],
        ["Revoked", token.revokedAt ? fullDate(token.revokedAt, now) : "no"],
      ],
      width,
      theme,
    ),
    [],
    ...words(token.revokedAt ? "Access revoked" : "x  Revoke access", width, 2, theme.fg(WAITING_COLOR)),
    ...words(token.revokedAt ? "This token can no longer be used." : "Revocation is permanent. The next request will fail.", width, 3, theme.dim),
  ];
}

/** The preview for whatever has focus. */
export function previewLines(shown: Focus, me: string, width: number, theme: Theme, now: number, full: boolean, height = 0): Lines {
  switch (shown.kind) {
    case "space":
      return spaceLines(shown.space, shown.project, me, width, theme, full);
    case "setting":
      return setupLines(shown, me, width, theme, full, height);
    case "folder":
      return folderGuide(shown.space, shown.folder, width, theme);
    case "item": {
      if (shown.item.kind === "source" && shown.folder === "trash") {
        const expiry = shown.space.hidden?.get(shown.item.source.id);
        return [section("Trash · this device", width, theme), [],
          ...words(shown.item.source.title || shown.item.source.url, width, 3, theme.bold),
          ...words(typeof expiry === "number" && expiry > now ? `Restore within ${Math.ceil((expiry - now) / 86400000)} days` : "Recovery expired", width, 2, theme.dim),
          [], ...words("u  Restore to Browse", width, 2, theme.accent)];
      }
      return itemLines(shown.item, shown.space, me, width, theme, now, full, height, shown.folder === "directory");
    }
    case "tokens":
      return [
        section("Agent access & tokens", width, theme),
        ...words("Your own logins and agent permissions on this server.", width, 3, theme.dim), [],
        infoRow("Active", String(shown.tokens.filter(t => !t.revokedAt).length), width, theme, theme.fg(SHARED_COLOR)),
        infoRow("Revoked", String(shown.tokens.filter(t => t.revokedAt).length), width, theme),
        [], ...words("⏎  Inspect tokens and revoke access", width, 3, theme.accent),
        ...words("A token alone does not confirm agent setup.", width, 3, theme.dim),
      ];
    case "token":
      return tokenPreview(shown.token, width, theme, now);
    case "none":
      return [[span("Nothing here.", theme.dim)]];
  }
}
