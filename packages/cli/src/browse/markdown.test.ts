import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GENERATED, renderSpace } from "../folder";
import { STATE_FILE } from "../folder-sync";
import { createProgram } from "../index";
import { parseInput } from "../render/input";
import { Editor, readText, saveText } from "./editor";
import { gitDiff, markdownRows } from "./markdown";
import { screenStyle } from "./theme";

const theme = screenStyle(false);
const render = (text: string, width = 80) => markdownRows({ text, mode: "local" }, width, theme);

describe("local Markdown", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "secondary-md-")); });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it("renders text, keeps fenced code literal and strips terminal controls", () => {
    const text = "# Garden\r\n- [x] **Ana**\r\n- [ ] Ben\r\n> Soil\r\n[Guide](https://example.com)\r\n~~~sh\r\n# Keep this\r\n~~~\r\n\x1b[2J";
    const rows = render(text);
    expect(rows.map(row => row.text)).toEqual([
      "Garden", "☑ Ana", "☐ Ben", "│ Soil", "Guide ↗ https://example.com", "╭ sh", "│ # Keep this", "", " [2J",
    ]);
    expect(rows[0]!.tone).toBe(theme.accent);
    expect(render("")[0]).toMatchObject({ line: 1, text: "" });
  });

  it("maps wrapped rows to the same line in the editor, including blank lines", () => {
    const rows = render("Ana and Ben\n\nCy", 5);
    expect(rows.map(row => row.line)).toEqual([1, 1, 1, 2, 3]);
    expect(rows.map(row => row.text).join("")).toBe("Ana and BenCy");
    expect(rows.every(row => row.text.length <= 5)).toBe(true);
  });

  it("leaves new paths untouched and catches read-only or generated files on reload", () => {
    const file = join(dir, "MEMORY.md");
    expect(readText(file).mode).toBe("new file");
    expect(existsSync(file)).toBe(false);
    writeFileSync(file, "# Garden");
    expect(readText(file)).toEqual({ text: "# Garden", mode: "local" });
    writeFileSync(file, renderSpace({ space: "garden", server: "https://example.com", last: 1, sources: {}, entries: {} }));
    expect(readText(file).text).toContain(GENERATED);
    expect(readText(file).mode).toBe("read-only");
    const locked = join(dir, "locked.md");
    writeFileSync(locked, "# Shared", { mode: 0o444 });
    expect(readText(locked).mode).toBe("read-only");
    symlinkSync(file, join(dir, "alias.md"));
    expect(() => readText(join(dir, "alias.md"))).toThrow(/regular/);
    expect(readText(join(dir, "space.json")).mode).toBe("new file");
  });

  it("keeps the entire synced tree read-only, even after the file mode changes", () => {
    writeFileSync(join(dir, STATE_FILE), "{}");
    const entries = join(dir, "entries");
    mkdirSync(entries);
    const path = join(entries, "decision.md");
    writeFileSync(path, "Use mint");
    expect(readText(path).mode).toBe("read-only");
    expect(() => readText(join(entries, "new.md"))).toThrow(/synced copy/);
  });

  it("requests a literal, file-only Git comparison and preserves the patch text", () => {
    const file = join(dir, "Ben [1].md");
    writeFileSync(file, "# Garden");
    writeFileSync(join(dir, "git"), "#!/bin/sh\nprintf '%s\\n' \"$@\" > args\nprintf '%s\\n' '-# Soil' '+# Garden'\n", { mode: 0o755 });
    vi.stubEnv("PATH", dir);
    const patch = gitDiff(file);
    expect(readFileSync(join(dir, "args"), "utf8").split("\n")).toEqual([
      "--no-pager", "--literal-pathspecs", "-c", "core.fsmonitor=false", "diff", "--no-ext-diff",
      "--no-textconv", "--no-color", "HEAD", "--", "Ben [1].md", "",
    ]);
    expect(markdownRows(patch, 80, theme).map(row => row.text)).toEqual(["-# Soil", "+# Garden"]);
    expect(readFileSync(file, "utf8")).toBe("# Garden");
  });

  it("does not mix a local file with remote JSON or paging", async () => {
    for (const args of [["--json", "browse", "MEMORY.md"], ["browse", "MEMORY.md", "--space", "garden"]]) {
      await expect(createProgram().parseAsync(args, { from: "user" })).rejects.toThrow(/without a file/);
    }
  });

  function type(editor: Editor, data: string) {
    for (const event of parseInput(data, true)) if (event.type === "key") editor.key(event, 10);
  }

  it.each(["paper.tex", "summary.txt", "index.ts", "data.json", "Makefile", "config.yaml", "MEMORY.md"])("edits %s directly with save, search, undo and redo", name => {
    const file = join(dir, name);
    const editor = new Editor(file, readText(file), 1);
    type(editor, "Ana\rBen\x1a\x19");
    expect(editor.text).toBe("Ana\nBen");
    expect(existsSync(file)).toBe(false);
    type(editor, "\x06Ana\r\x1b[3~A\x13");
    expect(editor.dirty).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("Ana\nBen");
    type(editor, "x\x1b");
    expect(editor.draw(theme, 72, 8, "")).toContain("discard");
    expect(editor.key({ type: "key", name: "d" }, 8)).toBe("back");
    expect(readText(file).text).toBe("Ana\nBen");
  });

  it("preserves literal TeX, UTF-8 BOM, CRLF, final newline and executable mode", () => {
    const file = join(dir, "paper.tex");
    writeFileSync(file, "\uFEFF# **Ana**\r\n\\section{Ben}\r\n", { mode: 0o755 });
    expect(markdownRows(readText(file), 80, theme, false)[0]?.text).toContain("# **Ana**");
    const editor = new Editor(file, readText(file), 2);
    type(editor, "🌱\x7fCy\r\x13");
    expect(readText(file).text).toBe("\uFEFF# **Ana**\r\nCy\r\n\\section{Ben}\r\n");
    expect(statSync(file).mode & 0o777).toBe(0o755);
    type(editor, "\x7f\x1a\x19\x13");
    expect(readText(file).text).toContain("Cy\\section");
  });

  it("blocks stale saves, missing-file races, generated copies, Git internals and binary data", () => {
    const file = join(dir, "notes.txt");
    const initial = readText(file);
    writeFileSync(file, "Ana");
    expect(() => saveText(file, initial, "Ben")).toThrow(/changed/);
    const previous = readText(file);
    writeFileSync(file, "Cy");
    expect(() => saveText(file, previous, "Ben")).toThrow(/changed/);
    expect(readText(file).text).toBe("Cy");
    writeFileSync(file, GENERATED);
    expect(() => saveText(file, readText(file), "Ben")).toThrow(/Read-only/);
    mkdirSync(join(dir, ".git"));
    expect(() => readText(join(dir, ".git", "config"))).toThrow(/protected/);
    for (const bytes of [[0xff], [65, 0, 66]]) {
      writeFileSync(file, Buffer.from(bytes));
      expect(() => readText(file)).toThrow(/UTF-8/);
    }
  });
});
