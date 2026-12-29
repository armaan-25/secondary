// Starts the space server. SECONDARY_SERVER_DATA is where it keeps its database, and
// SECONDARY_ADMIN_TOKEN is the admin token. Only its hash is kept in memory. With
// SECONDARY_BACKUP_DIR it keeps the ledger of removals there, replays it before serving, and takes a
// snapshot at start and every hour (the newest SECONDARY_BACKUP_KEEP, 24 unless set). Away from
// loopback it serves HTTPS with SECONDARY_TLS_CERT and SECONDARY_TLS_KEY, or plain HTTP only when
// SECONDARY_BEHIND_TLS_PROXY=1 says a TLS proxy is in front.
// `restore <snapshot>|--latest` puts a snapshot back; `service launchd|systemd <env-file>` prints a unit.
// `serve --exit-with-parent` stops the server when its stdin ends, so one started by another process
// with a pipe on its stdin stops when that process does, even if it was killed.
import { readFileSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { isAbsolute, join } from "node:path";
import { serve } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context } from "hono";
import manifest from "../package.json" with { type: "json" };
import { hashToken } from "./access";
import { createApp } from "./api";
import { backupNow, beforeUpgrade, ledgerWriter, readLedger, restore, serviceUnit, settle, snapshots } from "./ops";
import { projects } from "./projects";
import { olderFiles, openStore, retryErasing } from "./sqlite-node";
import type { Store } from "./store";

const env = process.env;
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);
const HOUR = 3_600_000;
const ERASING_RETRY = 30_000;
const say = (line: string) => process.stdout.write(`${line}\n`);
const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function serviceCommand([kind, envFile]: string[]): void {
  if ((kind !== "launchd" && kind !== "systemd") || !envFile || !isAbsolute(envFile)) fail("Usage: service launchd|systemd /absolute/path/to/server.env");
  process.stdout.write(serviceUnit(kind, envFile));
}

function restoreCommand([which]: string[]): void {
  const dataDir = env.SECONDARY_SERVER_DATA;
  const backupDir = env.SECONDARY_BACKUP_DIR;
  if (!dataDir || !backupDir) fail("Set SECONDARY_SERVER_DATA to the data folder and SECONDARY_BACKUP_DIR to the folder with the snapshots and the ledger.");
  const newest = snapshots(backupDir).at(-1);
  const snapshot = which === "--latest" ? newest && join(backupDir, newest) : which;
  if (!snapshot) fail(`Usage: restore <snapshot file> | --latest. ${newest ? `The newest is ${join(backupDir, newest)}.` : `There are no snapshots in ${backupDir}.`}`);
  try {
    const { applied } = restore(snapshot, dataDir, backupDir);
    say(`Restored ${snapshot} into ${dataDir}. ${applied} removals from the ledger were applied again, every ledger line holds, and SQLite's integrity check passed.`);
  } catch (error) {
    fail(`Restore stopped: ${reason(error)}`);
  }
}

function open(dataDir: string, options: Parameters<typeof openStore>[1], recovery?: string): Store {
  try {
    return openStore(dataDir, options);
  } catch (error) {
    fail(`Not serving: ${reason(error)}${recovery ? " Recovery copy: " + recovery : ""}`);
  }
}

