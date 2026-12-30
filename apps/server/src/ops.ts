// Running the space server for real: snapshots, the ledger of removals, restore, and a service file.
// Snapshots are complete copies of spaces.db, taken while the server runs. The ledger sits beside
// them and records each removal that can't be undone (a withdrawal, a stopped route, a revoked
// token, a used invite) by id, flushed before that removal commits. Every start replays the ledger
// and checks it holds before serving, so a database put back from an older snapshot never serves what
// was withdrawn since, and never accepts a token revoked or an invite used since.
import { chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, truncateSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { type Draft, draft } from "./draft";
import { stopIn, takeBackRoute } from "./routes";
import { eraseMessages, withdrawSources } from "./spaces";
import { BUSY_MS, openStore } from "./sqlite-node";
import { type LedgerLine, LedgerLineSchema, SCHEMA_VERSION, type Store } from "./store";

export const LEDGER = "ledger.jsonl";
const SNAPSHOT = /^spaces-\d{13}\.db$/;

function flushFolder(dir: string): void {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Writes each line and waits for the disk. A new ledger's folder is flushed too, so the file itself survives a power cut. */
export function ledgerWriter(dir: string): (line: LedgerLine) => void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, LEDGER);
  return (line) => {
    const created = !existsSync(path);
    const fd = openSync(path, "a", 0o600);
    try {
      writeSync(fd, `${JSON.stringify(LedgerLineSchema.parse(line))}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (created) flushFolder(dir);
  };
}

/**
 * The ledger's lines. A last line without its newline was cut short by a crash before its removal
 * committed, so it's cut off the file. Any other line that doesn't read stops everything: skipping
 * it could serve something that was withdrawn.
 */
export function readLedger(dir: string): LedgerLine[] {
  const path = join(dir, LEDGER);
  if (!existsSync(path)) return [];
  const bytes = readFileSync(path);
  const whole = bytes.lastIndexOf(0x0a) + 1;
  if (whole < bytes.length) truncateSync(path, whole);
  return bytes
    .subarray(0, whole)
    .toString("utf8")
    .split("\n")
    .filter(Boolean)
    .map((text, index) => {
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        value = undefined;
      }
      const parsed = LedgerLineSchema.safeParse(value);
      if (!parsed.success) throw new Error(`Line ${index + 1} of ${path} isn't a ledger line. Fix or restore the ledger before starting: without it, withdrawn material could be served.`);
      return parsed.data;
    });
}

/** Puts one ledger line into the change, or nothing when the line is already true of the space. */
function replay(change: Draft, line: Exclude<LedgerLine, { op: "revoke" | "use_invite" | "remove_trace" }>): void {
  if (line.op === "withdraw_source") {
    if (change.get("source", line.id)) withdrawSources(change, [line.id], line.by, line.at);
    return;
  }
  if (line.op === "withdraw_message") {
    eraseMessages(change, [line.id], line.by, line.at);
    if (line.route && !change.get("erased", line.id)) {
      change.put("erased", { id: line.id, route: line.route, by: line.by, at: line.at });
    }
    return;
  }
  const route = change.get("route", line.id);
  if (!route) return;
  if (line.op === "stop_route") stopIn(change, route, line.by, line.at);
  else takeBackRoute(change, route, line.by, line.at);
}

/** Applies a line the database doesn't reflect yet. Something created after the snapshot was taken is simply absent. */
function apply(store: Store, line: LedgerLine): boolean {
  if (line.op === "remove_trace") return store.traces.remove(line.person, line.vault, line.id, true);
  if (line.op === "revoke") {
    return store.updateAccess((access) => {
      const token = access.tokens.find((t) => t.id === line.id);
      if (!token || token.revokedAt) return { result: false };
      return { next: { ...access, tokens: access.tokens.map((t) => (t.id === line.id ? { ...t, revokedAt: line.at } : t)) }, result: true };
    });
  }
  if (line.op === "use_invite") {
    return store.updateAccess((access) => (access.invites.some((i) => i.id === line.id) ? { next: { ...access, invites: access.invites.filter((i) => i.id !== line.id) }, result: true } : { result: false }));
  }
  if (!store.space(line.space)) return false;
  return store.changeSpace(line.space, (reader) => {
    const change = draft(reader);
    replay(change, line);
    const write = change.change();
    return { write, result: write !== undefined };
  }, { actor: "admin" });
}

/** Lines the database doesn't reflect. Empty after a replay, unless replay itself is wrong. */
export function unmet(store: Store, lines: readonly LedgerLine[]): LedgerLine[] {
  const { tokens, invites } = store.access();
  return lines.filter((line) => {
    if (line.op === "remove_trace") return !store.traces.removed(line.person, line.vault, line.id);
    if (line.op === "revoke") return tokens.some((t) => t.id === line.id && !t.revokedAt);
    if (line.op === "use_invite") return invites.some((i) => i.id === line.id);
    const file = store.space(line.space);
    if (!file) return false;
    if (line.op === "withdraw_source") return file.sources.some((s) => s.id === line.id);
    if (line.op === "withdraw_message") return file.occurrences.some((o) => o.id === line.id) || (!!line.route && !file.erased.some(e => e.id === line.id));
    const route = file.routes.find((r) => r.id === line.id);
    if (!route) return false;
    if (!route.stopped) return true;
    return line.op === "withdraw_route" && (file.sources.some((s) => s.route === line.id) || file.occurrences.some((o) => o.route === line.id));
  });
}

/**
 * Brings the database up to the ledger and proves it: replays every line, clears the removed text
 * out of the files, and checks each line holds. Throws rather than let the server serve otherwise.
 */
export function settle(store: Store, lines: readonly LedgerLine[]): { applied: number } {
  const applied = lines.filter((line) => apply(store, line)).length;
  if (applied && !store.finishErasing()) throw new Error("Withdrawn text from the ledger is out of every read but still in the database files. Start again to finish erasing it.");
  const left = unmet(store, lines);
  if (left.length) throw new Error(`${left.length} ledger lines still don't hold after replay, starting with ${JSON.stringify(left[0])}.`);
  return { applied };
}

/** Snapshot file names, oldest first. Only complete ones: a backup cut short is still `.partial`. */
export function snapshots(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).filter((name) => SNAPSHOT.test(name)).sort() : [];
}

