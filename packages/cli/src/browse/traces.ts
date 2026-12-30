import type { Archive } from "../capture/trace";
import { clean, fit, safeLine } from "../render/cards";
import { parseInput } from "../render/input";
import { justify, paint, span } from "../render/spans";
import { screenStyle, SHARED_COLOR, WAITING_COLOR } from "./theme";

// A single tool result can be much larger than the terminal. Wrap only through the visible row.
function* wrappedRows(text: string, width: number) {
  let row = "", used = 0;
  for (const char of text) {
    if (char === "\r") continue;
    if (char === "\n") {
      yield safeLine(row);
      row = "";
      used = 0;
      continue;
    }
    const spaces = char === "\t" ? 4 : 1;
    for (let i = 0; i < spaces; i++) {
      if (used === width) {
        yield safeLine(row);
        row = "";
        used = 0;
      }
      row += spaces === 4 ? " " : char;
      used++;
    }
  }
  yield safeLine(row);
}

export async function viewTraces(store: Archive, id?: string, start = 1) {
  const input = process.stdin, output = process.stdout;
  const theme = screenStyle(!process.env.NO_COLOR);
  const pageSize = 30;
  let query = "", typing: string | undefined, error = "";
  let offset = 0, selected = 0, scroll = 0, more = false;
  let hits = store.list("", "", "", pageSize + 1);
  let current = id ? store.info(id) : undefined;
  let turn = Math.min(start, current?.turns ?? 1);
  function search(text: string, skip: number) {
    const page = store.list(text, "", "", pageSize + 1, skip);
    query = text;
    offset = skip;
    selected = 0;
    hits = page;
    typing = undefined;
    current = undefined;
  }
  function draw() {
    const width = Math.max(1, Math.min(96, output.columns - 4));
    const height = Math.max(1, Math.min(32, output.rows - 6));
    const pad = " ".repeat(Math.max(0, Math.floor((output.columns - width) / 2)));
    const count = Math.min(pageSize, hits.length);
    const position = current ? `${turn} / ${current.turns}` : count ? `${offset + selected + 1}` : "";
    const title = current ? `${current.provider}  /  ${clean(current.title)}` : "secondary  /  private sessions";
    const head = paint(justify([span(title, theme.bold)], [span(position, theme.accent)], width));
    const body: string[] = [];
    let subtitle: string, help: string;
    if (!current) {
      subtitle = query ? `Search   ${query}` : "On this device";
      const first = Math.max(0, Math.min(count - height, selected - Math.floor(height / 2)));
      for (let i = first; i < Math.min(first + height, count); i++) {
        const hit = hits[i]!;
        const label = "excerpt" in hit ? String(hit.excerpt) : hit.title;
        const line = fit(`${selected === i ? "›" : " "} ${fit(hit.provider, 14)}  ${clean(label)}`, width);
        body.push(selected === i ? theme.inverse(line) : line);
      }
      if (!count) body.push(theme.dim(fit(query ? "No matches. Clear the search with Esc." : "Archive a finished file with secondary trace import <file>.", width)));
      const hit = hits[selected];
      if (hit) subtitle = [subtitle, hit.id.slice(0,15), hit.project, `${hit.turns} turns`].filter(Boolean).join("   ·   ");
      help = "↑↓ select   Enter open   / search   [ ] pages   r refresh   q quit";
    } else {
      subtitle = [current.id.slice(0,15), current.project, "private"].filter(Boolean).join("   ·   ");
      more = false;
      for (const item of store.turns(current.id, turn, Math.ceil(height / 2))) {
        const tone = item.role === "user" ? theme.accent : item.role === "assistant" ? theme.fg(SHARED_COLOR) : theme.fg(WAITING_COLOR);
        const label = [`${item.ordinal}  ${item.role}`, item.tool, item.model, item.at && new Date(item.at).toLocaleString("en-US", { timeZone: "America/New_York" })].filter(Boolean).join("  ·  ");
        body.push(tone(fit(clean(label), width)));
        const text = [item.args, item.content].filter(Boolean).join("\n");
        let skip = item.ordinal === turn ? scroll : 0;
        for (const row of wrappedRows(text, width)) {
          if (skip > 0) { skip--; continue; }
          if (body.length >= height) {
            more = item.ordinal === turn;
            break;
          }
          body.push(row);
        }
        if (body.length + 2 >= height) break;
        body.push("");
      }
      help = "↑↓ turns   PgUp/PgDn scroll   g/G ends   / search   Esc back   q quit";
    }
    if (typing !== undefined) help = "Find   " + safeLine(typing) + "▏   Enter search   Esc cancel";
    const frame = [head, theme.dim(fit(clean(subtitle), width)), theme.rule("─".repeat(width)), ...body, "", theme.band(fit(error || help, width))];
    const inset = Math.max(0, Math.floor((output.rows - frame.length) / 2));
    output.write(theme.base + "\x1b[H\x1b[2J" + "\r\n".repeat(inset) + frame.map(s => pad + s).join("\r\n"));
  }
  await new Promise<void>((resolve, reject) => {
    const close = () => {
      input.off("data", keys);
      input.off("end", close);
      output.off("resize", resize);
      input.setRawMode(false);
      input.pause();
      output.write("\x1b[0m\x1b[?25h\x1b[?1049l");
      resolve();
    };
    const redraw = () => { try { draw(); } catch (e) { reject(e); close(); } };
    const resize = () => { scroll = 0; redraw(); };
    const keys = (chunk: string) => {
      for (const event of parseInput(chunk)) {
        if (event.type !== "key") continue;
        const key = event.name;
        error = "";
        if (event.ctrl && key === "c") return close();
        try {
          if (typing !== undefined) {
            if (key === "return") search(typing, 0);
            else if (key === "escape") typing = undefined;
            else if (key === "backspace") typing = [...typing].slice(0, -1).join("");
            else if (typing.length < 150) typing += event.text ?? "";
            continue;
          }
          if (key === "q") return close();
          if (key === "/") { typing = ""; continue; }
          if (key === "escape") {
            if (current) current = undefined;
            else if (query) search("", 0);
            else return close();
            continue;
          }
          const move = key === "j" || key === "down" ? 1 : key === "k" || key === "up" ? -1 : key === "G" ? Infinity : key === "g" ? -Infinity : 0;
          if (current) {
            const step = Math.max(1, Math.min(32, output.rows - 6) - 1);
            if (move) { turn = Math.max(1, Math.min(current.turns, turn + move)); scroll = 0; }
            if (key === "pagedown" && more) scroll += step;
            if (key === "pageup") scroll = Math.max(0, scroll - step);
          } else {
            selected = Math.max(0, Math.min(Math.min(hits.length, pageSize) - 1, selected + move));
            if (key === "]" && hits.length > pageSize) search(query, offset + pageSize);
            if (key === "[" || key === "r") search(query, Math.max(0, offset - (key === "[" ? pageSize : 0)));
            const hit = hits[selected];
            if (hit && key === "return") {
              current = store.info(hit.id);
              turn = "ordinal" in hit ? Number(hit.ordinal) : 1;
              scroll = 0;
            }
          }
        } catch (e) { error = clean(e instanceof Error ? e.message : String(e)); }
      }
      redraw();
    };
    input.setEncoding("utf8");
    input.setRawMode(true);
    input.on("data", keys);
    input.on("end", close);
    output.on("resize", resize);
    output.write("\x1b[?1049h\x1b[?25l");
    redraw();
  });
}
