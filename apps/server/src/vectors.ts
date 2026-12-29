import { cosine, type EntryFile, fold, inferenceOf } from "@secondary/knowledge";
import type { Hit } from "./space-index";
import type { Occurrence, Source, SourceText } from "./store";

type Document = { kind: Hit["kind"]; ids: string[]; text: string; link?: string; explanationOf?: string };
export type Vector = Omit<Document, "text"> & { value: Float32Array | Int8Array; scale?: number };

export function document(kind: string, body: string): Document | undefined {
  switch (kind) {
    case "source": {
      const source = JSON.parse(body) as Source;
      const title = source.discussion !== "question" && source.title.startsWith(new URL(source.url).host) ? "" : source.title;
      return { kind, ids: [source.id], text: [title, ...source.notes.filter(n => !n.event).map(n => n.text)].join(" ") };
    }
    case "entry": {
      const entry = fold(JSON.parse(body) as EntryFile);
      const visible = entry.state === "active" ? entry.current : inferenceOf(entry);
      if (visible) return { kind, ids: [entry.id], text: visible.text };
      return;
    }
    case "text": {
      const page = JSON.parse(body) as SourceText;
      return { kind: "source", ids: [page.id], text: page.text };
    }
    case "occurrence": {
      const message = JSON.parse(body) as Occurrence;
      return { kind: "source", ids: message.sources, text: message.text.replace(/https?:\/\/\S+/gi, ""),
        link: message.kind === "link" ? message.id : undefined,
        explanationOf: message.kind === "explanation" ? message.replyTo : undefined };
    }
  }
}

export function rankVectors(vectors: Iterable<Vector>, needle: Float32Array, threshold: number, allowed?: Set<string>, baseline = 0): Hit[] {
  const best = new Map<string, { hit: Hit; score: number }>();
  const links = new Map<string, number>();
  const explanations: Vector[] = [];
  const rank = ({ kind, ids }: Vector, score: number) => {
    if (score < threshold) return;
    for (const id of ids) {
      if (allowed && !allowed.has(id)) continue;
      if (score > (best.get(id)?.score ?? 0)) best.set(id, { hit: { kind, id }, score });
    }
  };
  for (const row of vectors) {
    if (row.explanationOf) {
      explanations.push(row);
      continue;
    }
    const score = cosine(row.value, needle) * (row.scale ?? 1);
    if (row.link && score > baseline) links.set(row.link, (score - baseline) / (1 - baseline));
    rank(row, score);
  }
  // Reindexing can put the explanation before its link. Only the direct parent contributes.
  for (const row of explanations) {
    const parent = links.get(row.explanationOf!) ?? 0;
    const score = cosine(row.value, needle) * (row.scale ?? 1);
    rank(row, score + parent * (1 - score));
  }
  return [...best.values()].sort((a, b) => b.score - a.score || a.hit.id.localeCompare(b.hit.id)).slice(0, 100).map(x => x.hit);
}
