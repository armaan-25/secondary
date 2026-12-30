import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { blame, changeIndex, changes, commitPatch, history, initMemory, metadata, project, transfer } from "./git";
import { GitView } from "./git-view";
import { screenStyle } from "./theme";

describe("project Git", () => {
  let dir: string, ana: string, ben: string, remote: string;
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "sec-git-")));
    ana = join(dir, "ana");
    ben = join(dir, "ben");
    remote = join(dir, "garden.git");
    vi.stubEnv("HOME", dir);
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    for (const name of ["GIT_INDEX_FILE", "GIT_DIR", "GIT_WORK_TREE"]) vi.stubEnv(name, undefined);
    for (const role of ["AUTHOR", "COMMITTER"]) {
      vi.stubEnv("GIT_" + role + "_NAME", "Ana");
      vi.stubEnv("GIT_" + role + "_EMAIL", ["ana", "example.test"].join("@"));
    }
    git(dir, "init", "-q", "-b", "main", "--bare", remote);
    git(dir, "init", "-q", "-b", "main", ana);
    git(ana, "remote", "add", "origin", remote);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  function commit(root: string, path: string, contents: string) {
    writeFileSync(join(root, path), contents);
    changeIndex(project(root), path, "stage");
    changeIndex(project(root), path, "commit", "Garden notes");
  }

  it("previews setup, preserves existing instructions and lists clean project memory", () => {
    writeFileSync(join(ana, "AGENTS.md"), "Use mint");
    expect(initMemory(ana, false).create).toEqual(["MEMORY.md", "memory/"]);
    expect(existsSync(join(ana, "MEMORY.md"))).toBe(false);
    initMemory(ana, true);
    expect(readFileSync(join(ana, "AGENTS.md"), "utf8")).toBe("Use mint");
    expect(initMemory(ana, true).create).toEqual([]);
    commit(ana, "memory/soil.md", "Ben");
    expect(project(ana).files.map(f => f.path)).toContain("memory/soil.md");
    git(ana, "remote", "add", "other", "https://ana@example.test/garden?private");
    expect(JSON.stringify(project(ana).remotes)).not.toMatch(/ana@|private"/);
  });

  it("stages an untracked literal path and leaves unrelated staged work intact", () => {
    const path = "Ben [1].tex";
    const file = join(ana, path);
    writeFileSync(file, "Soil\n");
    expect(changes(project(ana), path)).toContain("+Soil");
    changeIndex(project(ana), path, "stage");
    changeIndex(project(ana), path, "unstage");
    expect(git(ana, "ls-files")).toBe("");
    writeFileSync(join(ana, "other.md"), "Keep");
    git(ana, "add", "other.md");
    commit(ana, path, "Soil\n");
    expect(git(ana, "diff", "--cached", "--name-only")).toBe("other.md");
    expect(git(ana, "ls-tree", "--name-only", "HEAD")).toBe(path);
  });

  it("shows file history, tags, blob metadata, blame and commit patches", () => {
    const path = "Ben [1].tex";
    const file = join(ana, path);
    writeFileSync(file, "Soil\n");
    git(ana, "add", "--", path);
    git(ana, "commit", "-qm", "Garden notes");
    git(ana, "tag", "garden");
    const repo = project(ana, file);
    const info = metadata(repo, path);
    expect(info).toMatchObject({ branch: "main", focus: path, commits: [{ oid: repo.head, author: "Ana", committer: "Ana", subject: "Garden notes" }], blobs: [{ stage: 0, mode: "100644" }] });
    expect(info.refs.some(r => r.ref === "refs/tags/garden")).toBe(true);
    expect(blame(repo, path)).toContain("Soil");
    expect(commitPatch(repo, repo.head, path)).toContain("+Soil");
    expect(history(repo, path, 1)).toEqual([]);
  });

  it("distinguishes staged from unstaged edits and refuses a partial commit", () => {
    const path = "Ben [1].tex";
    const file = join(ana, path);
    writeFileSync(file, "Soil\n");
    git(ana, "add", "--", path);
    git(ana, "commit", "-qm", "Garden notes");
    writeFileSync(file, "Cy\n");
    changeIndex(project(ana), path, "stage");
    expect(changes(project(ana), path, true)).toContain("+Cy");
    writeFileSync(file, "Ana\n");
    expect(() => changeIndex(project(ana), path, "commit", "Partial")).toThrow(/Stage/);
    changeIndex(project(ana), path, "unstage");
    expect(readFileSync(file, "utf8")).toBe("Ana\n");
  });

  it("keeps another editor's staged replacement out of a pending commit", () => {
    const file = join(ana, "AGENTS.md");
    writeFileSync(file, "Ana");
    changeIndex(project(ana), "AGENTS.md", "stage");
    const reviewed = project(ana);
    writeFileSync(file, "Ben");
    git(ana, "add", "AGENTS.md");
    expect(() => changeIndex(reviewed, "AGENTS.md", "commit", "For Ana")).toThrow(/Staging changed/);
    expect(project(ana).head).toBe("");
    expect(git(ana, "show", ":AGENTS.md")).toBe("Ben");
  });

  it("syncs a second checkout and refuses dirty pulls, stale operations and divergent histories", async () => {
    commit(ana, "MEMORY.md", "Soil");
    await transfer(project(ana), "push");
    git(dir, "clone", "-q", remote, ben);
    const stale = project(ana);
    commit(ana, "MEMORY.md", "Mint");
    await expect(transfer(stale, "push")).rejects.toThrow(/changed/);
    expect(project(ana)).toMatchObject({ upstream: "origin/main", ahead: 1 });
    await transfer(project(ana), "push");
    await transfer(project(ben), "fetch");
    expect(project(ben).behind).toBe(1);
    writeFileSync(join(ben, "local.md"), "Ben");
    await expect(transfer(project(ben), "pull")).rejects.toThrow(/set aside/);
    rmSync(join(ben, "local.md"));
    await transfer(project(ben), "pull");
    expect(readFileSync(join(ben, "MEMORY.md"), "utf8")).toBe("Mint");
    commit(ana, "MEMORY.md", "Ana");
    commit(ben, "MEMORY.md", "Ben");
    await transfer(project(ana), "push");
    const pinned = project(ben).head;
    await expect(transfer(project(ben), "push")).rejects.toThrow(/failed/);
    await expect(transfer(project(ben), "pull")).rejects.toThrow(/failed/);
    expect(project(ben)).toMatchObject({ head: pinned, ahead: 1, behind: 1 });
    expect(readFileSync(join(ben, "MEMORY.md"), "utf8")).toBe("Ben");
    expect(git(remote, "rev-parse", "HEAD")).toBe(project(ana).head);
  }, 20000);

  it("refuses symlinks and hides swap files, secret files and generated save buffers", () => {
    for (const path of [".env", ".note.md.swp", ".note.md.secondary-save"]) writeFileSync(join(ana, path), "Cy");
    expect(project(ana)).toMatchObject({ files: [], hiddenChanges: 3 });
    symlinkSync(join(ana, ".env"), join(ana, "link.md"));
    expect(() => changeIndex(project(ana), "link.md", "stage")).toThrow(/regular/);
    expect(() => changeIndex(project(ana), ".env", "stage")).toThrow(/protected/);
    symlinkSync(dir, join(ana, "memory"));
    expect(() => initMemory(ana, true)).toThrow(/folder/);
  });

  it("navigates metadata, staged diff and history and requires explicit push confirmation", () => {
    const file = join(ana, "AGENTS.md");
    writeFileSync(file, "Mint");
    const view = new GitView(file);
    const draw = () => view.draw(screenStyle(false), 90, 22, "");
    const key = (name: string) => view.key({ type: "key", name, text: name.length === 1 ? name : undefined }, 12);
    key("s"); key("D");
    expect(draw()).toContain("+Mint");
    key("escape"); key("c"); key("A"); key("return");
    expect(draw()).toContain("Committed only AGENTS.md");
    key("i");
    expect(draw()).toContain("Metadata");
    key("escape"); key("h"); key("return");
    expect(draw()).toContain(project(ana).head);
    key("escape"); key("escape"); key("p"); key("return");
    expect(draw()).toContain("Type push");
    key("escape");
    expect(git(remote, "branch")).toBe("");
    key("/"); key("g"); key("e");
    expect(draw()).toContain("1 matches");
    expect(key("return")).toEqual({ file });
  });
});