async function serveCommand(exitWithParent: boolean): Promise<void> {
  const dataDir = env.SECONDARY_SERVER_DATA;
  const adminToken = env.SECONDARY_ADMIN_TOKEN;
  if (!dataDir || !adminToken || adminToken.length < 24) fail("Set SECONDARY_SERVER_DATA to a folder and SECONDARY_ADMIN_TOKEN to a secret of at least 24 characters.");
  const port = Number(env.PORT ?? 41730);
  const hostname = env.HOST ?? "127.0.0.1";
  const cert = env.SECONDARY_TLS_CERT;
  const key = env.SECONDARY_TLS_KEY;
  if (Boolean(cert) !== Boolean(key)) fail("Set both SECONDARY_TLS_CERT and SECONDARY_TLS_KEY, or neither.");
  if (!LOOPBACK.has(hostname) && !cert && env.SECONDARY_BEHIND_TLS_PROXY !== "1") {
    fail(`HOST is ${hostname}, which other machines can reach, and tokens would cross the network in plain text. Set SECONDARY_TLS_CERT and SECONDARY_TLS_KEY, or serve behind a TLS proxy and set SECONDARY_BEHIND_TLS_PROXY=1.`);
  }
  const backupDir = env.SECONDARY_BACKUP_DIR;
  const keep = Number(env.SECONDARY_BACKUP_KEEP ?? 24);
  if (!Number.isInteger(keep) || keep < 1) fail("SECONDARY_BACKUP_KEEP is how many snapshots to keep, at least 1.");

  const older = olderFiles(dataDir);
  if (older.length) {
    process.stderr.write(`${older.join(" and ")} in the data folder were written by an older server, which kept spaces, people and tokens in JSON files. This server keeps them in spaces.db and doesn't read those files, so nothing in them is served. Move them out of ${dataDir} once you've kept what you need.\n`);
  }
  const rules = env.SECONDARY_SPACE_PROJECTS ? projects(env.SECONDARY_SPACE_PROJECTS) : undefined;
  const upgrade = await beforeUpgrade(dataDir, backupDir, keep).catch((error: unknown) =>
    fail(`Cannot check or back up the database in ${dataDir} before upgrade: ${reason(error)}`));
  const store = open(dataDir, {
    journal: backupDir ? ledgerWriter(backupDir) : undefined,
    modelDir: env.SECONDARY_SPACE_SEMANTIC === "off" ? undefined : env.SECONDARY_SPACE_MODEL_DIR,
    managedModel: env.SECONDARY_SPACE_SEMANTIC === "on",
    projects: rules,
  }, upgrade?.snapshot);
  try {
    if (backupDir) {
      const { applied } = settle(store, readLedger(backupDir));
      if (applied) say(`applied ${applied} removals from the ledger before serving`);
    }
    upgrade?.verify(store);
  } catch (error) {
    store.close();
    fail(`Not serving: ${reason(error)}`);
  }

  const backups: { last?: string; failing: boolean } = { failing: false };
  /** Backups run one after another, and shutting down waits for the one under way. */
  let running: Promise<void> = Promise.resolve();
  const takeBackup = () => {
    if (!backupDir) return;
    running = running.then(
      () => backupNow(store, backupDir, keep).then(() => {
        backups.last = new Date().toISOString();
        backups.failing = false;
      }),
    ).catch((error: unknown) => {
      backups.failing = true;
      process.stderr.write(`Backup failed, and will be tried again within the hour: ${reason(error)}\n`);
    });
  };

  /** The socket's own address. A forwarding header is never read: any client could write one. */
  const clientAddress = (c: Context) => getConnInfo(c).remote.address;
  const app = createApp(store, { adminHash: hashToken(adminToken), version: manifest.version, clientAddress, ...(backupDir ? { backups: () => backups } : {}) });
  const listening = (info: AddressInfo) => say(`space server listening on ${cert ? "https" : "http"}://${hostname}:${info.port}`);
  const server =
    cert && key
      ? serve({ fetch: app.fetch, port, hostname, createServer: createHttpsServer, serverOptions: { cert: readFileSync(cert), key: readFileSync(key) } }, listening)
      : serve({ fetch: app.fetch, port, hostname }, listening);
  if (upgrade && backupDir) backups.last = new Date().toISOString();
  else takeBackup();
  const timer = setInterval(takeBackup, HOUR);
  const stopErasing = retryErasing(store, ERASING_RETRY);

  /** Stops taking requests, lets open ones finish for up to 5 seconds, waits for a backup under way, then closes the database. */
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    stopErasing();
    server.close(() => {
      void running.then(() => {
        store.close();
        say("space server stopped");
        process.exit(0);
      });
    });
    if ("closeIdleConnections" in server) server.closeIdleConnections();
    setTimeout(() => {
      if ("closeAllConnections" in server) server.closeAllConnections();
    }, 5_000).unref();
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  if (exitWithParent) {
    process.stdin.once("end", stop);
    process.stdin.once("error", stop);
    process.stdin.resume();
  }
}

const EXIT_WITH_PARENT = "--exit-with-parent";
const args = process.argv.slice(2);
const exitWithParent = args.includes(EXIT_WITH_PARENT);
const [command = "serve", ...rest] = args.filter((arg) => arg !== EXIT_WITH_PARENT);
if (exitWithParent && command !== "serve") fail(`${EXIT_WITH_PARENT} goes only with serve.`);
if (command === "serve") await serveCommand(exitWithParent);
else if (command === "restore") restoreCommand(rest);
else if (command === "service") serviceCommand(rest);
else fail(`Unknown command ${command}. Use serve, restore or service.`);
