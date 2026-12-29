// `secondary serve --cloudflare`: deploys this checkout's apps/server Worker to the person's own
// Cloudflare account with wrangler, then sets up the owner through the admin routes, as local serve
// does. Wrangler is the `wrangler` on PATH, which is the one the person signed in with and keeps up
// to date, or else the copy pinned in apps/server's dependencies, run with this Node. Either way it
// builds the Worker from the checkout, so the CLI bundle carries none of the server's code.
// The admin secret reaches wrangler on stdin only, never as an argument and never in output.
import { spawn } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { configPath } from "./config";
import { adminSecret, type Owner, readOwner, serverEntry, setupOwner } from "./serve";
import { SpaceError, serverUrl, spaceRequest } from "./space-client";

/** Where the deploy keeps its admin secret and owner.json: a folder beside cli.json, mode 0700. */
export const cloudflareDir = (env: NodeJS.ProcessEnv = process.env) => join(dirname(configPath(env)), "cloudflare");

export type Wrangler = { command: string; args: string[]; cwd: string; config: string; shown: string };

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The wrangler to run and the config it deploys. On Windows only the pinned copy is used, as PATH holds `.cmd` shims Node won't spawn without a shell. */
export function findWrangler(env: NodeJS.ProcessEnv = process.env, entry = serverEntry()): Wrangler {
  const config = join(entry.cwd, "wrangler.jsonc");
  if (!existsSync(config)) throw new SpaceError(`secondary serve --cloudflare deploys ${config}, and it isn't there.`, 0, "no_server_code");
  if (process.platform !== "win32") {
    for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
      const command = join(dir, "wrangler");
      if (executable(command)) return { command, args: [], cwd: entry.cwd, config, shown: "wrangler" };
    }
  }
  const pinned = join(entry.cwd, "node_modules", "wrangler", "bin", "wrangler.js");
  if (!existsSync(pinned)) throw new SpaceError(`Wrangler isn't installed. Run \`pnpm install\` in the Secondary checkout, or install wrangler on your PATH.`, 0, "no_wrangler");
  return { command: process.execPath, args: [pinned], cwd: entry.cwd, config, shown: `"${process.execPath}" "${pinned}"` };
}

/** Runs wrangler with metrics off. stdout is captured or passed through; stderr always passes through. */
function runWrangler(wrangler: Wrangler, args: string[], options: { env: NodeJS.ProcessEnv; stdin?: string; capture?: boolean }): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(wrangler.command, [...wrangler.args, ...args], {
      cwd: wrangler.cwd,
      env: { ...options.env, WRANGLER_SEND_METRICS: "false" },
      stdio: [options.stdin === undefined ? "ignore" : "pipe", options.capture ? "pipe" : "inherit", "inherit"],
    });
    let stdout = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.once("error", (error) => reject(new SpaceError(`Couldn't run wrangler (${wrangler.shown}): ${error.message}`, 0, "no_wrangler")));
    child.once("close", (code) => resolve({ code: code ?? 1, stdout }));
    if (options.stdin !== undefined) child.stdin?.end(options.stdin);
  });
}

const WhoAmI = z.object({ loggedIn: z.literal(true) });

/** `wrangler whoami --json` exits non-zero when no one is signed in. */
export async function signedIn(wrangler: Wrangler, env: NodeJS.ProcessEnv): Promise<boolean> {
  const { code, stdout } = await runWrangler(wrangler, ["whoami", "--json"], { env, capture: true });
  if (code !== 0) return false;
  try {
    return WhoAmI.safeParse(JSON.parse(stdout)).success;
  } catch {
    return false;
  }
}

const DeployEntry = z.object({ type: z.literal("deploy"), targets: z.array(z.string()) });

/** The deployed URL from the entries wrangler writes to WRANGLER_OUTPUT_FILE_PATH: the workers.dev one first, else the first URL the CLI may reach. */
export function deployedUrl(output: string): URL | null {
  const targets = output
    .split("\n")
    .filter((line) => line.trim())
    .flatMap((line) => {
      try {
        const entry = DeployEntry.safeParse(JSON.parse(line));
        return entry.success ? entry.data.targets : [];
      } catch {
        return [];
      }
    });
  const reachable = targets.flatMap((target) => {
    try {
      return [serverUrl(target)];
    } catch {
      return [];
    }
  });
  return reachable.find((url) => url.hostname.endsWith(".workers.dev")) ?? reachable[0] ?? null;
}

