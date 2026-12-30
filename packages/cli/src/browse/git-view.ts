import { dirname, join } from "node:path";
import { clean, fit, safeLine } from "../render/cards";
import { justify, paint, span } from "../render/spans";
import type { Key } from "./editor";
import { blame, changeIndex, changes, commitPatch, history, metadata, project, trackedFiles, transfer, type Project, type Transfer } from "./git";
import { SHARED_COLOR, WAITING_COLOR, type Theme } from "./theme";

const status = (s: string) => ({ A: "added", M: "modified", D: "deleted", U: "conflict", T: "type", "?": "new", ".": "·" })[s] ?? s;
const date = (s: string) => new Date(s).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "America/New_York" });

export class GitView {
  private repo: Project;
  private index = 0;
  private page?: { title: string; lines: string[]; top: number; length: number };
  private picker?: { query: string; paths: string[]; matches: string[]; index: number };
  private log?: { path: string; commits: ReturnType<typeof history>; offset: number; index: number };
  private prompt?: { action: "commit" | Transfer; value: string };
  message = "";
  busy = false;

  constructor(file?: string) {
    this.repo = project(file ? dirname(file) : process.cwd(), file);
    this.index = Math.max(0, this.repo.files.findIndex(f => f.path === this.repo.focus));
  }

  private get path() { return this.repo.files[this.index]?.path ?? ""; }
  private get destination() {
    const repo = this.repo;
    const remote = repo.remotes.find(r => r.name === repo.remote);
    return (this.prompt?.action === "push" ? remote?.push[0] : remote?.fetch[0]) ?? "No remote configured";
  }

  refresh(file = this.path) {
    this.repo = project(this.repo.root, file ? join(this.repo.root, file) : undefined);
    this.index = Math.max(0, this.repo.files.findIndex(f => f.path === this.repo.focus));
  }

  private show(title: string, text: string) {
    const lines = (text || "No changes.").split("\n").map(line => safeLine(line.replaceAll("\t", "    ")));
    this.page = { title, lines, top: 0, length: lines.length };
  }

  private details() {
    const repo = this.repo;
    const { commits, blobs } = metadata(repo, this.path);
    const recent = commits[0];
    this.show("Metadata  " + this.path, [
      "Project     " + repo.root, "Branch      " + repo.branch, "Upstream    " + (repo.upstream || "none"),
      "HEAD        " + (repo.head || "no commits"),
      ...blobs.map(b => `Index       ${b.oid}   mode ${b.mode}   stage ${b.stage}`),
      ...(recent ? ["", "Last change", recent.subject, recent.body,
        `Author      ${recent.author} <${recent.authorEmail}>   ${date(recent.authoredAt)}`,
        `Committer   ${recent.committer} <${recent.committerEmail}>   ${date(recent.committedAt)}`,
        "Commit      " + recent.oid, "Parents     " + (recent.parents || "root"), "Tree        " + recent.tree,
        "References  " + (recent.refs || "none")] : []),
      "", "Remotes", ...repo.remotes.flatMap(r => [r.name + " fetch  " + r.fetch.join(", "), r.name + " push   " + r.push.join(", ")]),
      "", "Branches & tags", ...repo.refs.map(r => r.ref + "  " + r.oid + (r.upstream ? " → " + r.upstream : "")),
    ].join("\n"));
  }

  private loadLog(path: string, offset: number) {
    const commits = history(this.repo, path, offset);
    if (!commits.length) throw new Error("No more commits.");
    this.log = { path, commits, index: 0, offset };
  }

