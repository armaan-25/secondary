// `secondary serve`: the Node space server on this machine. The CLI doesn't import the server: it
// runs this checkout's apps/server/src/main.ts as a child process, the same way the server is
// deployed, and talks to it only over HTTP. So the server stays the only writer of its database, the
// CLI bundle carries none of the server's dependencies, and neither package depends on the other.
// The first run makes the admin secret, then sets up the owner through the admin routes.
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { SpaceError, type SpaceTarget, spaceRequest } from "./space-client";

export const DEFAULT_PORT = 41730;
const SECRET_FILE = "admin-token";
const OWNER_FILE = "owner.json";

/** SECONDARY_SERVER_DATA, or the XDG data folder: $XDG_DATA_HOME/secondary-server or ~/.local/share/secondary-server. */
export function serverDataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SECONDARY_SERVER_DATA?.trim()) return env.SECONDARY_SERVER_DATA.trim();
  return join(env.XDG_DATA_HOME?.trim() || join(env.HOME?.trim() || homedir(), ".local", "share"), "secondary-server");
}

const missing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";

/** The admin secret in the data folder, made on the first run with mode 0600. Only the server and this file ever hold it. */
export async function adminSecret(dataDir: string): Promise<{ secret: string; created: boolean }> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const path = join(dataDir, SECRET_FILE);
  const read = async () => {
    const secret = (await readFile(path, "utf8")).trim();
    if (secret.length < 24) throw new SpaceError(`${path} doesn't hold an admin secret. Remove it to make a new one.`, 0, "bad_secret");
    return secret;
  };
  try {
    return { secret: await read(), created: false };
  } catch (error) {
    if (!missing(error)) throw error;
  }
  const secret = randomBytes(32).toString("base64url");
  try {
    await writeFile(path, `${secret}\n`, { mode: 0o600, flag: "wx" });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") return { secret: await read(), created: false };
    throw error;
  }
  return { secret, created: true };
}

/** The server's entry in this checkout, found by walking up from this file: src/ when run with tsx, dist/ when built. */
export function serverEntry(from = dirname(fileURLToPath(import.meta.url))): { main: string; cwd: string } {
  for (let dir = from; ; dir = dirname(dir)) {
    const cwd = join(dir, "apps", "server");
    const main = join(cwd, "src", "main.ts");
    if (existsSync(main)) return { main, cwd };
    if (dirname(dir) === dir) throw new SpaceError("secondary serve runs the space server from the Secondary checkout this CLI was built in, and apps/server isn't there.", 0, "no_server_code");
  }
}

/**
 * Starts the server and resolves with its URL once it listens. Its output is passed through. HOST is
 * set to loopback, so a HOST variable a shell exported never exposes it without TLS. Its stdin is a
 * pipe from this process and it runs with --exit-with-parent, so it stops when this process ends,
 * even when this process is killed and can't stop it.
 */
export function startServer(input: { dataDir: string; secret: string; port: number; semantic?: "on" | "off"; entry?: { main: string; cwd: string }; say: (line: string) => void }): { child: ChildProcess; url: Promise<string> } {
  const entry = input.entry ?? serverEntry();
  if (!existsSync(join(entry.cwd, "node_modules", "tsx"))) {
    throw new SpaceError(`The space server's packages aren't installed. In ${dirname(dirname(entry.cwd))}, run: pnpm install --frozen-lockfile --filter "@secondary/cli..." --filter "@secondary/server..."`, 0, "no_server_code");
  }
  const child = spawn(process.execPath, ["--import", "tsx", entry.main, "serve", "--exit-with-parent"], {
    cwd: entry.cwd,
    env: { ...process.env, SECONDARY_SERVER_DATA: input.dataDir, SECONDARY_ADMIN_TOKEN: input.secret, PORT: String(input.port), HOST: "127.0.0.1",
      SECONDARY_SPACE_SEMANTIC: input.semantic ?? process.env.SECONDARY_SPACE_SEMANTIC },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const url = new Promise<string>((resolve, reject) => {
    const lines = createInterface({ input: child.stdout ?? process.stdin });
    let found = false;
    lines.on("line", (line) => {
      input.say(line);
      const match = /listening on (https?:\/\/\S+)/.exec(line);
      if (match?.[1] && !found) {
        found = true;
        resolve(match[1]);
      }
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (!found) reject(new SpaceError(`The space server stopped before it listened (exit ${code ?? "signal"}).`, 0, "server_exited"));
    });
  });
  return { child, url };
}

/** A person's id from their name: lowercase letters, digits and dashes, as the server's ids are. */
export function personId(name: string): string {
  const id = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  if (!id) throw new SpaceError(`"${name}" has no letters or digits to make an id from.`, 0, "invalid");
  return id;
}

const OwnerSchema = z.object({ person: z.string(), name: z.string(), space: z.string(), at: z.string(),
  port: z.number().int().min(1).max(65535).optional(), semantic: z.enum(["on", "off"]).optional() });
export type Owner = z.output<typeof OwnerSchema>;

export async function readOwner(dataDir: string): Promise<Owner | null> {
  try {
    return OwnerSchema.parse(JSON.parse(await readFile(join(dataDir, OWNER_FILE), "utf8")));
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

const Issued = z.object({ id: z.string(), token: z.string() });

// A new Worker can serve /health before its admin routes reach every edge.
async function ensureRecord(admin: SpaceTarget, route: "admin/spaces" | "admin/people", record: Record<string, string>) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await spaceRequest(admin, "POST", route, record);
    } catch (error) {
      if (attempt >= 4 || !(error instanceof SpaceError) || error.status !== 404 || error.code !== "bad_response") throw error;
      await delay(500 * 2 ** attempt);
    }
  }
}

/** Bootstrap the person through the same HTTP boundary as every other client. */
export async function createOwner(admin: SpaceTarget, input: { name: string; space: string }) {
  const person = personId(input.name);
  await ensureRecord(admin, "admin/spaces", { name: input.space });
  await ensureRecord(admin, "admin/people", { id: person, name: input.name });
  const token = Issued.parse(await spaceRequest(admin, "POST", "admin/tokens", { person, spaces: [input.space], owner: true })).token;
  return { owner: { person, name: input.name, space: input.space, at: new Date().toISOString() }, token };
}

export async function saveOwner(dataDir: string, owner: Owner) {
  const path = join(dataDir, OWNER_FILE);
  const temp = path + "." + randomBytes(8).toString("hex");
  try {
    await writeFile(temp, `${JSON.stringify(owner, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await rename(temp, path);
  } finally { await rm(temp, { force: true }); }
}

/**
 * Sets up the owner through the admin routes: the first space, the person, their owner token and a
 * token for their claude-code agent. Each step is safe to repeat, so a run that stopped halfway is
 * finished by the next one. owner.json is written last and marks it done.
 */
export async function setupOwner(admin: SpaceTarget, dataDir: string, input: { name: string; space: string; agent: string }): Promise<{ owner: Owner; token: string; agentToken: string }> {
  const { owner, token } = await createOwner(admin, input);
  const agentToken = Issued.parse(await spaceRequest(admin, "POST", "admin/tokens", { person: owner.person, spaces: [input.space], agent: input.agent })).token;
  await saveOwner(dataDir, owner);
  return { owner, token, agentToken };
}
