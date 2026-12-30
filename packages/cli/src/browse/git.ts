import { execFile, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { clean } from "../render/cards";
import { inCopy, readText } from "./editor";

const base = ["--no-pager", "--literal-pathspecs", "-c", "core.fsmonitor=false"];
const local = { GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0" };
const maxBuffer = 12 * 1024 * 1024;

function git(cwd: string, args: string[], optional = false) {
  const result = spawnSync("git", [...base, ...args], { cwd, env: { ...process.env, ...local }, encoding: "utf8", timeout: 10000, maxBuffer });
  if (result.error) throw new Error("Git unavailable, timed out or output too large.");
  if (result.status === 0) return result.stdout;
  if (optional) return "";
  if (args[0] === "rev-parse") throw new Error("Open a project with a Git working tree.");
  throw new Error(`Git ${args[0]} failed. Check the working tree, Git identity and hooks.`);
}

const lines = (s: string) => s.split("\n").filter(Boolean);
const nul = (s: string) => s.split("\0").filter(Boolean);
const rootOf = (dir: string) => git(dir, ["rev-parse", "--show-toplevel"]).replace(/\n$/, "");
const forbidden = /(^|\/)(?:\.git|archive|research|\.private-names|\.env[^/]*|\.dev\.vars[^/]*|\.secondary-sync\.json|[^/]*\.(?:swp|swo|secondary-save|sqlite[^/]*|pem|key))(?:\/|$)/i;
const visible = (path: string) => !forbidden.test(path) && !/[\x00-\x1f\x7f]/.test(path);
const memory = (path: string) => /(^|\/)(AGENTS|MEMORY|CLAUDE)\.md$|^memory\//i.test(path);

function pathIn(root: string, path: string) {
  const file = resolve(root, path);
  if (!path || !visible(path) || relative(root, file) !== path || path.startsWith(".." + sep) ||
      realpathSync(dirname(file)) !== dirname(file) || inCopy(file)) throw new Error("Choose an ordinary project file outside protected folders.");
  return file;
}

export function initMemory(dir: string, apply: boolean) {
  const root = rootOf(dir);
  const files = ["AGENTS.md", "MEMORY.md"];
  const folder = pathIn(root, "memory");
  const stat = lstatSync(folder, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || inCopy(join(folder, "note.md")))) throw new Error("Choose a project with a local memory folder.");
  const create = files.filter(path => readText(pathIn(root, path)).mode === "new file");
  if (apply) {
    if (!stat) mkdirSync(folder);
    for (const name of create) writeFileSync(join(root, name), name === "AGENTS.md" ? "# Project instructions\n" : "# Project memory\n", { flag: "wx", mode: 0o600 });
  }
  return { root, apply, create: [...create, ...(!stat ? ["memory/"] : [])], kept: files.filter(path => !create.includes(path)),
    next: apply ? "secondary browse --git" : "secondary init --git --apply" };
}

function redact(url: string) {
  return clean(url.replace(/[?#].*$/, "").replace(/^([a-z][\w+.-]*:\/\/)?[^/]*@/i, "$1"));
}

function remotes(root: string) {
  const entries = new Map<string, { name: string; fetch: string[]; push: string[] }>();
  for (const line of lines(git(root, ["remote", "-v"]))) {
    const [, name, url, kind] = /^([^\t]+)\t(.*) \((fetch|push)\)/.exec(line) ?? [];
    if (!name || !url || (kind !== "push" && kind !== "fetch")) continue;
    const remote = entries.get(name) ?? { name, fetch: [], push: [] };
    remote[kind].push(redact(url));
    entries.set(name, remote);
  }
  return [...entries.values()];
}

export type FileStatus = {
  path: string; index: string; worktree: string; conflict: boolean;
  headMode?: string; indexMode?: string; worktreeMode?: string; headOid?: string; indexOid?: string;
};
export function trackedFiles(root: string) {
  return nul(git(root, ["ls-files", "-z", "--cached"])).filter(visible);
}

function worktree(dir: string) {
  const [root, gitDir, extra] = lines(git(dir, ["rev-parse", "--show-toplevel", "--absolute-git-dir"]));
  if (!root || !gitDir || extra) throw new Error("Choose a Git working tree with a single-line path.");
  const raw = nul(git(root, ["status", "--porcelain=v2", "--branch", "--no-renames", "-z", "--untracked-files=all"]));
  const field = (key: string) => raw.find(s => s.startsWith("# branch." + key + " "))?.slice(10 + key.length) ?? "";
  const branch = field("head");
  const head = field("oid") === "(initial)" ? "" : field("oid");
  const upstream = field("upstream");
  const [ahead, behind] = field("ab").split(" ").map(n => Math.abs(Number(n)));
  const changes = raw.filter(s => !s.startsWith("# "));
  const files = new Map<string, FileStatus>();
  for (const s of changes) {
    const fields = s.split(" ");
    const path = s[0] === "?" ? s.slice(2) : fields.slice(s[0] === "u" ? 10 : 8).join(" ");
    if (!visible(path)) continue;
    const [, , , headMode, indexMode, worktreeMode, headOid, indexOid] = fields;
    files.set(path, {
      path, index: s[0] === "?" ? "?" : s[2]!, worktree: s[0] === "?" ? "?" : s[3]!, conflict: s[0] === "u",
      ...(s[0] === "1" ? { headMode, indexMode, worktreeMode, headOid, indexOid } : {}),
    });
  }
  const operations = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer", "BISECT_LOG"]
    .filter(name => existsSync(join(gitDir, name)));
  return { root, head, branch, upstream, ahead: ahead || 0, behind: behind || 0, operations, files,
    dirty: changes.length > 0, hiddenChanges: changes.length - files.size, conflicts: changes.some(s => s.startsWith("u ")) };
}

export function project(dir: string, selected?: string) {
  const { files, ...state } = worktree(dir);
  const { root, branch } = state;
  const tracked = trackedFiles(root);
  const focus = selected ? relative(root, join(realpathSync(dirname(selected)), basename(selected))) : "";
  if (focus) pathIn(root, focus);
  for (const path of [...tracked.filter(memory), focus]) {
    if (path && !files.has(path)) files.set(path, { path, index: ".", worktree: ".", conflict: false });
  }
  const format = "%(refname)%00%(objectname)%00%(upstream:short)%00%(upstream:remotename)%00%(upstream:remoteref)";
  const refs = lines(git(root, ["for-each-ref", "--format=" + format, "refs/heads", "refs/tags", "refs/remotes"]))
    .map(row => {
      const [ref, oid, upstream, remote, target] = row.split("\0");
      return { ref: ref!, oid: oid!, upstream: upstream!, remote: remote!, target: target! };
    });
  const current = refs.find(r => r.ref === "refs/heads/" + branch);
  return { ...state, remote: current?.remote || "origin",
    target: current?.target || "refs/heads/" + branch, remotes: remotes(root), refs, focus,
    files: [...files.values()].sort((a, b) => Number(memory(b.path)) - Number(memory(a.path)) || a.path.localeCompare(b.path)) };
}

export type Project = ReturnType<typeof project>;
const fields = ["oid", "parents", "tree", "author", "authorEmail", "authoredAt", "committer", "committerEmail", "committedAt", "refs", "subject", "body"] as const;
export function history(repo: Project, path = "", offset = 0) {
  if (path) pathIn(repo.root, path);
  if (!repo.head) return [];
  const format = "%H%x00%P%x00%T%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI%x00%D%x00%s%x00%b";
  const parts = git(repo.root, ["log", "-z", "--no-show-signature", "--max-count=50", "--skip=" + offset, "--format=" + format,
    ...(path ? ["--follow"] : []), repo.head, "--", ...(path ? [path] : [])]).split("\0");
  const result: Record<typeof fields[number], string>[] = [];
  for (let i = 0; i + fields.length <= parts.length; i += fields.length) {
    result.push(Object.fromEntries(fields.map((key, j) => [key, parts[i + j]!])) as typeof result[number]);
  }
  return result;
}

export function metadata(repo: Project, path = "", offset = 0) {
  if (path) pathIn(repo.root, path);
  const blobs = path ? nul(git(repo.root, ["ls-files", "--stage", "-z", "--", path])).map(row => {
    const [mode, oid, stage] = row.split("\t")[0]!.split(" ");
    return { mode: mode!, oid: oid!, stage: Number(stage) };
  }) : [];
  const commits = history(repo, path, offset);
  return { ...repo, blobs, commits, next: commits.length === 50 ? offset + 50 : null };
}

const diffOptions = ["--no-color", "--no-ext-diff", "--no-textconv"];
export function changes(repo: Project, path: string, staged = false) {
  const file = pathIn(repo.root, path);
  const status = repo.files.find(f => f.path === path);
  if (!staged && status?.index === "?") return readText(file).text.split("\n").map(line => "+" + line).join("\n");
  return git(repo.root, ["diff", ...diffOptions, ...(staged ? ["--cached"] : []), "--", path]);
}

export function blame(repo: Project, path: string) {
  pathIn(repo.root, path);
  return git(repo.root, ["blame", "--date=short", "-l", "--", path]);
}

export function commitPatch(repo: Project, oid: string, path: string) {
  if (!/^[a-f0-9]{40,64}$/.test(oid)) throw new Error("Choose a commit.");
  if (path) pathIn(repo.root, path);
  return git(repo.root, ["show", ...diffOptions, "--format=fuller", "--stat", "--patch", oid, "--", ...(path ? [path] : [])]);
}

function checkBranch(repo: Project, now: Pick<Project, "root" | "head" | "branch" | "operations" | "conflicts">) {
  if (repo.root !== now.root || repo.head !== now.head || repo.branch !== now.branch || now.operations.length || now.conflicts) {
    throw new Error("Branch changed or Git operation in progress. Resolve it and refresh.");
  }
}

export function changeIndex(repo: Project, path: string, action: "stage" | "unstage" | "commit", message = "") {
  const file = pathIn(repo.root, path);
  const now = worktree(repo.root);
  checkBranch(repo, now);
  const entry = now.files.get(path);
  if (!entry) throw new Error("Refresh and select a changed file.");
  const reviewed = repo.files.find(f => path === f.path);
  if (!reviewed || reviewed.index !== entry.index || reviewed.indexOid !== entry.indexOid || reviewed.indexMode !== entry.indexMode) {
    throw new Error("Staging changed. Refresh and review the selected file again.");
  }
  if (action === "unstage") {
    if (entry.index === "." || entry.index === "?") throw new Error("Nothing staged.");
    git(repo.root, now.head ? ["restore", "--staged", "--", path] : ["rm", "--cached", "--", path]);
  } else {
    if (lstatSync(file, { throwIfNoEntry: false }) && readText(file).mode !== "local") throw new Error("Read-only file.");
    if (action === "stage") {
      if (entry.worktree === ".") throw new Error("No unstaged changes.");
      git(repo.root, ["add", "--", path]);
    } else {
      if (!message.trim() || entry.index === "." || entry.index === "?" || entry.worktree !== ".") throw new Error("Stage the entire selected file before committing.");
      git(repo.root, ["commit", "--only", "-m", message.trim(), "--", path]);
    }
  }
}

export type Transfer = "fetch" | "pull" | "push";
export async function transfer(repo: Project, action: Transfer) {
  const now = project(repo.root);
  checkBranch(repo, now);
  const remote = now.remotes.find(r => r.name === now.remote);
  if (!remote || remote.name.startsWith("-") || now.remote !== repo.remote || now.target !== repo.target ||
      JSON.stringify(repo.remotes) !== JSON.stringify(now.remotes)) throw new Error("Check the Git remote and refresh. Configure origin or an upstream first.");
  if (now.branch === "(detached)" || !now.target.startsWith("refs/heads/")) throw new Error("Check out a local branch with a branch upstream.");
  if (action === "push" && (!now.head || remote.push.length !== 1 ||
      git(repo.root, ["config", "--bool", "--get", `remote.${remote.name}.mirror`], true).trim() === "true")) throw new Error("Push requires a commit and one non-mirror destination.");
  if (action === "pull" && now.dirty) throw new Error("Commit or set aside local changes before pulling.");
  const run = async (...args: string[]) => {
    try {
      await promisify(execFile)("git", [...base, ...args], { cwd: repo.root, timeout: 60000, maxBuffer,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || "ssh -o BatchMode=yes" } });
    } catch {
      throw new Error(`Git ${args[0]} failed. Check credentials and remote history in Git. No forced updates.`);
    }
  };
  if (action === "push") {
    await run("push", "--no-follow-tags", "--recurse-submodules=no", remote.name, now.head + ":" + now.target);
    if (!now.upstream) {
      const ref = "refs/remotes/" + remote.name + "/" + now.target.slice("refs/heads/".length);
      if (git(repo.root, ["rev-parse", "--verify", ref], true).trim() === now.head) {
        git(repo.root, ["branch", "--set-upstream-to=" + ref, "--", now.branch]);
      }
    }
  } else if (action === "fetch") {
    await run("fetch", "--no-recurse-submodules", remote.name);
  } else {
    // FETCH_HEAD is shared with other fetches, including a background fetch by the user's IDE.
    const ref = "refs/remotes/" + remote.name + "/" + now.target.slice("refs/heads/".length);
    await run("fetch", "--no-recurse-submodules", "--no-write-fetch-head", remote.name, now.target + ":" + ref);
    const fetched = git(repo.root, ["rev-parse", "--verify", ref + "^{commit}"]).trim();
    const after = worktree(now.root);
    checkBranch(now, after);
    if (after.dirty) throw new Error("Local files changed during fetch. Pull stopped.");
    await run("merge", "--ff-only", "--no-autostash", fetched);
  }
  return { action, branch: now.branch, remote: remote.name, target: now.target, head: git(repo.root, ["rev-parse", "HEAD"], true).trim() };
}
