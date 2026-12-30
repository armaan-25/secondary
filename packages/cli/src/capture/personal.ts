import { setTimeout as sleep } from "node:timers/promises";
import { digest } from "@secondary/knowledge";
import { z } from "zod";
import { SpaceError, spaceRequest, type SpaceTarget } from "../space-client";
import type { PrivateRequest } from "../producer";
import { privateWriter } from "./import";
import { privateMessageLinks } from "./messages";
import { credentials, ReaderError, readPrivate } from "./native";
import { messagesRoot, openCapture } from "./state";

const Options = z.object({
  source: z.enum(["slack", "gmail", "messages"]), private: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  account: z.string().optional(), channel: z.string().optional(), chat: z.string().min(1).optional(),
  all: z.boolean().optional(), apply: z.boolean().optional(), domain: z.hostname().toLowerCase().optional(),
  watch: z.coerce.number().int().min(60).max(86400).optional(),
  fromNow: z.boolean().optional(),
});

function select(options: z.infer<typeof Options>) {
  const { source, account, channel, chat, all, fromNow } = options;
  if (source === "messages") {
    if (fromNow) throw Error("--from-now is for Gmail and Slack only.");
    if (Boolean(chat) === Boolean(all) || account || channel) throw Error("Select --chat <id> or --all for incoming Messages.");
    return { source, chat };
  }
  if (chat) throw Error("--chat is for Messages only.");
  if (source === "slack") {
    if (all && (!fromNow || channel)) throw Error("Use --all with --from-now and no --channel for joined Slack channels.");
    if (account === undefined ? !fromNow : !/^T[A-Z0-9]+:[UW][A-Z0-9]+$/.test(account)) throw Error("Provide --account T…:U… or use --from-now.");
    if (!all && (!channel || !/^[CG][A-Z0-9]+$/.test(channel))) throw Error("Provide --channel C… or use --all --from-now.");
    return { source, account: account ?? "", conversation: all ? "joined" : channel! };
  }
  if (all || channel || (account === undefined ? !fromNow : !z.email().safeParse(account).success)) throw Error("Provide --account <email> or --from-now for the Gmail inbox.");
  return { source, account: account?.toLowerCase() ?? "", conversation: "INBOX" };
}

type Item = { id: string; links: string[] };

function eligible(raw: string, domain?: string) {
  if (raw.length > 4000 || raw.includes("[REDACTED]") || /%5Bredacted%5D/i.test(raw)) return false;
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return false;
  if (domain && url.hostname !== domain && !url.hostname.endsWith("." + domain)) return false;
  return !/(?:unsubscribe|reset[-_]?password|magic[-_]?link|\/(?:login|verify|auth|activate|invite)\b|[?&](?:code|ticket|otp|jwt)=)/i.test(url.pathname + url.search);
}

