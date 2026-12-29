import { BlockList, isIP } from 'node:net';
import { scrubText, scrubUrl } from '@secondary/knowledge';

export type Link = { url: string; excerpt: string; yourWords: string };

const MAX_TEXT = 64 * 1024;
const WINDOW = 240;
const URL_PATTERN = /https?:\/\/[^\s<>"'`\\]+/g;

/** Ported from the prototype's runtime/capture/extract.ts. */
// Links in one message become one occurrence each. The excerpt keeps the words around the link
// verbatim; yourWords is the same window without URLs, which is what the classifier quotes.
export function extractLinks(raw: string): Link[] {
  /** Scrub first: a window cut before scrubbing can keep half a credential. */
  const text = scrubText(raw.slice(0, MAX_TEXT).replace(/(https?:\/\/)[^\s\/@]+@/gi, '$1'));
  const seen = new Set<string>();
  const links: Link[] = [];
  for (const match of text.matchAll(URL_PATTERN)) {
    const candidate = trimUrl(match[0]);
    let url: string;
    try { url = scrubUrl(cleanLink(candidate)); } catch { continue; }
    if (!isPublicHostname(new URL(url).hostname) || seen.has(url)) continue;
    seen.add(url);
    const linkEnd = match.index + candidate.length;
    let start = Math.max(0, match.index - WINDOW);
    let end = Math.min(text.length, linkEnd + WINDOW);
    // Snap the window to whole words so a quote never starts or ends mid-word.
    const lead = text.slice(start, match.index).search(/\s/);
    if (start > 0 && lead >= 0) start += lead + 1;
    const trail = text.slice(linkEnd, end).search(/\s\S*$/);
    if (end < text.length && trail >= 0) end = linkEnd + trail;
    const window = text.slice(start, end);
    links.push({
      url,
      excerpt: scrubText((start > 0 ? '…' : '') + collapse(window) + (end < text.length ? '…' : '')),
      yourWords: scrubText(collapse(window.replace(URL_PATTERN, ' '))),
    });
  }
  return links;
}

function collapse(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

// Prose and Markdown wrap links in punctuation; parentheses are kept only when balanced, so
// Wikipedia-style paths survive.
function trimUrl(u: string): string {
  /** A Markdown link written as `[url](url)` would otherwise read as one link with both copies glued on. */
  let s = u.replace(/\]\(.*$/, '').replace(/[.,;:!?*_]+$/, '');
  for (const [open, close] of [['(', ')'], ['[', ']'], ['{', '}']] as const) {
    while (s.endsWith(close) && s.split(open).length < s.split(close).length) s = s.slice(0, -1);
  }
  return s.replace(/[.,;:!?*_]+$/, '');
}

const blocked = new BlockList();
for (const [net, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]] as const) blocked.addSubnet(net, prefix, 'ipv4');
// No ::ffff:0:0/96 rule: BlockList already checks IPv4-mapped addresses against the IPv4 rules,
// and that rule would also match every plain IPv4 address.
for (const [net, prefix] of [['::', 96], ['::ffff:0:0:0', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['fec0::', 10], ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]] as const) blocked.addSubnet(net, prefix, 'ipv6');

export function isPublicIp(ip: string): boolean {
  const family = isIP(ip);
  if (family === 0) return false;
  return !blocked.check(ip, family === 4 ? 'ipv4' : 'ipv6');
}

export function isPublicHostname(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, '');
  if (isIP(bare)) return isPublicIp(bare);
  return bare.includes('.') && !/(^|\.)(localhost|local|internal|lan|home\.arpa)$/i.test(bare);
}

const X_HOSTS: Record<string, string> = { "twitter.com": "x.com", "www.twitter.com": "x.com", "www.x.com": "x.com" };

/** Public http(s) only, no embedded credentials, and no share-tracking on X posts. */
export function cleanLink(raw: string): string {
  const u = new URL(raw);
  if (!["https:", "http:"].includes(u.protocol) || u.username || u.password) throw new Error("Use a public HTTP or HTTPS URL");
  u.protocol = "https:";
  u.hostname = X_HOSTS[u.hostname] ?? u.hostname;
  u.hash = "";
  const x = u.hostname === "x.com";
  if (x && /^\/[^/]+\/status\/\d+/.test(u.pathname)) u.search = "";
  for (const key of [...u.searchParams.keys()])
    if (key.startsWith("utm_") || ["ref", "fbclid", "gclid"].includes(key) || (x && ["s", "t"].includes(key))) u.searchParams.delete(key);
  u.pathname = u.pathname.replace(/\/+$/, "") || "/";
  u.searchParams.sort();
  return u.href;
}
