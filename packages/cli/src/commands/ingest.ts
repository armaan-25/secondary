import { LocalEventSchema } from "@secondary/knowledge";
import type { Command } from "commander";
import { z } from "zod";
import { privateWriter } from "../capture/import";
import { pullPersonal } from "../capture/personal";
import { intake } from "../capture/scan";
import { openCapture } from "../capture/state";
import { savedTarget } from "../space-config";
import { action, stdinLines } from "./shared";

const Item = z.object({ url: z.string(), place: z.string().optional(), link: z.string().optional(), words: z.string().optional(), at: z.string().optional(), folder: z.string().optional() });

export function registerSpaceIngest(space: Command): void {
  action(space, space.command("ingest").description("Read conversation events from stdin for configured routes")
    .argument("<channel>").option("--private <space>", "save unmatched links to a one-person space"),
    async (source, options) => {
      const channel = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/).parse(source);
      if (channel === "messages") throw new Error("Messages is reserved for the native reader.");
      const flags = z.object({ private: z.string().optional() }).parse(options);
      const target = await savedTarget(process.env);
      const save = flags.private ? await privateWriter(target, flags.private) : null;
      const events = [];
      const items = [];
      for (const line of await stdinLines()) {
        const row = z.record(z.string(), z.unknown()).parse(JSON.parse(line));
        if (!("v" in row)) {
          items.push(Item.parse(row));
          continue;
        }
        const event = LocalEventSchema.parse(row);
        if (event.channel !== channel) throw new Error("Event channel does not match the named source.");
        events.push(event);
      }
      const store = openCapture(target.url, true)!;
      try {
        if (!save && (items.length || events.some(e => e.links.length && !store.forConversation(channel, e.account, e.conversation).length))) {
          throw new Error("Unmatched links need an explicit --private <space>.");
        }
        let saved = 0;
        for (const item of items) {
          await save!({ url: item.url, note: item.words });
          saved++;
        }
        const messages = await intake(store, events, async event => {
          if (!save) throw new Error("No private destination configured.");
          for (const url of event.links) await save({ url, note: event.text });
          return event.links.length;
        });
        return { saved, messages };
      } finally {
        store.close();
      }
    });

  action(space, space.command("pull").argument("<source>", "gmail, slack, or messages")
    .description("Preview a private, links-only import of available history from your account")
    .requiredOption("--private <space>", "dedicated private space, created on first use by an owner")
    .option("--account <id>", "Gmail address or Slack workspace:user ID. Optional with --from-now")
    .option("--channel <id>", "one joined Slack channel")
    .option("--chat <id>", "one incoming Messages chat, from space route chats")
    .option("--all", "all incoming Messages chats, or all joined Slack channels with --from-now")
    .option("--from-now", "Gmail or Slack links since the first applied run of this selection")
    .option("--domain <host>", "save links only from this host and its subdomains")
    .option("--watch <seconds>", "with --apply, repeat in the foreground every 60 seconds or longer")
    .option("--apply", "read available history and save matching links to the private space"),
    async (source, options) => pullPersonal(await savedTarget(process.env), { ...z.record(z.string(), z.unknown()).parse(options), source }));
}
