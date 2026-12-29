// Tags on a shared source: flat lowercase words that people and agents add without review. The rules
// live here so every client normalizes a tag the same way before the server sees it.
import { z } from "zod";

export const TAG = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const TagSchema = z.string().regex(TAG);
export const MAX_TAGS = 20;

/** A tag as typed, made canonical: trimmed, lowercased, spaces and underscores as hyphens. Null when what's left isn't a tag. */
export function normalizeTag(raw: string): string | null {
  const tag = raw.trim().toLowerCase().replace(/[\s_]+/g, "-");
  return TAG.test(tag) ? tag : null;
}

/** Each tag normalized, without repeats, in the order given; or the first one that isn't a tag. */
export function normalizeTags(raw: readonly string[]): { ok: true; tags: string[] } | { ok: false; invalid: string } {
  const tags: string[] = [];
  for (const each of raw) {
    const tag = normalizeTag(each);
    if (tag === null) return { ok: false, invalid: each };
    if (!tags.includes(tag)) tags.push(tag);
  }
  return { ok: true, tags };
}

const PAPER_HOSTS = ["arxiv.org", "doi.org", "openreview.net", "aclanthology.org", "biorxiv.org", "medrxiv.org", "semanticscholar.org"];
const onHost = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);

/** The tags a link's shape implies: paper, repo, post, video, pdf. A link can have several, or none. */
export function typeTags(link: URL): string[] {
  const host = link.hostname.toLowerCase().replace(/\.$/, "");
  const parts = link.pathname.split("/").filter(Boolean);
  const tags: string[] = [];
  if (PAPER_HOSTS.some((domain) => onHost(host, domain))) tags.push("paper");
  if ((onHost(host, "github.com") || onHost(host, "gitlab.com")) && parts.length >= 2) tags.push("repo");
  const tweet = (onHost(host, "x.com") || onHost(host, "twitter.com")) && parts.length >= 3 && parts[1] === "status";
  const skeet = onHost(host, "bsky.app") && parts.length >= 4 && parts[0] === "profile" && parts[2] === "post";
  if (tweet || skeet) tags.push("post");
  if ((onHost(host, "youtube.com") && parts[0] === "watch") || (host === "youtu.be" && parts.length >= 1)) tags.push("video");
  if (/\.pdf$/i.test(link.pathname)) tags.push("pdf");
  return tags;
}
