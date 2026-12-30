// Standalone reader. No space credentials, capture database or arbitrary URLs.
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { LocalEvent } from "@secondary/knowledge";
import { extractLinks } from "./capture/extract";

export type Scope = {
  channel: "slack" | "gmail";
  account: string;
  conversation: string;
  peer: string;
  since: number;
  seen?: string[];
};

export type PrivateRequest = Pick<Scope, "channel" | "account" | "conversation"> & {
  private: true;
  identify?: boolean;
  since?: number;
  cursor?: string;
  root?: string;
  ids?: string[];
};

const MAX_MESSAGES = 500;
const MAX_BYTES = 8 * 1024 * 1024;
type Request = (url: URL, init?: RequestInit) => Promise<unknown>;

function transport(fetcher: typeof fetch): Request {
  let remaining = MAX_BYTES;
  return async (url, init) => {
    const response = await fetcher(url, { ...init, redirect: "error", signal: AbortSignal.timeout(15_000) });
    if (response.status === 429) throw Error("rate_limited");
    if (!response.ok || !response.body) throw Error("provider_failed");
    const chunks: Uint8Array[] = [];
    for await (const chunk of response.body) {
      remaining -= chunk.length;
      if (remaining < 0) throw Error("too_large");
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  };
}

function event(scope: Scope, id: string, self: boolean, at: number, text: string): LocalEvent {
  const { channel, account, conversation, peer } = scope;
  return { v: 1, channel, account, conversation, id, sender: self ? { self: true } : { handle: peer },
    at: new Date(at).toISOString(), text, links: extractLinks(text).map(link => link.url), revision: 0 };
}

const timestamp = z.string().regex(/^\d{1,10}\.\d{6}$/);
const SlackMessage = z.object({
  ts: timestamp, thread_ts: timestamp.optional(), edited: z.object({ ts: timestamp }).optional(),
  user: z.string().optional(), bot_id: z.string().optional(), app_id: z.string().optional(),
  text: z.string().optional(), subtype: z.string().optional(), reply_count: z.number().optional(), latest_reply: timestamp.optional(),
});
const SlackPage = z.object({
  messages: z.array(SlackMessage), has_more: z.boolean().optional(),
  response_metadata: z.object({ next_cursor: z.string().optional() }).optional(),
});
const micros = (ts: string) => Number(ts.replace(".", ""));

async function slackApi(scope: Scope | PrivateRequest, token: string, request: Request) {
  if (!token || token.startsWith("xoxb-")) throw Error("wrong_account");
  const channel = scope.conversation;
  const api = async (method: string, params: Record<string, string> = {}) => {
    const url = new URL(`https://slack.com/api/${method}`);
    url.search = new URLSearchParams(params).toString();
    const result = await request(url, { method: method === "auth.test" ? "POST" : "GET", headers: { authorization: `Bearer ${token}` } });
    if (!z.object({ ok: z.literal(true) }).safeParse(result).success) throw Error("provider_failed");
    return result;
  };
  const me = z.object({ team_id: z.string(), user_id: z.string(), bot_id: z.string().optional() }).parse(await api("auth.test"));
  const account = `${me.team_id}:${me.user_id}`;
  if (me.bot_id) throw Error("wrong_account");
  if ("private" in scope && scope.identify) return { api, me, account };
  if (account !== scope.account) throw Error("wrong_account");
  if ("private" in scope && channel === "joined") return { api, me, account };
  const dm = z.object({ channel: z.object({ id: z.string(), is_im: z.boolean().optional(), user: z.string().optional(),
    is_member: z.boolean().optional(), is_mpim: z.boolean().optional(), is_channel: z.boolean().optional(), is_group: z.boolean().optional() }) })
    .parse(await api("conversations.info", { channel })).channel;
  if (dm.id !== channel) throw Error("participants_changed");
  if ("private" in scope) {
    if (!dm.is_member || dm.is_im || dm.is_mpim || !(dm.is_channel || dm.is_group)) throw Error("not_channel");
  } else if (!dm.is_im || dm.user !== scope.peer || dm.user === me.user_id) throw Error("participants_changed");
  return { api, me, account };
}

function slackText(text = "") {
  return text.replace(/<(https?:\/\/[^|>]+)(?:\|[^>]*)?>/g, "$1")
    .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

async function slack(scope: Scope, token: string, request: Request) {
  const { api, me } = await slackApi(scope, token, request);
  const channel = scope.conversation;
  const messages = new Map<string, z.infer<typeof SlackMessage>>();
  const oldest = (scope.since / 1000).toFixed(3);
  let pages = 0;
  async function collect(root?: string) {
    let cursor = "";
    do {
      if (++pages > 64) throw Error("too_large");
      const params = { channel, oldest, inclusive: "true", limit: "100", ...(cursor && { cursor }) };
      const page = SlackPage.parse(await (root ? api("conversations.replies", { ...params, ts: root }) : api("conversations.history", params)));
      for (const message of page.messages) {
        if (micros(message.ts) < scope.since * 1000) continue;
        if (root && message.ts !== root && message.thread_ts !== root) throw Error("provider_failed");
        messages.set(message.ts, message);
        if (messages.size > MAX_MESSAGES) throw Error("too_large");
      }
      cursor = page.response_metadata?.next_cursor ?? "";
      if (page.has_more && !cursor) throw Error("incomplete_page");
    } while (cursor);
  }
  await collect();
  for (const m of [...messages.values()]) {
    if (m.reply_count && (!m.thread_ts || m.ts === m.thread_ts)) await collect(m.ts);
  }
  const events: LocalEvent[] = [];
  for (const m of [...messages.values()].sort((a, b) => micros(a.ts) - micros(b.ts))) {
    if (m.bot_id || m.app_id || m.subtype || !m.user) continue;
    if (![me.user_id, scope.peer].includes(m.user)) throw Error("participants_changed");
    const text = slackText(m.text);
    const row = event(scope, m.ts, m.user === me.user_id, Math.floor(micros(m.ts) / 1000), text);
    if (m.thread_ts && m.thread_ts !== m.ts) row.replyTo = row.thread = m.thread_ts;
    if (m.edited) row.revision = micros(m.edited.ts);
    events.push(row);
  }
  return events;
}

const Header = z.object({ name: z.string(), value: z.string() });
const Mail = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]+$/), threadId: z.string(), internalDate: z.string().regex(/^\d+$/),
  labelIds: z.array(z.string()).default([]), payload: z.looseObject({ headers: z.array(Header) }),
});
type Mail = z.infer<typeof Mail>;
const headers = (m: Mail, name: string) => m.payload.headers.filter(h => h.name.toLowerCase() === name).map(h => h.value.trim());
function mailbox(value: string) {
  const match = /^(?:[^<>,;@]*<([^<>,;@\s]+@[^<>,;@\s]+)>|([^<>,;@\s]+@[^<>,;@\s]+))$/.exec(value);
  return (match?.[1] ?? match?.[2])?.toLowerCase();
}

