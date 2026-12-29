// The active server stays at the top level for existing space.json readers.
// Other servers retain separate credentials and bindings, including distinct URL prefixes.
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { configPath } from "./config";
import { serverBase, serverUrl, SpaceError, type SpaceTarget } from "./space-client";

/** An agent client's name, as used with `--agent`, such as claude-code or codex. */
export const CLIENT = /^[a-z0-9][a-z0-9-]{0,39}$/;

const SpaceConfigSchema = z.object({
  url: z.string().optional(),
  token: z.string().optional(),
  spaces: z.array(z.string()).default([]),
  agents: z.record(z.string().regex(CLIENT), z.string()).default({}),
  /** The `.secondary.json` files whose folder copy `sync` keeps, by absolute path. */
  copies: z.array(z.string()).default([]),
});
export type SpaceConfig = z.output<typeof SpaceConfigSchema>;

export function spaceConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(dirname(configPath(env)), "space.json");
}

const Injection = z.object({
  enabled: z.boolean().default(true),
  disabledAgents: z.array(z.string().regex(CLIENT)).default([]),
  disabledProjects: z.array(z.string()).default([]),
});
const FileSchema = SpaceConfigSchema.extend({ servers: z.record(z.string(), SpaceConfigSchema).default({}), injection: Injection.optional() });
const key = (url: URL) => url.href.replace(/\/+$/, "");

async function readFileConfig(env: NodeJS.ProcessEnv) {
  try {
    return FileSchema.parse(JSON.parse(await readFile(spaceConfigPath(env), "utf8")));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return FileSchema.parse({});
    throw error;
  }
}

export async function readSpaceConfig(env: NodeJS.ProcessEnv = process.env, login?: URL): Promise<SpaceConfig> {
  const { servers, injection: _injection, ...active } = await readFileConfig(env);
  const url = login ?? (env.SECONDARY_SPACE_URL ? serverUrl(env.SECONDARY_SPACE_URL) : undefined);
  if (!url || !active.url || key(serverUrl(active.url)) === key(url)) return active;
  const saved = servers[key(url)];
  if (saved) {
    checkSavedServer(saved, url);
    return saved;
  }
  return login ? SpaceConfigSchema.parse({}) : active;
}

/** Prompt opt-outs apply across server switches and never go in a project's shared binding. */
export async function injectionSettings(change?: { enabled: boolean; agent?: string; project?: string }, env: NodeJS.ProcessEnv = process.env) {
  const file = await readFileConfig(env);
  const settings = file.injection ?? Injection.parse({});
  if (!change) return settings;
  const update = (ids: string[], id: string) => change.enabled ? ids.filter(other => other !== id) : [...new Set([...ids, id])];
  if (change.agent) settings.disabledAgents = update(settings.disabledAgents, change.agent);
  else if (change.project) settings.disabledProjects = update(settings.disabledProjects, change.project);
  else settings.enabled = change.enabled;
  await saveFile(spaceConfigPath(env), { ...file, injection: settings });
  return settings;
}

export async function injectionEnabled(agent: string, binding?: string) {
  const settings = await injectionSettings();
  if (!settings.enabled || settings.disabledAgents.includes(agent)) return false;
  return !binding || !settings.disabledProjects.length || !settings.disabledProjects.includes(await realpath(dirname(binding)));
}

export async function savedServers(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const { url, servers } = await readFileConfig(env);
  return [url, ...Object.values(servers).map(server => server.url)].flatMap(raw => raw ? [serverBase(serverUrl(raw))] : []);
}

export async function selectServer(target: SpaceTarget, env: NodeJS.ProcessEnv = process.env) {
  if (env.SECONDARY_SPACE_URL || env.SECONDARY_SPACE_TOKEN) throw new Error("The environment selects the current server.");
  const profile = await readSpaceConfig(env, target.url);
  if (!profile.url || !profile.token || profile.token !== target.token) throw new Error("Saved login changed. Reload and try again.");
  checkSavedServer(profile, target.url);
  await writeSpaceConfig(profile, env);
}

export async function registerCopy(server: URL, binding: string, enabled: boolean, env: NodeJS.ProcessEnv = process.env) {
  const file = await readFileConfig(env);
  const profile = file.url && key(serverUrl(file.url)) === key(server) ? file : file.servers[key(server)];
  if (!profile) return;
  checkSavedServer(profile, server);
  if (enabled === profile.copies.includes(binding)) return;
  profile.copies = enabled ? [...profile.copies, binding] : profile.copies.filter(path => path !== binding);
  await saveFile(spaceConfigPath(env), file);
}

export async function writeSpaceConfig(config: z.input<typeof SpaceConfigSchema>, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const { servers, injection, ...previous } = await readFileConfig(env);
  const next = SpaceConfigSchema.parse(config);
  if (previous.url) servers[key(serverUrl(previous.url))] = previous;
  if (next.url) delete servers[key(serverUrl(next.url))];
  return saveFile(spaceConfigPath(env), { ...next, ...(Object.keys(servers).length ? { servers } : {}), injection });
}

/** Undo can run after a server switch or token rotation. Keep the active profile and newer tokens. */
export async function changeAgentToken(server: URL, agent: string, previous: string | undefined, next: string | undefined) {
  const file = await readFileConfig(process.env);
  const profile = file.url && key(serverUrl(file.url)) === key(server) ? file : file.servers[key(server)];
  if (!profile || profile.agents[agent] !== previous) {
    if (next) throw new Error("The saved login changed during setup. Run connect again.");
    return;
  }
  checkSavedServer(profile, server);
  if (next) profile.agents[agent] = next;
  else delete profile.agents[agent];
  await saveFile(spaceConfigPath(), file);
}

/** Written to a temporary file and renamed over the old one, so a crash never leaves half a file of tokens. */
async function saveFile(path: string, file: z.input<typeof FileSchema>): Promise<string> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await chmod(temp, 0o600);
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
  return path;
}

/** The spaces saved with the person's token, unless the token comes from the environment and so may be someone else's. */
export async function savedSpaces(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  return env.SECONDARY_SPACE_TOKEN?.trim() ? [] : (await readSpaceConfig(env)).spaces;
}

export function checkSavedServer(saved: SpaceConfig, url: URL): void {
  if (saved.url && serverUrl(saved.url).href.replace(/\/+$/, "") !== url.href.replace(/\/+$/, "")) {
    throw new SpaceError("The saved login belongs to another server. Use a separate SECONDARY_CONFIG directory.", 0, "other_server");
  }
}

/**
 * Where to send a person's requests: SECONDARY_SPACE_URL and SECONDARY_SPACE_TOKEN if set, or what
 * `space login` saved. With `as`, the saved token of that agent client, and only that: an agent's
 * hook never borrows the person's token from the environment.
 */
export async function savedTarget(env: NodeJS.ProcessEnv, as?: string): Promise<SpaceTarget> {
  const saved = await readSpaceConfig(env);
  const url = serverUrl(env.SECONDARY_SPACE_URL ?? saved.url);
  if (as !== undefined || !env.SECONDARY_SPACE_TOKEN?.trim()) checkSavedServer(saved, url);
  if (as !== undefined) {
    const token = saved.agents[as];
    if (!token) throw new SpaceError(`No token saved for ${as}. Run \`secondary join\` with an invite and \`--agent ${as}\`.`, 0, "no_token");
    return { url, token };
  }
  const token = (env.SECONDARY_SPACE_TOKEN ?? saved.token)?.trim();
  if (!token) throw new SpaceError("Run `secondary join` with an invite, or set SECONDARY_SPACE_TOKEN.", 0, "no_token");
  return { url, token };
}
