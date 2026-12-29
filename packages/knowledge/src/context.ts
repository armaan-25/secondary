// Choosing what goes into an agent's context for a task. Required knowledge goes first and is
// never dropped silently; optional items follow in the caller's rank order while they fit.
import type { EntryView } from "./fold";
import type { Kind } from "./schema";

/**
 * A deliberately simple estimate, the same everywhere: a quarter token per ASCII character and a
 * token for anything else. It is reported as an estimate, never as a model's exact count.
 */
export function estimateTokens(text: string): number {
  let ascii = 0;
  let other = 0;
  for (const char of text) {
    if ((char.codePointAt(0) ?? 0) < 128) ascii++;
    else other++;
  }
  return Math.ceil(ascii / 4) + other;
}

const REQUIRED: Partial<Record<Kind, number>> = { decision: 0, constraint: 1, objection: 2 };

/** The kinds whose active entries are always required, so a store can load just those. Disputed entries are required too; `contested` finds them. */
export const REQUIRED_KINDS: readonly Kind[] = ["decision", "constraint", "objection"];

const newestFirst = (a: EntryView, b: EntryView) => (REQUIRED[a.kind] ?? 9) - (REQUIRED[b.kind] ?? 9) || (b.current?.at ?? "").localeCompare(a.current?.at ?? "") || a.id.localeCompare(b.id);

/** Current decisions and constraints, open objections and whatever they dispute: what an agent must see for any task in the space. */
export function requiredEntries(views: readonly EntryView[]): EntryView[] {
  const disputed = contested(views);
  return views.filter((view) => view.state === "active" && (REQUIRED[view.kind] !== undefined || disputed.has(view.id))).sort(newestFirst);
}

/** The other active entries, which the caller ranks against the task. Proposals are never context. */
export function optionalEntries(views: readonly EntryView[]): EntryView[] {
  const required = new Set(requiredEntries(views).map((view) => view.id));
  return views.filter((view) => view.state === "active" && !required.has(view.id)).sort((a, b) => a.id.localeCompare(b.id));
}

/** Each disputed entry with the open objections against it. */
export function contested(views: readonly EntryView[]): Map<string, string[]> {
  const disputes = new Map<string, string[]>();
  for (const view of views) {
    if (view.kind !== "objection" || view.state !== "active") continue;
    for (const target of view.targets) disputes.set(target, [...(disputes.get(target) ?? []), view.id]);
  }
  return disputes;
}

/** `tokens`, when the caller already has it, is `estimateTokens(text)`, so it isn't counted again. */
export type ContextItem = { ref: string; text: string; tokens?: number };

/** The most left-out items a context response lists. `omittedCount` carries how many there were of each reason. */
export const OMITTED_LISTED = 20;
export type OmittedCount = { over_budget: number; no_match: number };
export type Selected = ContextItem & { tokens: number; required: boolean };
export type Selection =
  | { status: "ok"; budget: number; usedTokens: number; included: Selected[]; omitted: { ref: string; tokens: number; reason: "over_budget" }[] }
  | { status: "required_exceeds_budget"; budget: number; requiredTokens: number; required: { ref: string; tokens: number }[] };

/**
 * Items stay whole. An optional item that doesn't fit is reported as omitted and a smaller,
 * lower-ranked one may still fit after it. If the required items alone exceed the budget, nothing
 * is returned but their sizes, so the caller can ask for a larger budget or a narrower task.
 * With `listed`, the walk stops at that many omitted items, so the optional items, which may be
 * made as they're asked for, are never all made: everything ranked after them goes unread.
 */
export function selectContext(input: { budget: number; required: readonly ContextItem[]; optional: Iterable<ContextItem>; listed?: number }): Selection {
  const required = input.required.map((item) => ({ ...item, tokens: item.tokens ?? estimateTokens(item.text), required: true }));
  const requiredTokens = required.reduce((sum, item) => sum + item.tokens, 0);
  if (requiredTokens > input.budget) {
    return { status: "required_exceeds_budget", budget: input.budget, requiredTokens, required: required.map(({ ref, tokens }) => ({ ref, tokens })) };
  }
  const included: Selected[] = [...required];
  const omitted: { ref: string; tokens: number; reason: "over_budget" }[] = [];
  let used = requiredTokens;
  for (const item of input.optional) {
    const tokens = item.tokens ?? estimateTokens(item.text);
    if (used + tokens <= input.budget) {
      included.push({ ...item, tokens, required: false });
      used += tokens;
    } else {
      omitted.push({ ref: item.ref, tokens, reason: "over_budget" });
      if (omitted.length === input.listed) break;
    }
  }
  return { status: "ok", budget: input.budget, usedTokens: used, included, omitted };
}
