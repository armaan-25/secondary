import { isUtf8 } from "node:buffer";
import { chmodSync, closeSync, existsSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { GENERATED } from "../folder";
import { STATE_FILE } from "../folder-sync";
import { clean, fit, safeLine } from "../render/cards";
import type { InputEvent } from "../render/input";
import { justify, paint, span } from "../render/spans";
import type { Theme } from "./theme";

export type TextFile = { text: string; mode: "local" | "new file" | "read-only" };
export type Key = Extract<InputEvent, { type: "key" }>;
const limit = 4 * 1024 * 1024;

export function inCopy(file: string) {
  for (let dir = dirname(resolve(file)); ; dir = dirname(dir)) {
    if (existsSync(join(dir, STATE_FILE))) return true;
    if (dir === dirname(dir)) return false;
  }
}

export function readText(file: string): TextFile {
  const dir = dirname(resolve(file));
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error("Choose an existing folder.");
  const parent = realpathSync(dir);
  if ([parent, dir].some(path => path.split(sep).some(part => part.toLowerCase() === ".git")) ||
      basename(file).toLowerCase() === ".git" || /\.sw[op]$/i.test(file)) throw new Error("Git metadata and swap files are protected.");
  const copy = inCopy(join(parent, basename(file))) || inCopy(file);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) {
    if (copy) throw new Error("Choose a folder outside the synced copy.");
    return { text: "", mode: "new file" };
  }
  if (!stat.isFile()) throw new Error("Choose a regular text file.");
  if (stat.size > limit) throw new Error("Choose a text file up to 4 MiB.");
  const bytes = readFileSync(file);
  if (!isUtf8(bytes) || bytes.includes(0)) throw new Error("Choose a UTF-8 text file, without binary data.");
  const text = bytes.toString("utf8");
  const locked = !(stat.mode & 0o222) || stat.nlink > 1 || text.includes(GENERATED) || copy;
  return { text, mode: locked ? "read-only" : "local" };
}

export function saveText(file: string, original: TextFile, text: string): TextFile {
  if (original.mode === "read-only") throw new Error("Read-only file.");
  if (Buffer.byteLength(text) > limit || text.includes("\0")) throw new Error("Save requires UTF-8 text up to 4 MiB.");
  const temp = join(dirname(file), "." + basename(file) + ".secondary-save");
  const fd = openSync(temp, "wx", 0o600);
  let renamed = false;
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
    const current = readText(file);
    if (current.text !== original.text || current.mode !== original.mode) throw new Error("File changed on disk. Save stopped to protect both versions.");
    if (current.mode === "new file") linkSync(temp, file);
    else {
      chmodSync(temp, lstatSync(file).mode & 0o777);
      renameSync(temp, file);
      renamed = true;
    }
  } finally {
    closeSync(fd);
    if (!renamed) unlinkSync(temp);
  }
  return readText(file);
}

type Change = { at: number; before: string; after: string };
const visible = (s: string) => safeLine(s.replaceAll("\t", "    "));

export class Editor {
  text: string;
  cursor: number;
  message = "";
  private confirming = false;
  private search?: string;
  private readonly undo: Change[] = [];
  private readonly redo: Change[] = [];
  private readonly segments = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  private readonly newline: string;
  private readonly bom: string;
  private column?: number;

  constructor(readonly file: string, private original: TextFile, line: number) {
    if (original.mode === "read-only") throw new Error("Read-only. Edit the original or export a new file.");
    this.bom = original.text.startsWith("\uFEFF") ? "\uFEFF" : "";
    this.text = original.text.slice(this.bom.length);
    this.newline = this.text.match(/\r?\n/)?.[0] ?? "\n";
    this.cursor = 0;
    for (let i = 1; i < line; i++) {
      const next = this.text.indexOf("\n", this.cursor);
      if (next < 0) break;
      this.cursor = next + 1;
    }
  }

  get dirty() { return this.bom + this.text !== this.original.text; }
  get line() { return this.text.slice(0, this.cursor).split("\n").length; }
  private start(at = this.cursor) { return at ? this.text.lastIndexOf("\n", at - 1) + 1 : 0; }
  private end(at = this.cursor) {
    const end = this.text.indexOf("\n", at);
    return end < 0 ? this.text.length : end - Number(this.text[end - 1] === "\r");
  }

  private adjacent(right: boolean) {
    const start = this.start(), end = this.end();
    if (right && this.cursor === end) return Math.min(this.text.length, end + (this.text[end] === "\r" ? 2 : 1));
    if (!right && this.cursor === start) return Math.max(0, start - (this.text[start - 2] === "\r" ? 2 : 1));
    const part = this.segments.segment(this.text.slice(start, end)).containing(this.cursor - start - Number(!right));
    return part ? start + part.index + (right ? part.segment.length : 0) : this.cursor;
  }

  private apply({ at, before, after }: Change) {
    this.text = this.text.slice(0, at) + after + this.text.slice(at + before.length);
    this.cursor = at + after.length;
  }