/** Pull only into a dedicated personal space. Never fan out through a matching shared route. */
export async function pullPersonal(target: SpaceTarget, input: unknown, read = readPrivate) {
  const started = Date.now();
  const options = Options.parse(input);
  const selected = select(options);
  const { private: space, domain, apply, watch } = options;
  const me = z.object({ kind: z.string(), spaces: z.array(z.string()), person: z.string(), canCreatePrivate: z.boolean().optional() })
    .parse(await spaceRequest(target, "GET", "v1/me?capture=1"));
  if (me.kind !== "person") throw Error("Only a person can run private capture.");
  if (me.canCreatePrivate === undefined) throw Error("Update your space server to support dedicated private spaces.");
  const create = !me.spaces.includes(space);
  if (create && !me.canCreatePrivate) throw Error("An owner login is needed to create a private space on this server.");
  if (!create) await privateWriter(target, space, true);
  const summary = { space, provider: selected.source, selection: selected.source === "messages" ?
    selected.chat ? "one incoming chat" : "all incoming chats" : selected.conversation, domain: domain ?? null, fields: "links only" };
  if (!apply) return { ...summary, preview: true, create, history: options.fromNow ? "since first activation" : "all available", watch: watch ?? null };
  if (create && selected.source !== "messages") credentials(selected.source);
  if (selected.source !== "messages" && !selected.account) {
    const identity = await read({ private: true, channel: selected.source, account: "", conversation: selected.conversation, identify: true });
    if (!identity.account) throw new ReaderError("wrong_account");
    selected.account = identity.account;
  }
  if (create) await spaceRequest(target, "POST", "v1/spaces", { name: space, private: true });
  const scope = digest([me.person, space, selected, domain]);
  let after = 0;
  for (;;) {
    const save = await privateWriter(target, space, true);
    const store = openCapture(target.url, true)!;
    const counts = { processed: 0, saved: 0, unchanged: 0, skipped: 0 };
    try {
      const since = options.fromNow ? store.privateSince(scope, started) : undefined;
      const seen = (id: string) => store.hasImported(scope, id);
      async function accept(items: Item[], key = scope) {
        const done: string[] = [];
        for (const item of items) {
          if (store!.hasImported(key, item.id)) continue;
          for (const url of new Set(item.links)) {
            if (!eligible(url, domain)) { counts.skipped++; continue; }
            try {
              if (await save({ url, tags: [selected.source] }) === "unchanged") counts.unchanged++;
              else counts.saved++;
            } catch (error) {
              if (!(error instanceof SpaceError && error.code === "withdrawn")) throw error;
              counts.skipped++;
            }
          }
          done.push(item.id);
        }
        if (done.length) store!.markImported(key, done);
        counts.processed += done.length;
      }
      if (selected.source === "messages") {
        for (;;) {
          const result = privateMessageLinks(messagesRoot(), selected.chat, after);
          if (!result.ok) throw Error(`Unable to read Messages (${result.reason}). Check the selected chat and macOS access.`);
          if (!result.items.length) break;
          await accept(result.items);
          after = result.items.at(-1)!.row;
        }
      } else {
        const base: PrivateRequest = { private: true, channel: selected.source, account: selected.account, conversation: selected.conversation, since };
        const fetchPage = async (args: PrivateRequest) => {
          for (let attempt = 0; ; attempt++) {
            try { return await read(args); }
            catch (error) {
              if (!(error instanceof ReaderError && error.code === "rate_limited") || attempt >= 3) throw error;
              process.stderr.write("Provider rate limit. Retrying this page in 60 seconds.\n");
              await sleep(60_000);
            }
          }
        };
        async function scan(conversation = base.conversation, root?: string) {
          const key = conversation === base.conversation ? scope : digest([scope, conversation]);
          const visited = new Set<string>();
          let cursor: string | undefined;
          do {
            const page = await fetchPage({ ...base, conversation, cursor, root });
            if (page.channels) {
              if (conversation !== "joined" || root) throw new ReaderError("provider_failed");
              for (const channel of page.channels) await scan(channel);
            } else if (page.ids) {
              const ids = page.ids.filter(id => !seen(id));
              for (let i = 0; i < ids.length; i += 10) {
                const batch = await fetchPage({ ...base, ids: ids.slice(i, i + 10) });
                await accept(batch.items);
              }
            } else await accept(page.items, key);
            if (!root) for (const thread of page.threads) {
              const version = thread.latest && `thread:${thread.id}:${thread.latest}:${thread.count}`;
              if (version && store!.hasImported(key, version)) continue;
              await scan(conversation, thread.id);
              if (version) store!.markImported(key, [version]);
            }
            cursor = page.next;
            if (cursor && visited.has(cursor)) throw new ReaderError("incomplete_page");
            if (cursor) visited.add(cursor);
          } while (cursor);
        }
        await scan();
      }
    } finally { store.close(); }
    const result = { ...summary, preview: false, ...counts };
    if (!watch) return result;
    process.stderr.write(JSON.stringify(result) + "\n");
    await sleep(watch * 1000);
  }
}