  private submit(key: Key) {
    const prompt = this.prompt!;
    if (key.name === "escape") { this.prompt = undefined; return; }
    if (key.name === "backspace") prompt.value = [...prompt.value].slice(0, -1).join("");
    else if (key.name === "return") {
      if (prompt.action === "push" && prompt.value !== "push") return;
      this.prompt = undefined;
      if (prompt.action === "commit") {
        changeIndex(this.repo, this.path, "commit", prompt.value);
        this.refresh();
        this.message = "Committed only " + this.path + "  ·  " + this.repo.head.slice(0, 10);
      } else {
        this.busy = true;
        this.message = "Git " + prompt.action + " in progress…";
        void transfer(this.repo, prompt.action).then(result => {
          this.refresh();
          this.message = `Git ${result.action} complete  ·  ${result.remote}/${result.branch}`;
        }).catch(error => { this.message = clean(error.message); }).finally(() => {
          this.busy = false;
          this.redraw?.();
        });
      }
    } else if (key.text && prompt.value.length < 240) prompt.value += key.text;
  }

  redraw?: () => void;
  key(key: Key, height: number): "back" | { file: string } | undefined {
    if (this.busy) return;
    this.message = "";
    if (this.prompt) { this.submit(key); return; }
    const name = key.name;
    const back = name === "escape" || name === "q";
    const step = ["j", "down"].includes(name) ? 1 : ["k", "up"].includes(name) ? -1 :
      name === "pagedown" || name === "space" ? height : name === "pageup" ? -height :
      name === "g" || name === "home" ? -Infinity : name === "G" || name === "end" ? Infinity : 0;
    const move = (i: number, length: number) => Math.max(0, Math.min(length - 1, i + step));
    const repo = this.repo;
    if (this.page) {
      if (back) this.page = undefined;
      else this.page.top = move(this.page.top, Math.max(1, this.page.length - height + 1));
      return;
    }
    if (this.picker) {
      const picker = this.picker;
      if (name === "escape") this.picker = undefined;
      else if (name === "return" && picker.matches[picker.index]) {
        const file = join(repo.root, picker.matches[picker.index]!);
        this.picker = undefined;
        return { file };
      } else if (["up", "down", "pageup", "pagedown"].includes(name)) picker.index = move(picker.index, picker.matches.length);
      else {
        picker.query = name === "backspace" ? [...picker.query].slice(0, -1).join("") : picker.query + (key.text ?? "");
        const query = picker.query.toLowerCase();
        picker.matches = picker.paths.filter(path => path.toLowerCase().includes(query));
        picker.index = 0;
      }
      return;
    }
    if (this.log) {
      const log = this.log;
      if (back) this.log = undefined;
      else if (name === "]") this.loadLog(log.path, log.offset + 50);
      else if (name === "[") this.loadLog(log.path, Math.max(0, log.offset - 50));
      else if (name === "return") {
        const commit = log.commits[log.index]!;
        this.show(commit.subject, [commit.oid, "Parents   " + commit.parents, "Tree      " + commit.tree, "Refs      " + commit.refs,
          commitPatch(repo, commit.oid, log.path)].join("\n"));
      } else log.index = move(log.index, log.commits.length);
      return;
    }
    if (back) return "back";
    if (step) { this.index = move(this.index, repo.files.length); return; }
    if (name === "r") this.refresh();
    else if (name === "H") this.loadLog("", 0);
    else if (name === "i") this.details();
    else if (name === "/") {
      const paths = [...new Set([...repo.files.map(f => f.path), ...trackedFiles(repo.root)])];
      this.picker = { query: "", paths, matches: paths, index: 0 };
    } else if (["f", "l", "p"].includes(name)) {
      this.prompt = { action: name === "f" ? "fetch" : name === "l" ? "pull" : "push", value: "" };
    } else if (this.path) {
      if (name === "return") return { file: join(repo.root, this.path) };
      if (name === "h") this.loadLog(this.path, 0);
      if (name === "b") this.show("Blame  " + this.path, blame(repo, this.path));
      if (name === "d" || name === "D") this.show((name === "d" ? "Working tree  " : "Staged  ") + this.path, changes(repo, this.path, name === "D"));
      if (name === "c") this.prompt = { action: "commit", value: "" };
      if (name === "s" || name === "u") {
        changeIndex(repo, this.path, name === "s" ? "stage" : "unstage");
        this.refresh();
      }
    }
  }