  insert(value: string, from = this.cursor, to = this.cursor) {
    const after = value.replace(/\r\n?|\n/g, this.newline);
    if (!after && from === to) return;
    const change = { at: from, before: this.text.slice(from, to), after };
    this.undo.push(change);
    if (this.undo.length > 2000) this.undo.shift();
    this.redo.length = 0;
    this.apply(change);
  }

  key(key: Key, page: number): "back" | "saved" | undefined {
    this.message = "";
    const name = key.ctrl ? "^" + key.name : key.name;
    if (this.confirming) {
      this.confirming = false;
      if (name === "d") return "back";
      if (name !== "s" && name !== "^s") return;
      this.save();
      return "back";
    }
    if (this.search !== undefined) {
      if (name === "escape" || name === "^c") this.search = undefined;
      else if (name === "backspace") this.search = [...this.search].slice(0, -1).join("");
      else if (name === "return" && this.search) {
        let found = this.text.indexOf(this.search, this.cursor + 1);
        if (found === -1) found = this.text.indexOf(this.search);
        if (found === -1) this.message = "No match";
        else this.cursor = found;
        this.search = undefined;
      } else this.search += key.text ?? "";
      return;
    }
    if (name === "escape" || name === "^c") {
      if (!this.dirty) return "back";
      this.confirming = true;
      return;
    }
    if (name === "^s") { this.save(); return "saved"; }
    if (name === "^f") { this.search = ""; return; }
    if (["up", "down", "pageup", "pagedown"].includes(name)) {
      this.column ??= this.cursor - this.start();
      const up = name.endsWith("up");
      for (let i = 0; i < (name.startsWith("page") ? page : 1); i++) {
        if (up && this.start() === 0 || !up && this.end() === this.text.length) break;
        const start = up ? this.start(this.start() - 1) : this.text.indexOf("\n", this.cursor) + 1;
        const line = this.text.slice(start, this.end(start));
        this.cursor = start + (this.segments.segment(line).containing(this.column)?.index ?? line.length);
      }
      return;
    }
    this.column = undefined;
    if (name === "^z" || name === "^y") {
      const undo = name === "^z";
      const change = (undo ? this.undo : this.redo).pop();
      if (change) {
        (undo ? this.redo : this.undo).push(change);
        this.apply(undo ? { at: change.at, before: change.after, after: change.before } : change);
      }
    } else if (name === "left" || name === "right") this.cursor = this.adjacent(name === "right");
    else if (name === "home" || name === "^a") this.cursor = this.start();
    else if (name === "end" || name === "^e") this.cursor = this.end();
    else if (name === "backspace") this.insert("", this.adjacent(false));
    else if (name === "delete" || name === "^d") this.insert("", this.cursor, this.adjacent(true));
    else if (name === "return") this.insert("\n");
    else if (name === "tab") this.insert("\t");
    else if (key.text) this.insert(key.text);
  }

  private save() {
    this.original = saveText(this.file, this.original, this.bom + this.text);
    this.message = "Saved locally   Esc preview   Ctrl+S save";
  }

  draw(theme: Theme, width: number, height: number, pad: string) {
    const lines = this.text.split(/\r?\n/);
    const row = this.line - 1, gutter = String(lines.length).length + 2;
    const col = [...visible(this.text.slice(this.start(), this.cursor))].length;
    const top = Math.max(0, Math.min(row - Math.floor(height / 2), lines.length - height));
    const left = Math.max(0, col - width + gutter + 2);
    const title = justify([span(clean(basename(this.file)), theme.bold), span(this.dirty ? "  ● unsaved" : "  editing", theme.accent)],
      [span(`${row + 1}:${col + 1}  ${this.newline === "\n" ? "LF" : "CRLF"}`, theme.dim)], width);
    const body = lines.slice(top, top + height).map((line, i) => {
      const number = String(top + i + 1).padStart(gutter - 2);
      return (top + i === row ? theme.accent(number) : theme.dim(number)) + "  " +
        [...visible(line)].slice(left, left + Math.max(1, width - gutter)).join("");
    });
    const help = this.confirming ? "Unsaved changes   s save   d discard   Esc keep editing"
      : this.search !== undefined ? "Find  " + safeLine(this.search) + "▏   Enter next   Esc cancel"
      : this.message || "Ctrl+S save   Esc back   Ctrl+F find   Ctrl+Z undo   Ctrl+Y redo";
    const frame = [paint(title), theme.rule("─".repeat(width)), ...body, "", theme.band(fit(help, width))];
    const inset = Math.max(0, Math.floor((process.stdout.rows - frame.length) / 2));
    const cursor = `\x1b[${inset + row - top + 3};${pad.length + gutter + col - left + 1}H\x1b[?25h`;
    return "\r\n".repeat(inset) + frame.map(line => pad + line).join("\r\n") + cursor;
  }
}
