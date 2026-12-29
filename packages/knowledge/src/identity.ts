// How the package tells writes, texts and sources apart: idempotency keys for retried writes,
// fingerprints for "the same knowledge" regardless of who proposed it, word overlap for flagging,
// and the digest that pins what a cited source was.
import { createHash } from "node:crypto";
import type { Evidence, Kind } from "./schema";

export function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** The words in order, lowercased, without punctuation: "Publish it." and "publish  it" are the same text. */
export function normalizeText(text: string): string {
  return (text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ");
}

function evidenceKey(evidence: readonly Evidence[]): string[] {
  return evidence.map((e) => [e.saveId, e.quote ?? "", e.locator ?? ""].join("\u0000")).sort();
}

/** The same write sent twice has the same key, so the second one changes nothing. */
export function writeKey(parts: { type: string; by: string; space: string; entryId?: string; base?: number; kind?: Kind; text?: string; evidence?: readonly Evidence[]; extra?: unknown }): string {
  return digest([
    parts.type,
    parts.by,
    parts.space,
    parts.entryId ?? null,
    parts.base ?? null,
    parts.kind ?? null,
    parts.text === undefined ? null : normalizeText(parts.text),
    parts.evidence ? evidenceKey(parts.evidence) : null,
    parts.extra ?? null,
  ]);
}

/** True when two versions say the same thing with the same citations. */
export function sameContent(a: { text: string; evidence: readonly Evidence[] }, b: { text: string; evidence: readonly Evidence[] }): boolean {
  return digest([normalizeText(a.text), evidenceKey(a.evidence)]) === digest([normalizeText(b.text), evidenceKey(b.evidence)]);
}

/** True when `inner` brings nothing that `outer` lacks. The same source without a quote or a place in it brings nothing. */
export function citesWithin(inner: readonly Evidence[], outer: readonly Evidence[]): boolean {
  return inner.every((mine) =>
    outer.some((theirs) => theirs.saveId === mine.saveId && (mine.quote === undefined || mine.quote === theirs.quote) && (mine.locator === undefined || mine.locator === theirs.locator)),
  );
}

/** The same knowledge from any author. Evidence is left out, so reshuffled citations don't make a rejected idea new. */
export function fingerprint(kind: Kind, text: string): string {
  return digest([kind, normalizeText(text)]);
}

export function wordSet(text: string): ReadonlySet<string> {
  return new Set(normalizeText(text).split(" ").filter(Boolean));
}

/** Jaccard overlap of two texts' words, from 0 to 1. Used only to flag, never to refuse. */
export function overlap(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared++;
  return shared / (left.size + right.size - shared);
}

export const SIMILAR = 0.6;

/**
 * What a source is, for staleness: its link, its original files and, for a text note, its words.
 * Title and description are left out because refreshing a preview rewrites them.
 */
export function sourceVersion(source: { url: string | null; fileHashes: readonly string[]; text: string | null }): string {
  return digest([source.url, [...source.fileHashes].sort(), source.text]);
}
