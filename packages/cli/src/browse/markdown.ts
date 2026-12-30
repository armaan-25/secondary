import { spawnSync } from "node:child_process";
import { basename, dirname, resolve } from "node:path";
import { Editor, readText, type Key, type TextFile } from "./editor";
import { GitView } from "./git-view";
import { clean, fit, safeLine } from "../render/cards";
import { parseInput } from "../render/input";
import { justify, paint, span, type Paint } from "../render/spans";
import { screenStyle, SHARED_COLOR, WAITING_COLOR, type Theme } from "./theme";

type Document = { text: string; mode: "local" | "new file" | "read-only" | "Git diff" };
type Row = { line: number; text: string; tone?: Paint };

export function gitDiff(file: string): Document {
  const result = spawnSync("git", [
    "--no-pager", "--literal-pathspecs", "-c", "core.fsmonitor=false",
    "diff", "--no-ext-diff", "--no-textconv", "--no-color", "HEAD", "--", basename(file),
  ], {
    cwd: dirname(file), encoding: "utf8", timeout: 3000, maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" },
  });
  if (result.error) throw new Error("Git unavailable or diff too large.");
  if (result.status !== 0) throw new Error("Cannot compare this file. Check the repository and its first commit.");
  if (!result.stdout) throw new Error("No changes against HEAD. Untracked files are excluded.");
  return { text: result.stdout, mode: "Git diff" };
}

/** Wrapping keeps the original line number so the editor opens at the selected passage. */
export function markdownRows(doc: Document, width: number, theme: Theme, markdown = true): Row[] {
  width = Math.max(1, width);
  const rows: Row[] = [];
  let fence = "";
  const lines = doc.text.replace(/\r?\n$/, "").split(/\r?\n/);
  for (const [index, raw] of lines.entries()) {
    let text = safeLine(raw.replaceAll("\t", "    "));
    let tone: Paint | undefined;
    if (doc.mode === "Git diff") {
      tone = text.startsWith("+") ? theme.fg(SHARED_COLOR) : text.startsWith("-") ? theme.fg(WAITING_COLOR)
        : text.startsWith("@@") ? theme.accent : theme.dim;
    } else if (!markdown) {
      tone = undefined;
    } else if (fence) {
      if (text.trim().startsWith(fence)) {
        fence = "";
        text = "";
      } else {
        text = "│ " + text;
        tone = theme.fg(SHARED_COLOR);
      }
    } else if (/^ {0,3}(`{3,}|~{3,})/.test(text)) {
      fence = text.trim().match(/^[`~]+/)![0];
      text = "╭ " + text.trim().slice(fence.length).trim();
      tone = theme.dim;
    } else if (/^#{1,6}\s/.test(text)) {
      tone = text.startsWith("# ") ? theme.accent : theme.bold;
      text = text.replace(/^#{1,6}\s+/, "");
    } else if (text.startsWith("> ")) {
      text = "│ " + text.slice(2);
      tone = theme.italic;
    } else {
      text = text.replace(/^(\s*)[-*+] \[([ xX])\] /, (_, indent, check) => indent + (check === " " ? "☐ " : "☑ "))
        .replace(/^(\s*)[-*+] /, "$1• ")
        .replace(/\[([^\]\[]+)\]\((https?:\/\/[^)\s]+)\)/g, "$1 ↗ $2")
        .replace(/\*\*([^*]+)\*\*/g, "$1");
    }
    const chars = [...text];
    let start = 0;
    do {
      let end = Math.min(chars.length, start + width);
      if (end < chars.length && !fence && doc.mode !== "Git diff") {
        const space = chars.slice(start, end).lastIndexOf(" ");
        if (space > width / 2) end = start + space + 1;
      }
      rows.push({ line: index + 1, text: chars.slice(start, end).join(""), tone });
      start = end;
    } while (start < chars.length);
  }
  return rows;
}