function sender(scope: Scope, mail: Mail) {
  const from = headers(mail, "from").map(mailbox);
  const to = headers(mail, "to").map(mailbox);
  const self = from[0] === scope.account;
  if (from.length !== 1 || to.length !== 1 || from[0] !== (self ? scope.account : scope.peer) ||
      to[0] !== (self ? scope.peer : scope.account) || ["cc", "bcc", "list-id", "list-post", "resent-from", "resent-to"].some(k => headers(mail, k).length) ||
      ["reply-to", "sender"].some(k => headers(mail, k).some(value => mailbox(value) !== from[0]))) throw Error("participants_changed");
  return self;
}

const Part = z.object({
  mimeType: z.string(), filename: z.string().optional(), headers: z.array(Header).default([]),
  body: z.object({ data: z.string().optional(), attachmentId: z.string().optional() }).optional(),
  parts: z.array(z.unknown()).default([]),
});
function plainText(raw: unknown, depth = 0, allowHtml = false): string | undefined {
  if (depth > 12) throw Error("too_large");
  const part = Part.parse(raw);
  if (part.filename || part.body?.attachmentId || part.headers.some(h => /^content-disposition$/i.test(h.name) && /^\s*attachment/i.test(h.value))) return;
  if (part.mimeType === "text/plain" && part.body?.data) {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(part.body.data, "base64url"));
    return text.split(/^\s*(?:>|On .+ wrote:\s*$|-{2,}\s*(?:Original Message|Forwarded message)|--\s*$)/im, 1)[0]!.trim();
  }
  if (allowHtml && part.mimeType === "text/html" && part.body?.data) {
    const html = Buffer.from(part.body.data, "base64url").toString("utf8");
    return Array.from(html.matchAll(/<a\s[^>]*?\bhref\s*=\s*["'](https?:\/\/[^"'<>\s]+)["']/gi),
      match => match[1]!.replaceAll("&amp;", "&")).join("\n");
  }
  if (part.mimeType.startsWith("multipart/")) {
    for (const child of part.parts) {
      const text = plainText(child, depth + 1, allowHtml);
      if (text !== undefined) return text;
    }
  }
}

