export interface Style {
  bold(text: string): string;
  dim(text: string): string;
  italic(text: string): string;
  accent(text: string): string;
  inverse(text: string): string;
}

export function styles(color: boolean): Style {
  const wrap = (on: string, off: string) => (text: string) => (color ? `\x1b[${on}m${text}\x1b[${off}m` : text);
  return { bold: wrap("1", "22"), dim: wrap("2", "22"), italic: wrap("3", "23"), accent: wrap("36", "39"), inverse: wrap("7", "27") };
}

/** Escape codes, other control characters and direction overrides, none of which may reach the terminal. */
const UNSAFE = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g;

/** Keep intentional spacing in paths and aligned terminal output. */
export function safeLine(text: string): string {
  return text.replace(UNSAFE, " ");
}

/** Titles come from the web and words from chats, so neither can move the cursor or recolor the screen. */
export function clean(text: string | null | undefined): string {
  return safeLine(text ?? "").replace(/\s+/g, " ").trim();
}

/** Pads or cuts to exactly `width` characters, ending a cut with an ellipsis. */
export function fit(text: string, width: number): string {
  const chars = [...text];
  if (chars.length <= width) return text + " ".repeat(width - chars.length);
  return `${chars.slice(0, Math.max(0, width - 1)).join("")}…`;
}

/** Up to `lines` lines of at most `width` characters, broken at spaces where it can be. */
export function wrap(text: string, width: number, lines: number): string[] {
  const out: string[] = [];
  let rest = [...text];
  while (rest.length && out.length < lines) {
    const space = rest.slice(0, width + 1).lastIndexOf(" ");
    const cut = rest.length <= width ? rest.length : space > width / 3 ? space : width;
    out.push(rest.slice(0, cut).join(""));
    rest = [...rest.slice(cut).join("").trimStart()];
  }
  const last = out.pop();
  if (last === undefined) return out;
  return [...out, rest.length ? fit(`${last} ${rest.join("")}`, width).trimEnd() : last];
}

export function domain(url: string): string {
  try {
    const parsed = new URL(url);
    return /^https?:$/.test(parsed.protocol) ? parsed.hostname.replace(/^www\./, "") : "note";
  } catch {
    return "note";
  }
}