export async function browseFile(path: string | undefined, options: { edit?: boolean; git?: boolean }) {
  const input = process.stdin;
  const output = process.stdout;
  if (!input.isTTY || !output.isTTY) throw new Error("File Browse needs an interactive terminal.");
  let file = path ? resolve(path) : "";
  const theme = screenStyle(!process.env.NO_COLOR);
  let panel = options.git ? new GitView(file) : undefined;
  let showGit = Boolean(panel);
  const initial: TextFile = file && !options.git ? readText(file) : { text: "", mode: "new file" };
  let doc: Document = initial;
  let editor = options.edit ? new Editor(file, initial, 1) : undefined;
  let rows: Row[] = [];
  let index = 0;
  let savedLine = 1;
  let message = "";
  const width = () => Math.max(1, Math.min(94, output.columns - 4));
  const height = () => Math.max(1, output.rows - 3);
  const layout = (next: Document, line: number) => {
    doc = next;
    rows = markdownRows(doc, Math.max(1, width() - 2), theme, /\.(md|markdown)$/i.test(file));
    const at = rows.findIndex(row => row.line >= line);
    index = at < 0 ? rows.length - 1 : at;
  };
  layout(doc, 1);

  const draw = () => {
    const w = width(), h = height();
    const pad = " ".repeat(Math.max(0, Math.floor((output.columns - w) / 2)));
    const clear = theme.base + "\x1b[?25l\x1b[H\x1b[2J";
    if (showGit && panel) return output.write(clear + panel.draw(theme, w, h, pad));
    if (editor) return output.write(clear + editor.draw(theme, w, Math.max(1, h - 1), pad));
    const top = Math.max(0, Math.min(index - Math.floor(h / 2), rows.length - h));
    const title = justify([span(w >= 50 ? "secondary / " : "", theme.dim), span(clean(basename(file)), theme.bold)],
      [span(doc.mode, theme.accent), span(`  ${rows[index]!.line}/${rows.at(-1)!.line}`, theme.dim)], w);
    const body = rows.slice(top, top + h).map((row, i) =>
      pad + theme.accent(i + top === index ? "› " : "  ") + (row.tone ? row.tone(row.text) : row.text));
    if (!doc.text && doc.mode !== "read-only") body[0] = pad + theme.dim(fit("  Press e to type, then Ctrl+S to save.", w));
    const keys = doc.mode === "Git diff" ? "d back" : doc.mode === "read-only" ? "d diff  b Git" : "e edit  b Git  d diff  v Vim";
    const footer = message || ` ${keys}  q quit  j/k move  g/G ends  r reload`;
    const frame = [pad + paint(title), pad + theme.rule("─".repeat(w)), ...body,
      pad + theme.band(fit(footer, w))];
    const inset = Math.max(0, Math.floor((output.rows - frame.length) / 2));
    output.write(`${clear}${"\r\n".repeat(inset)}${frame.join("\r\n")}`);
  };
  const terminal = (active: boolean) => {
    input.setRawMode(active);
    if (active) input.resume();
    else input.pause();
    output.write(active ? "\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h\x1b[?2004h" : "\x1b[?2004l\x1b[?1006l\x1b[?1000l\x1b[0m\x1b[?25h\x1b[?1049l");
  };
  const edit = (line: number, vim: boolean) => {
    const current = readText(file);
    const changed = current.text !== doc.text || current.mode !== doc.mode;
    layout(current, line);
    if (doc.mode === "read-only") throw new Error("Read-only copy. Edit the original or export a new file.");
    if (changed) throw new Error("File changed on disk. Review the new version and press e to edit.");
    if (!vim) { editor = new Editor(file, current, line); return; }
    terminal(false);
    try {
      const vim = spawnSync("vim", ["-N", "-u", "NONE", "-i", "NONE", "--noplugin", "--cmd", "set nomodeline",
        "-c", "set wrap linebreak number laststatus=2", "-c", "syntax enable",
        "-c", "let &statusline=' %t %m%= :wq save   :q! discard    %l/%L '", `+${line}`, "--", file], { stdio: "inherit" });
      if (vim.error) throw new Error("Vim unavailable. Press e for the built-in editor.");
      if (vim.status !== 0) message = "Vim exited before completing the edit.";
    } finally {
      terminal(true);
      layout(readText(file), line);
    }
  };
  await new Promise<void>(done => {
    const resize = () => { layout(doc, rows[index]!.line); draw(); };
    const close = () => {
      input.off("data", keys);
      input.off("end", close);
      output.off("resize", resize);
      terminal(false);
      done();
    };
    if (panel) panel.redraw = draw;
    const handle = (event: Key) => {
      const key = event.name;
      const line = rows[index]!.line;
      const diff = doc.mode === "Git diff";
      message = "";
      try {
        if (editor) {
          const action = editor.key(event, height());
          if (action === "back") {
            const position = editor.line;
            editor = undefined;
            layout(readText(file), position);
          }
          return;
        }
        if (event.ctrl && key === "c" && !panel?.busy) { close(); return true; }
        if (event.ctrl) return;
        if (showGit && panel) {
          const action = panel.key(event, Math.max(1, height() - 6));
          if (action === "back" && (!file || options.git)) { close(); return true; }
          if (action) {
            const next = action === "back" ? file : action.file;
            const fresh = readText(next);
            if (action !== "back" && fresh.mode === "new file") throw new Error("Deleted file. Use d or D to review changes.");
            const same = next === file;
            if (action === "back") panel = undefined;
            file = next;
            showGit = false;
            layout(fresh, same ? line : 1);
          }
          return;
        }
        if (!diff && (key === "b" || (key === "escape" || key === "q") && panel)) {
          panel = new GitView(file);
          panel.redraw = draw;
          showGit = true;
          return;
        }
        if (key === "q" || (key === "escape" && !diff)) { close(); return true; }
        if (key === "d" || key === "escape") {
          if (diff) layout(readText(file), savedLine);
          else { savedLine = line; layout(gitDiff(file), 1); }
        } else if (key === "r") layout(diff ? gitDiff(file) : readText(file), line);
        else if ((key === "e" || key === "v") && !diff) edit(line, key === "v");
        else if (key === "g" || key === "home") index = 0;
        else if (key === "G" || key === "end") index = rows.length - 1;
        else if (key === "j" || key === "down") index++;
        else if (key === "k" || key === "up") index--;
        else if (key === "pagedown" || key === "space") index += height();
        else if (key === "pageup") index -= height();
        index = Math.max(0, Math.min(rows.length - 1, index));
      } catch (error) {
        const reason = clean(error instanceof Error ? error.message : String(error));
        if (editor) editor.message = reason;
        else if (showGit && panel) panel.message = reason;
        else message = reason;
      }
    };
    let pending = "";
    const keys = (data: string) => {
      pending += data;
      while (pending) {
        const start = pending.indexOf("\x1b[200~");
        if (start === 0) {
          const end = pending.indexOf("\x1b[201~", 6);
          if (end < 0) return;
          const text = pending.slice(6, end).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
          if (editor) editor.key({ type: "key", name: "paste", text }, height());
          pending = pending.slice(end + 6);
          continue;
        }
        if (start < 0 && pending.length > 1 && "\x1b[200~".startsWith(pending)) return;
        const chunk = start < 0 ? pending : pending.slice(0, start);
        pending = pending.slice(chunk.length);
        for (const event of parseInput(chunk, true)) {
          if (event.type === "key") {
            if (handle(event)) return;
          } else if (event.action === "wheelUp" || event.action === "wheelDown") {
            handle({ type: "key", name: event.action === "wheelUp" ? "up" : "down" });
          }
        }
      }
      draw();
    };
    input.setEncoding("utf8");
    input.on("data", keys);
    input.on("end", close);
    output.on("resize", resize);
    terminal(true);
    draw();
  });
}
