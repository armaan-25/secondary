import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";

const here = import.meta.dirname;
const root = mkdtempSync(join(tmpdir(), "export-"));
after(() => rmSync(root, { recursive: true, force: true }));

// Each repository is invented, and the person's own git settings stay out of it.
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Ana",
  GIT_AUTHOR_EMAIL: "ana@example.com",
  GIT_COMMITTER_NAME: "Ana",
  GIT_COMMITTER_EMAIL: "ana@example.com",
};
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
let count = 0;
const fresh = (name) => join(root, `${name}-${++count}`);

function write(dir, files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

/** A repository with two commits, an untracked file and an ignored one, holding this script. */
function repository(scripts = ["export-release.sh"]) {
  const dir = fresh("repo");
  mkdirSync(join(dir, "scripts"), { recursive: true });
  for (const script of scripts) copyFileSync(join(here, script), join(dir, "scripts", script));
  git(root, "init", "-q", "-b", "main", dir);
  write(dir, { ".gitignore": "*.log\n", "first.md": "one\n" });
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "first private message");
  write(dir, { "second.md": "two\n" });
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "second private message");
  write(dir, { "untracked.md": "draft\n", "debug.log": "noise\n" });
  return dir;
}

const AUTHOR = "Ben <ben@example.com>";
const exportTo = (dir, ref, dest, extra = { RELEASE_AUTHOR: AUTHOR }) =>
  spawnSync("bash", [join(dir, "scripts", "export-release.sh"), ref, dest], { env: { ...env, ...extra }, encoding: "utf8" });

test("exports the commit's tracked files as one new commit", () => {
  const dir = repository();
  const dest = fresh("out");
  const run = exportTo(dir, "HEAD", dest);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(readdirSync(dest).sort(), [".git", ".gitignore", "first.md", "scripts", "second.md"]);
  assert.equal(git(dest, "rev-list", "--count", "HEAD"), "1");
  assert.doesNotMatch(git(dest, "log", "--format=%B"), /private message/);
  assert.equal(git(dest, "status", "--porcelain"), "");
  assert.equal(git(dest, "rev-parse", "HEAD^{tree}"), git(dir, "rev-parse", "HEAD^{tree}"));
});

test("exports an older commit as it was", () => {
  const dir = repository();
  const dest = fresh("out");
  assert.equal(exportTo(dir, "HEAD~1", dest).status, 0);
  assert.ok(existsSync(join(dest, "first.md")));
  assert.ok(!existsSync(join(dest, "second.md")));
});

test("refuses a destination that isn't empty, and changes nothing there", () => {
  const dir = repository();
  const dest = fresh("out");
  write(dest, { "keep.md": "mine\n" });
  const run = exportTo(dir, "HEAD", dest);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /empty folder/);
  assert.deepEqual(readdirSync(dest), ["keep.md"]);
});

test("refuses an unknown ref", () => {
  const dest = fresh("out");
  const run = exportTo(repository(), "no-such-ref", dest);
  assert.equal(run.status, 1);
  assert.ok(!existsSync(dest));
});

test("commits as RELEASE_AUTHOR only, never the local git identity, and refuses without it", () => {
  const dir = repository();
  const refused = fresh("out");
  const run = exportTo(dir, "HEAD", refused, { RELEASE_AUTHOR: "" });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /RELEASE_AUTHOR/);
  assert.ok(!existsSync(refused));
  const dest = fresh("out");
  assert.equal(exportTo(dir, "HEAD", dest).status, 0);
  assert.equal(git(dest, "log", "--format=%an <%ae>|%cn <%ce>"), `${AUTHOR}|${AUTHOR}`);
});

test("refuses a commit that holds archive/ or a research/ folder", () => {
  for (const path of ["archive/old.md", "docs/research/chat.md", "archive/café.md", "Research/notes.md", "docs/RESEARCH/x.md"]) {
    const dir = repository();
    write(dir, { [path]: "private\n" });
    git(dir, "add", "--force", path);
    git(dir, "commit", "-q", "-m", "oops");
    const dest = fresh("out");
    const run = exportTo(dir, "HEAD", dest);
    assert.equal(run.status, 1, path);
    assert.match(run.stderr, /private folders/);
    assert.ok(!existsSync(dest), path);
  }
});

test("refuses to commit when the exported commit fails its own privacy scan", () => {
  const dir = repository(["export-release.sh", "privacy-scan.mjs", "name-check.mjs"]);
  write(dir, { "contact.md": `${["rosalind", "mailbox.co"].join("@")}\n` });
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "contact");
  const dest = fresh("out");
  const run = exportTo(dir, "HEAD", dest);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /privacy scan failed/);
  assert.throws(() => git(dest, "rev-parse", "HEAD"));
});

test("checks the export for this repository's private names, in text and in paths, without shipping the list", () => {
  for (const files of [{ "plan.md": "built for Quill\n" }, { "quill/plan.md": "plan\n" }]) {
    const dir = repository(["export-release.sh", "privacy-scan.mjs", "name-check.mjs"]);
    write(dir, { ".gitignore": "*.log\n.private-names\n", ".private-names": "# invented\nquill\n", ...files });
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "plan");
    const dest = fresh("out");
    const run = exportTo(dir, "HEAD", dest);
    assert.equal(run.status, 1, Object.keys(files)[0]);
    assert.match(run.stderr, /privacy scan failed/);
    assert.ok(!existsSync(join(dest, ".private-names")));
    rmSync(join(dir, ".private-names"));
    assert.equal(exportTo(dir, "HEAD", fresh("out")).status, 0, "the same commit exports once no name is private");
  }
});