/**
 * Copies the live database to `spaces-<milliseconds>.db` and keeps the newest `keep`. The copy is
 * written as `.partial`, flushed, then renamed, so a backup that's killed halfway never looks like
 * a snapshot, and the next one clears it away.
 */
export async function backupNow(store: Pick<Store, "backup">, dir: string, keep: number, now = Date.now()): Promise<string> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(dir)) if (name.endsWith(".partial") && SNAPSHOT.test(name.slice(0, -8))) rmSync(join(dir, name), { force: true });
  const final = join(dir, `spaces-${now}.db`);
  const partial = `${final}.partial`;
  await store.backup(partial);
  chmodSync(partial, 0o600);
  const fd = openSync(partial, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(partial, final);
  flushFolder(dir);
  for (const old of snapshots(dir).slice(0, -keep)) rmSync(join(dir, old), { force: true });
  return final;
}

/** SQLite's online backup includes committed WAL pages. Opening the writer first would migrate them. */
export async function beforeUpgrade(dataDir: string, backupDir: string | undefined, keep: number) {
  const path = join(dataDir, "spaces.db");
  if (!existsSync(path)) return;
  const db = new DatabaseSync(path, { readOnly: true, timeout: BUSY_MS });
  try {
    const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
    if (!version || version >= SCHEMA_VERSION) return;
    const dir = backupDir || mkdtempSync(join(dataDir, "upgrade-"));
    const snapshot = await backupNow({ backup: target => backup(db, target) }, dir, keep);
    return {
      snapshot,
      verify(store: Store) {
        if (store.integrityCheck().join() !== "ok") throw new Error(`Upgrade failed SQLite's integrity check. Recovery copy: ${snapshot}`);
        if (!backupDir) rmSync(dir, { recursive: true });
      },
    };
  } finally { db.close(); }
}

/**
 * Puts a snapshot back as the live database, then settles it against the ledger and checks the file.
 * It never replaces a database or log that's there: a stale `-wal` would be replayed into the copy.
 */
export function restore(snapshot: string, dataDir: string, backupDir: string): { applied: number } {
  const live = join(dataDir, "spaces.db");
  for (const path of [live, `${live}-wal`, `${live}-shm`]) {
    if (existsSync(path)) throw new Error(`${path} is there. Move the data folder's spaces.db, spaces.db-wal and spaces.db-shm aside first; restore never overwrites them.`);
  }
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const copying = `${live}.restoring`;
  copyFileSync(snapshot, copying);
  chmodSync(copying, 0o600);
  const fd = openSync(copying, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(copying, live);
  flushFolder(dataDir);
  const store = openStore(dataDir);
  try {
    const settled = settle(store, readLedger(backupDir));
    const check = store.integrityCheck();
    if (check.join() !== "ok") throw new Error(`The restored database failed SQLite's integrity check: ${check.slice(0, 3).join("; ")}`);
    return settled;
  } finally {
    store.close();
  }
}

const xml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/**
 * A service definition that starts the server at boot and restarts it if it fails. Settings and the
 * admin token stay in `envFile`, which Node reads with `--env-file`, so the unit holds no secret.
 * It's printed for the operator to install; nothing here writes it.
 */
export function serviceUnit(kind: "launchd" | "systemd", envFile: string, node = process.execPath): string {
  const folder = dirname(dirname(fileURLToPath(import.meta.url)));
  const args = [node, `--env-file=${envFile}`, "--import", "tsx", "src/main.ts"];
  if (kind === "systemd") {
    return `# Save as /etc/systemd/system/secondary-space.service, then: systemctl daemon-reload && systemctl enable --now secondary-space
# ${envFile} holds SECONDARY_SERVER_DATA, SECONDARY_ADMIN_TOKEN and SECONDARY_BACKUP_DIR (chmod 600). Add User= for the account that owns them.
[Unit]
Description=Secondary space server
After=network-online.target
Wants=network-online.target

[Service]
WorkingDirectory=${folder}
ExecStart=${args.join(" ")}
Restart=on-failure
RestartSec=5
TimeoutStopSec=15
UMask=0077

[Install]
WantedBy=multi-user.target
`;
  }
  const logs = join(homedir(), "Library", "Logs", "secondary-space.log");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!-- Save as ~/Library/LaunchAgents/so.secondary.space.plist, then: launchctl load ~/Library/LaunchAgents/so.secondary.space.plist -->
<!-- ${xml(envFile)} holds SECONDARY_SERVER_DATA, SECONDARY_ADMIN_TOKEN and SECONDARY_BACKUP_DIR (chmod 600). -->
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>so.secondary.space</string>
  <key>ProgramArguments</key>
  <array>
${args.map((arg) => `    <string>${xml(arg)}</string>`).join("\n")}
  </array>
  <key>WorkingDirectory</key><string>${xml(folder)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>StandardOutPath</key><string>${xml(logs)}</string>
  <key>StandardErrorPath</key><string>${xml(logs)}</string>
</dict>
</plist>
`;
}
