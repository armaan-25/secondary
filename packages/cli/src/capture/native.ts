import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { LocalEventSchema, type LocalEvent } from "@secondary/knowledge";
import type { PrivateRequest, Scope } from "../producer";
import type { LocalRoute } from "./store";

export type Reader = (scope: Scope) => Promise<LocalEvent[]>;

export function nativeScope(route: LocalRoute, activeSince: string): Scope {
  const { channel, account, conversation, handles } = route;
  const [peer, extra] = Object.keys(handles);
  if (!peer || extra || handles[peer] === route.self) throw Error("Bind exactly one other person with --handle.");
  if (channel === "slack") {
    if (!/^T[A-Z0-9]+:[UW][A-Z0-9]+$/.test(account) || !/^D[A-Z0-9]+$/.test(conversation) ||
        !/^[UW][A-Z0-9]+$/.test(peer) || account.endsWith(":" + peer)) {
      throw Error("Use a Slack user account T…:U…, a DM ID D… and the other person's user ID U….");
    }
  } else if (channel === "gmail") {
    if (![account, peer].every(address => z.email().safeParse(address).success && address === address.toLowerCase()) ||
        account === peer || !/^[a-zA-Z0-9_-]{1,128}$/.test(conversation)) {
      throw Error("Use two distinct lowercase addresses and a Gmail API thread ID.");
    }
  } else throw Error("Native pulls support --channel slack or --channel gmail.");
  const since = Math.max(Date.parse(route.startAt), Date.parse(activeSince));
  if (!Number.isFinite(since)) throw Error("No valid consent time.");
  return { channel, account, conversation, peer, since };
}

function credentialKeys(channel: Scope["channel"], env: NodeJS.ProcessEnv) {
  return channel === "slack" ? ["SECONDARY_SLACK_USER_TOKEN"] :
    env.SECONDARY_GMAIL_REFRESH_TOKEN ? ["SECONDARY_GMAIL_REFRESH_TOKEN", "SECONDARY_GMAIL_CLIENT_ID", "SECONDARY_GMAIL_CLIENT_SECRET"] :
    ["SECONDARY_GMAIL_ACCESS_TOKEN"];
}

export function configuredProviders(env: NodeJS.ProcessEnv) {
  const present = (channel: Scope["channel"]) => credentialKeys(channel, env).every(key => !!env[key]?.trim());
  return { Slack: present("slack"), Gmail: present("gmail") };
}

export function credentials(channel: Scope["channel"]) {
  const env: NodeJS.ProcessEnv = {};
  for (const key of credentialKeys(channel, process.env)) {
    const value = process.env[key]?.trim();
    if (!value) throw Error(`Set ${key} in the reader's environment before pulling. See the native capture instructions in README.md.`);
    env[key] = value;
  }
  return env;
}

const errors = {
  not_channel: "Select a Slack channel you belong to. Direct messages use space route pull.",
  participants_changed: "Unexpected conversation or participants. Check the mapping and create a new route.",
  wrong_account: "This credential belongs to a different account. Check --account.",
  too_large: "This conversation exceeds the pull limits. Create a new route for future messages.",
  incomplete_page: "Slack returned incomplete history. No messages were queued.",
  rate_limited: "The provider rate limited this pull. Wait before retrying.",
  provider_failed: "Could not read this conversation. Check the provider, credentials, read scopes and conversation ID.",
};
export class ReaderError extends Error {
  constructor(readonly code: keyof typeof errors) {
    super(errors[code]);
  }
}

const errorsKeys = Object.keys(errors) as (keyof typeof errors)[];

async function runReader(scope: Scope | PrivateRequest) {
  const env = credentials(scope.channel);
  const file = fileURLToPath(new URL("./producer.js", import.meta.url));
  const result = await new Promise<unknown>((resolve, reject) => {
    const child = execFile(process.execPath, [file], { env, timeout: 90_000, maxBuffer: 12 * 1024 * 1024 }, (error, stdout) => {
      if (error) return reject(new ReaderError("provider_failed"));
      try { resolve(JSON.parse(stdout)); } catch { reject(new ReaderError("provider_failed")); }
    });
    child.stdin!.on("error", () => reject(new ReaderError("provider_failed")));
    child.stdin!.end(JSON.stringify(scope));
  });
  const failure = z.object({ error: z.enum(errorsKeys) }).safeParse(result);
  if (failure.success) throw new ReaderError(failure.data.error);
  return result;
}

export const readNative: Reader = async scope => {
  const batch = z.object({ events: z.array(LocalEventSchema).max(500) }).safeParse(await runReader(scope));
  if (!batch.success) throw new ReaderError("provider_failed");
  return batch.data.events;
};

export async function readPrivate(scope: PrivateRequest) {
  const result = z.object({
    account: z.string().optional(),
    channels: z.array(z.string().regex(/^[CG][A-Z0-9]+$/)).optional(),
    ids: z.array(z.string()).optional(),
    items: z.array(z.object({ id: z.string(), links: z.array(z.string()) })).default([]),
    threads: z.array(z.object({ id: z.string(), count: z.number(), latest: z.string().optional() })).default([]),
    next: z.string().optional(),
  }).safeParse(await runReader(scope));
  if (!result.success) throw new ReaderError("provider_failed");
  return result.data;
}

export function checkBatch(scope: Scope, events: readonly LocalEvent[]) {
  for (const event of events) {
    if (event.account !== scope.account || event.channel !== scope.channel || event.conversation !== scope.conversation ||
        Date.parse(event.at) < scope.since || ("handle" in event.sender && event.sender.handle !== scope.peer)) {
      throw new ReaderError("provider_failed");
    }
  }
}
