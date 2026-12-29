import { z } from "zod";
import type { Source } from "./store";

const label = z.string().trim().min(1).max(80).regex(/^[\p{L}\p{N}][\p{L}\p{N} ._+-]*$/u);
const config = z.record(z.string(), z.record(label, z.array(label).max(32)));
export type Classifier = (source: Source, exchange: readonly { text: string }[]) => string | undefined;

export function projects(json: string): Map<string, Classifier> {
  const spaces = new Map<string, Classifier>();
  for (const [space, names] of Object.entries(config.parse(JSON.parse(json)))) {
    const rules = Object.entries(names).map(([name, aliases]) => {
      const phrases = [name, ...aliases].map((phrase) => phrase.normalize().replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ +/g, "\\s+"));
      return { name, pattern: new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_])(?:${phrases.join("|")})(?![\\p{L}\\p{M}\\p{N}_])`, "iu") };
    });
    spaces.set(space, (source, exchange) => {
      const title = source.discussion !== "question" && source.title.startsWith(new URL(source.url).host) ? "" : source.title;
      const fields = [title, ...source.notes.filter(n => !n.event).map(n => n.text), ...exchange.map(m => m.text)]
        .map(text => text.normalize().replace(/https?:\/\/\S+/giu, " | "));
      let project: string | undefined;
      for (const { name, pattern } of rules) {
        if (!fields.some(text => pattern.test(text))) continue;
        if (project) return undefined;
        project = name;
      }
      return project;
    });
  }
  return spaces;
}