  draw(theme: Theme, width: number, height: number, pad: string) {
    const repo = this.repo, log = this.log;
    const h = Math.max(1, height - 6);
    const label = this.page?.title ?? (log ? "History  " + (log.path || repo.branch) : "Git  /  " + repo.branch);
    const title = justify([span(clean(label), theme.bold)], [span(repo.head.slice(0, 10) || "first commit", theme.accent)], width);
    const header = `${repo.upstream || "no upstream"}  ↑${repo.ahead} ↓${repo.behind}  ${repo.operations.join(" ")}`;
    const body: string[] = [];
    let help: string[];
    if (this.page) {
      const wrap = new RegExp(".{1," + width + "}", "gu");
      const lines = this.page.lines.flatMap(line => line.match(wrap) ?? [""]);
      this.page.length = lines.length;
      const top = Math.min(this.page.top, Math.max(0, lines.length - h));
      for (const line of lines.slice(top, top + h)) {
        const color = line.startsWith("+") ? theme.fg(SHARED_COLOR) : line.startsWith("-") ? theme.fg(WAITING_COLOR) : theme.dim;
        body.push(color(line));
      }
      help = [`↑↓ scroll   PgUp/PgDn   Esc back    ${top + 1}/${lines.length}`];
    } else if (this.picker) {
      const { query, matches, index } = this.picker;
      const top = Math.max(0, Math.min(index - Math.floor(h / 2), matches.length - h));
      body.push(theme.bold(fit("Find file   " + safeLine(query) + "▏", width)));
      for (let i = top; i < Math.min(matches.length, top + h); i++) {
        const row = fit((index === i ? "› " : "  ") + safeLine(matches[i]!), width);
        body.push(index === i ? theme.inverse(row) : row);
      }
      help = [`${matches.length} matches   ↑↓ select   Enter open   Esc cancel`];
    } else {
      const index = log?.index ?? this.index;
      const count = log?.commits.length ?? repo.files.length;
      const top = Math.max(0, Math.min(index - Math.floor(h / 2), count - h));
      if (!log) body.push(theme.dim(fit("  Staged     Local      Memory & changed files", width)));
      for (let i = top; i < Math.min(count, top + h); i++) {
        const commit = log?.commits[i], file = repo.files[i];
        const row = commit ? `${commit.oid.slice(0, 9)}  ${date(commit.authoredAt)}  ${commit.author}  ${commit.subject}`
          : `${status(file!.index === "?" ? "." : file!.index).padEnd(10)} ${status(file!.worktree).padEnd(10)} ${file!.path}`;
        const text = fit((i === index ? "› " : "  ") + safeLine(row), width);
        body.push(i === index ? theme.inverse(text) : text);
      }
      if (!count) body.push(fit("  No changes. Open a file with secondary browse <file>.", width));
      if (!log && repo.hiddenChanges) body.push(theme.dim(fit(`  ${repo.hiddenChanges} protected changes hidden`, width)));
      help = log ? ["Enter commit & patch   [ ] pages   Esc back"] : [
        "Enter open  / find file  d diff  D staged  s stage  u unstage  c commit  i info",
        "h file log  H repo log  b blame  f fetch  l pull  p push  r refresh  Esc back",
      ];
    }
    if (this.prompt) {
      const { action, value } = this.prompt;
      help = action === "commit" ? [`Commit only ${this.path}    Enter confirm   Esc cancel`, "Message  " + value + "▏"]
        : [`${action}   ${this.destination}  →  ${repo.target}`, (action === "push" ? "Entire branch history. Type push + Enter  " + value + "▏" : "Enter confirm   Esc cancel")];
    }
    const frame = [paint(title), theme.accent(fit(clean(header), width)), theme.rule("─".repeat(width)), ...body, "",
      ...(this.message ? [theme.fg(WAITING_COLOR)(fit(clean(this.message), width))] : []),
      ...help.map(line => theme.band(fit(safeLine(line), width)))];
    return "\r\n".repeat(Math.max(0, Math.floor((process.stdout.rows - frame.length) / 2))) + frame.map(line => pad + line).join("\r\n");
  }
}