async function gmailApi(scope: Scope | PrivateRequest, env: NodeJS.ProcessEnv, request: Request) {
  let token = env.SECONDARY_GMAIL_ACCESS_TOKEN;
  if (env.SECONDARY_GMAIL_REFRESH_TOKEN) {
    const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: env.SECONDARY_GMAIL_REFRESH_TOKEN,
      client_id: env.SECONDARY_GMAIL_CLIENT_ID!, client_secret: env.SECONDARY_GMAIL_CLIENT_SECRET! });
    const result = await request(new URL("https://oauth2.googleapis.com/token"), { method: "POST", body });
    token = z.object({ access_token: z.string().min(1) }).parse(result).access_token;
  }
  const get = (path: string) => request(new URL(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`), { headers: { authorization: `Bearer ${token}` } });
  const me = z.object({ emailAddress: z.string() }).parse(await get("profile"));
  const account = me.emailAddress.toLowerCase();
  if (!("private" in scope && scope.identify) && account !== scope.account) throw Error("wrong_account");
  return { get, account };
}

async function gmail(scope: Scope, env: NodeJS.ProcessEnv, request: Request) {
  const { get } = await gmailApi(scope, env, request);
  const thread = z.object({ id: z.string(), messages: z.array(Mail) }).parse(await get(`threads/${scope.conversation}?format=metadata`));
  if (thread.id !== scope.conversation) throw Error("provider_failed");
  if (thread.messages.length > MAX_MESSAGES) throw Error("too_large");
  const visible = (mail: Mail) => !mail.labelIds.some(label => ["DRAFT", "SPAM", "TRASH"].includes(label));
  const eligible = thread.messages.filter(m => visible(m) && Number(m.internalDate) >= scope.since)
    .sort((a, b) => Number(a.internalDate) - Number(b.internalDate));
  for (const mail of eligible) {
    if (mail.threadId !== scope.conversation) throw Error("provider_failed");
    sender(scope, mail);
  }
  const ids = new Map<string, string>();
  const seen = new Set(scope.seen);
  const events: LocalEvent[] = [];
  for (const meta of eligible) {
    if (seen.has(meta.id)) {
      const id = headers(meta, "message-id")[0];
      if (id) ids.set(id, meta.id);
      continue;
    }
    const mail = Mail.parse(await get(`messages/${meta.id}?format=full`));
    if (!visible(mail) || mail.threadId !== scope.conversation || mail.id !== meta.id || mail.internalDate !== meta.internalDate ||
        sender(scope, mail) !== sender(scope, meta)) throw Error("provider_failed");
    const row = event(scope, mail.id, sender(scope, mail), Number(mail.internalDate), plainText(mail.payload) ?? "");
    row.thread = scope.conversation;
    const parent = headers(mail, "in-reply-to")[0];
    if (parent && ids.has(parent)) row.replyTo = ids.get(parent)!;
    const id = headers(mail, "message-id")[0];
    if (id) ids.set(id, mail.id);
    events.push(row);
  }
  return events;
}

export async function readProvider(scope: Scope, env: NodeJS.ProcessEnv, fetcher = fetch) {
  const request = transport(fetcher);
  return scope.channel === "slack" ? slack(scope, env.SECONDARY_SLACK_USER_TOKEN!, request) : gmail(scope, env, request);
}

// A personal pull sends only links over the pipe. Names, headers and text stay here.
export async function privatePage(scope: PrivateRequest, env: NodeJS.ProcessEnv, fetcher = fetch) {
  const request = transport(fetcher);
  const items: { id: string; links: string[] }[] = [];
  const links = (text: string) => extractLinks(text).map(link => link.url);
  if (scope.channel === "gmail") {
    const { get, account } = await gmailApi(scope, env, request);
    if (scope.identify) return { account };
    const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
    if (!scope.ids) {
      const query = new URLSearchParams({ labelIds: "INBOX", maxResults: "100" });
      if (scope.since !== undefined) query.set("q", `after:${Math.floor(scope.since / 1000)}`);
      if (scope.cursor) query.set("pageToken", scope.cursor);
      const page = z.object({ messages: z.array(z.object({ id })).default([]), nextPageToken: z.string().optional() })
        .parse(await get(`messages?${query}`));
      return { ids: page.messages.map(message => message.id), next: page.nextPageToken };
    }
    for (const key of z.array(id).max(10).parse(scope.ids)) {
      if (scope.since !== undefined) {
        const meta = z.object({ id, internalDate: z.string().regex(/^\d+$/), labelIds: z.array(z.string()) })
          .parse(await get(`messages/${key}?format=metadata&fields=id,internalDate,labelIds`));
        if (meta.id !== key) throw Error("provider_failed");
        if (Number(meta.internalDate) < scope.since || !meta.labelIds.includes("INBOX") ||
            meta.labelIds.some(label => ["DRAFT", "SPAM", "TRASH"].includes(label))) continue;
      }
      const mail = Mail.parse(await get(`messages/${key}?format=full`));
      if (mail.id !== key || (scope.since !== undefined && Number(mail.internalDate) < scope.since)) throw Error("provider_failed");
      if (!mail.labelIds.includes("INBOX") || mail.labelIds.some(label => ["DRAFT", "SPAM", "TRASH"].includes(label))) continue;
      items.push({ id: key, links: links(plainText(mail.payload, 0, true) ?? "") });
    }
    return { items };
  }
  const { api, account } = await slackApi(scope, env.SECONDARY_SLACK_USER_TOKEN!, request);
  if (scope.identify) return { account };
  if (scope.conversation === "joined") {
    const data = await api("users.conversations", { types: "public_channel,private_channel", exclude_archived: "true", limit: "100",
      ...(scope.cursor && { cursor: scope.cursor }) });
    const page = z.object({ channels: z.array(z.object({ id: z.string(), is_archived: z.boolean().optional(),
      is_member: z.boolean().optional(), is_mpim: z.boolean().optional(), is_im: z.boolean().optional() })),
      response_metadata: z.object({ next_cursor: z.string().optional() }).optional() }).parse(data);
    const channels = page.channels.filter(c => /^[CG][A-Z0-9]+$/.test(c.id) && !c.is_archived && c.is_member !== false && !c.is_im && !c.is_mpim);
    return { channels: channels.map(c => c.id), next: page.response_metadata?.next_cursor };
  }
  const params = { channel: scope.conversation, limit: "100", ...(scope.cursor && { cursor: scope.cursor }),
    ...(scope.since !== undefined && { oldest: (scope.since / 1000).toFixed(3), inclusive: "true" }) };
  const page = SlackPage.parse(await (scope.root ? api("conversations.replies", { ...params, ts: scope.root }) : api("conversations.history", params)));
  const next = page.response_metadata?.next_cursor;
  if (page.has_more && !next) throw Error("incomplete_page");
  const threads = [];
  for (const m of page.messages) {
    if (scope.since !== undefined && micros(m.ts) < scope.since * 1000) continue;
    if (scope.root && m.ts !== scope.root && m.thread_ts !== scope.root) throw Error("provider_failed");
    if (!scope.root && m.reply_count && (!m.thread_ts || m.thread_ts === m.ts)) threads.push({ id: m.ts, count: m.reply_count, latest: m.latest_reply });
    if (m.ts === scope.root || m.bot_id || m.app_id || !m.user || (m.subtype && m.subtype !== "file_share")) continue;
    items.push({ id: m.ts + ":" + (m.edited?.ts ?? ""), links: links(slackText(m.text)) });
  }
  return { items, threads, next };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    let input = "";
    for await (const chunk of process.stdin) input += chunk;
    const scope = JSON.parse(input);
    const result = scope.private === true ? await privatePage(scope, process.env) : { events: await readProvider(scope, process.env) };
    process.stdout.write(JSON.stringify(result));
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    process.stdout.write(JSON.stringify({ error: ["wrong_account", "participants_changed", "not_channel", "too_large", "rate_limited", "incomplete_page"].includes(code) ? code : "provider_failed" }));
  }
}
