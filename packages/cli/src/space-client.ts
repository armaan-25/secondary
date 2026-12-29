// The CLI's only way to the space server. It connects to the one URL the person configured, over
// HTTPS, or plain HTTP on this machine's loopback for tests and demos. Nothing else in the CLI
// reaches the network.
import { z } from "zod";
import { shellWord } from "./config";
import { clean } from "./render/cards";

export class SpaceError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly detail?: unknown,
  ) {
    super(message);
    this.name = "SpaceError";
  }
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** The server URL, if it's one the CLI may connect to. */
export function serverUrl(raw: string | undefined): URL {
  if (!raw?.trim()) throw new SpaceError("Run `secondary join` with an invite, or set SECONDARY_SPACE_URL to your space server, such as https://spaces.example.com.", 0, "no_server");
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new SpaceError(`SECONDARY_SPACE_URL isn't a URL: ${raw}`, 0, "bad_server");
  }
  if (url.username || url.password) throw new SpaceError("Put the token in SECONDARY_SPACE_TOKEN, not in the URL.", 0, "bad_server");
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && LOOPBACK.has(url.hostname)) return url;
  throw new SpaceError("The space server must use https. Plain http is allowed only on this machine (127.0.0.1 or localhost).", 0, "bad_server");
}

/** `timeoutMs` bounds each request; 15 seconds unless set. An empty token sends no Authorization header, as `join` needs. */
export type SpaceTarget = { url: URL; token: string; timeoutMs?: number };

export function spaceTarget(env: NodeJS.ProcessEnv, tokenVariable: "SECONDARY_SPACE_TOKEN" | "SECONDARY_SPACE_ADMIN_TOKEN" = "SECONDARY_SPACE_TOKEN"): SpaceTarget {
  const url = serverUrl(env.SECONDARY_SPACE_URL);
  const token = env[tokenVariable]?.trim();
  if (!token) throw new SpaceError(`Set ${tokenVariable} to your token for the space server.`, 0, "no_token");
  return { url, token };
}

export function endpoint(target: SpaceTarget, path: string): URL {
  const base = target.url.href.endsWith("/") ? target.url.href : `${target.url.href}/`;
  return new URL(path.replace(/^\//, ""), base);
}

/** A failed or timed-out fetch, whether the headers or the body were cut off. */
function unreached(target: SpaceTarget, method: string, error: unknown): SpaceError {
  if (error instanceof Error && error.name === "TimeoutError") {
    return new SpaceError(`The space server at ${target.url.origin} didn't answer within ${Math.round((target.timeoutMs ?? 15_000) / 1000)} seconds. ${method === "GET" ? "" : "The change may have been saved; sending it again is safe."}`.trim(), 0, "timeout");
  }
  return new SpaceError(`Couldn't reach the space server at ${target.url.origin}: ${error instanceof Error ? error.message : String(error)}`, 0, "connection");
}

export async function spaceRequest(target: SpaceTarget, method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<unknown> {
  let response: Response;
  let text: string;
  try {
    response = await fetch(endpoint(target, path), {
      method,
      headers: { ...(target.token ? { authorization: `Bearer ${target.token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "error",
      signal: AbortSignal.timeout(target.timeoutMs ?? 15_000),
    });
    text = await response.text();
  } catch (error) {
    throw unreached(target, method, error);
  }
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    throw new SpaceError(`The space server answered ${response.status} with something that isn't JSON.`, response.status, "bad_response");
  }
  if (response.ok) return parsed;
  const failure = typeof parsed === "object" && parsed !== null ? (parsed as { code?: unknown; message?: unknown; detail?: unknown }) : {};
  const code = typeof failure.code === "string" ? failure.code : "error";
  throw new SpaceError(`${code}: ${typeof failure.message === "string" ? clean(failure.message) : `the server answered ${response.status}`}`, response.status, code, failure.detail);
}

/** The most text a source holds, as the server keeps it. */
export const MAX_TEXT = 32_000;

/** A server URL without a trailing slash, as an invite and a binding show it. */
export const serverBase = (url: URL) => `${url.origin}${url.pathname.replace(/\/+$/, "")}`;

const InvitedSchema = z.object({ code: z.string().regex(/^inv_[A-Za-z0-9_-]+$/), expiresAt: z.string() });

/**
 * Both commands redeem the same one-time code. Only the installer receives it, never Git.
 */
export async function createInvite(target: SpaceTarget, person: { id: string; name: string }, spaces: string[]) {
  const invited = InvitedSchema.parse(await spaceRequest(target, "POST", "v1/invites", { person, spaces }));
  const raw = `${serverBase(target.url)}#${invited.code}`;
  const arg = /^[\w./:#-]+$/.test(raw) ? raw : shellWord(raw);
  const dir = "$HOME/.local/share/secondary-client";
  return {
    join: `secondary join ${arg}`,
    install: `git clone --depth 1 https://github.com/armaan-25/secondary.git "${dir}" && "${dir}/scripts/install-cli.sh" --join ${arg}`,
    local: LOOPBACK.has(target.url.hostname),
    expiresAt: invited.expiresAt,
  };
}

/** After a withdrawal on a host that keeps its own history, such as Cloudflare: what it keeps, which Secondary can't clear. */
export const hostKeeps = (retained: string) => `No one can read it any more. The host keeps a copy Secondary can't clear (${retained}).`;