async function deploy(wrangler: Wrangler, env: NodeJS.ProcessEnv, semanticSpaces?: string): Promise<URL> {
  const dir = await mkdtemp(join(tmpdir(), "secondary-deploy-"));
  const outputFile = join(dir, "output.ndjson");
  try {
    let config = wrangler.config;
    if (semanticSpaces) {
      const file = await readFile(config, "utf8");
      const worker = JSON.parse(file.replace(/^\s*\/\/.*$/gm, ""));
      config = join(dir, "wrangler.json");
      await writeFile(config, JSON.stringify({
        ...worker, main: resolve(wrangler.cwd, worker.main), ai: { binding: "AI" },
        vars: { ...worker.vars, SECONDARY_AI_SPACES: semanticSpaces },
      }), { mode: 0o600 });
    }
    const { code } = await runWrangler(wrangler, ["deploy", "--config", config], { env: { ...env, WRANGLER_OUTPUT_FILE_PATH: outputFile } });
    if (code !== 0) throw new SpaceError(`wrangler deploy failed (exit ${code}). Its output is above. Nothing was set up; run this again once it's fixed.`, 0, "deploy_failed");
    const url = deployedUrl(await readFile(outputFile, "utf8").catch(() => ""));
    if (!url) throw new SpaceError("wrangler deploy finished but reported no workers.dev URL. Turn on the workers.dev route for secondary-spaces in the Cloudflare dashboard, then run this again.", 0, "no_url");
    return url;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const Health = z.object({ ok: z.literal(true) });

/** A new workers.dev name can take a while to resolve, so the Worker gets until `waitMs` to answer /health. */
async function ready(url: URL, waitMs: number): Promise<void> {
  const until = Date.now() + waitMs;
  let reason = "it didn't answer";
  do {
    try {
      if (Health.safeParse(await spaceRequest({ url, token: "", timeoutMs: 10_000 }, "GET", "health")).success) return;
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
    await new Promise((done) => setTimeout(done, 1_000));
  } while (Date.now() < until);
  throw new SpaceError(`The Worker at ${url.origin} isn't ready (${reason}). Run this again in a minute; it keeps what's set up.`, 0, "not_ready");
}

export type Deployed = { url: URL; owner: Owner; created: boolean; spaceConfig?: { token: string; agentToken: string } };

/**
 * Signs-in check, the secret, the deploy, then the owner. Each step is safe to repeat: the secret
 * is made once and put again, the deploy replaces the Worker and keeps its Durable Object's data,
 * and the owner is set up only while owner.json is missing.
 */
export async function deployToCloudflare(input: { name: string; space: string; agent: string; semanticSpaces?: string; env?: NodeJS.ProcessEnv; waitMs?: number; say: (line: string) => void }): Promise<Deployed> {
  const env = input.env ?? process.env;
  if (input.semanticSpaces) input.say(`Workers AI will process existing and future text and searches in ${input.semanticSpaces}. Paid Cloudflare accounts may incur charges.`);
  const wrangler = findWrangler(env);
  if (!(await signedIn(wrangler, env))) {
    throw new SpaceError(`Wrangler isn't signed in to Cloudflare. Run this, then run secondary serve --cloudflare again:\n  ${wrangler.shown} login`, 0, "not_signed_in");
  }
  const dir = cloudflareDir(env);
  const { secret, created } = await adminSecret(dir);
  input.say(created ? `Made an admin secret in ${dir}.` : `Using the admin secret in ${dir}.`);
  const put = await runWrangler(wrangler, ["secret", "put", "ADMIN_TOKEN", "--config", wrangler.config], { env, stdin: secret });
  if (put.code !== 0) throw new SpaceError(`wrangler secret put ADMIN_TOKEN failed (exit ${put.code}). Its output is above.`, 0, "secret_failed");
  const url = await deploy(wrangler, env, input.semanticSpaces);
  await ready(url, input.waitMs ?? 90_000);
  const known = await readOwner(dir);
  if (known) return { url, owner: known, created: false };
  const set = await setupOwner({ url, token: secret }, dir, { name: input.name, space: input.space, agent: input.agent });
  return { url, owner: set.owner, created: true, spaceConfig: { token: set.token, agentToken: set.agentToken } };
}
