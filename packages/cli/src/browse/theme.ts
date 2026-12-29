// Labels and cursor marks carry the same meaning with NO_COLOR.
import type { Style } from "../render/cards";
import { GRAY, type Rgb, xterm256 } from "../render/glow";
import { type Paint, type Span, span } from "../render/spans";
import type { SpaceAuthor } from "./data";

export type Theme = Style & {
  base: string;
  band(text: string): string;
  key: Paint;
  rule: Paint;
  fg(color: number): Paint;
};

/** A fixed black screen with light text, so it reads the same whatever the terminal's own theme is. */
export function screenStyle(color: boolean): Theme {
  const BASE = "\x1b[48;5;16m\x1b[38;5;252m";
  const wrapIn = (on: string, off: string) => (text: string) => (color ? `${on}${text}${off}` : text);
  return {
    base: color ? BASE : "",
    bold: wrapIn("\x1b[38;5;255m\x1b[1m", "\x1b[22m\x1b[38;5;252m"),
    dim: wrapIn("\x1b[38;5;245m", "\x1b[38;5;252m"),
    italic: wrapIn("\x1b[3m", "\x1b[23m"),
    accent: wrapIn(`\x1b[38;5;${ACCENT}m`, "\x1b[38;5;252m"),
    inverse: wrapIn("\x1b[48;5;253m\x1b[38;5;16m\x1b[1m", `\x1b[22m${BASE}`),
    band: wrapIn("\x1b[48;5;234m\x1b[38;5;248m", BASE),
    key: wrapIn(`\x1b[38;5;${ACCENT}m\x1b[1m`, "\x1b[22m\x1b[38;5;248m"),
    rule: wrapIn("\x1b[38;5;238m", "\x1b[38;5;252m"),
    fg: (n) => wrapIn(`\x1b[38;5;${n}m`, "\x1b[38;5;252m"),
  };
}

/** Short dividers tie section titles to the material underneath. */
export function section(label: string, width: number, theme: Theme): Span[] {
  const length = Math.max(0, width - [...label].length - 2);
  return [span(label, theme.bold), ...(length > 2 ? [span("  " + "─".repeat(length), theme.rule)] : [])];
}

/** Who wrote something, which picks its color: you, another person, or an agent. */
export type Role = "you" | "person" | "agent";

export const AUTHOR_COLORS: Record<Role, Rgb> = {
  you: [135, 175, 255],
  person: [95, 215, 175],
  agent: [168, 168, 168],
};

const ACCENT = xterm256(AUTHOR_COLORS.you);
export const SHARED_COLOR = xterm256(AUTHOR_COLORS.person);
export const WAITING_COLOR = 215;

export function roleOf(author: SpaceAuthor, me: string): Role {
  if (author.kind === "agent") return "agent";
  return author.id === me ? "you" : "person";
}

export function authorRgb(author: SpaceAuthor | undefined, me: string): Rgb {
  return author ? AUTHOR_COLORS[roleOf(author, me)] : GRAY;
}

/** A person by their id; an agent by its name and the person it acts for. */
export function authorName(author: SpaceAuthor | undefined): string {
  if (!author) return "unknown";
  if (author.kind === "person") return author.id;
  return author.for ? `${author.name} for ${author.for}` : author.name;
}

export const authorTag = (author: SpaceAuthor | undefined, me: string, theme: Theme): Span => span(authorName(author), theme.fg(xterm256(authorRgb(author, me))));

/** "Dec 2": the short date in history lines and lists. */
export function shortDate(at: string): string {
  const time = Date.parse(at);
  return Number.isNaN(time) ? "" : new Date(time).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

/** "Today, 10:41 PM", "Yesterday, 9:02 AM", or the full date, for the information panel. */
export function fullDate(at: string, now: number): string {
  const time = Date.parse(at);
  if (Number.isNaN(time)) return "";
  const date = new Date(time);
  const clock = date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((day(new Date(now)) - day(date)) / 86_400_000);
  if (days === 0) return `Today, ${clock}`;
  if (days === 1) return `Yesterday, ${clock}`;
  return `${date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}, ${clock}`;
}

/** Align values in a single column, releasing the gutter when space is tight. */
export function infoRow(label: string, value: string, width: number, theme: Theme, tone?: Paint): Span[] {
  const length = [...label].length;
  const gutter = Math.max(length + 1, Math.min(17, Math.floor(width * 0.38)));
  const chars = [...value];
  const at = Math.max(length + 1, Math.min(gutter, width - chars.length));
  const room = Math.max(1, width - at);
  const shown = chars.length > room ? chars.slice(0, room - 1).join("") + "…" : value;
  return [span(label + " ".repeat(at - length), theme.dim), span(shown, tone)];
}

export const counted = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
