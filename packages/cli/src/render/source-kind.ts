// What kind of developer source a link is, read from the link alone, so the same link is always the
// same kind and nothing is fetched to decide. Null when it's none of these.

const KINDS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^gist\.github\.com$/, "Gist"],
  [/^github\.com\/[^/]+\/[^/]+\/pull\/\d+/, "GitHub pull request"],
  [/^github\.com\/[^/]+\/[^/]+\/issues\/\d+/, "GitHub issue"],
  [/^github\.com\/[^/]+\/[^/]+\/releases(\/|$)/, "GitHub release"],
  [/^github\.com\/[^/]+\/[^/]+\/(blob|tree)\//, "GitHub code"],
  [/^github\.com\/[^/]+\/[^/]+\/?$/, "GitHub repo"],
  [/^(www\.)?npmjs\.com\/package\//, "npm package"],
  [/^pypi\.org\/project\//, "PyPI package"],
  [/^(www\.)?arxiv\.org\/(abs|pdf|html)\//, "arXiv paper"],
  [/^(stackoverflow\.com|[a-z]+\.stackexchange\.com)\/questions\//, "Stack Overflow question"],
  [/^news\.ycombinator\.com\/item/, "Hacker News post"],
  [/^x\.com\/[^/]+\/status\/\d+/, "X post"],
  [/^((www|m)\.)?youtube\.com\/watch|^youtu\.be\//, "YouTube video"],
  [/^(docs\.|developer\.)|\.readthedocs\.io(\/|$)|^[^/]+\/docs(\/|$)/, "Docs"],
];

export function sourceKind(url: string): string | null {
  let place: string;
  try {
    const parsed = new URL(url);
    if (!/^https?:$/.test(parsed.protocol)) return null;
    /** `gist.github.com` alone is matched by host, so a gist's path isn't needed. */
    place = parsed.hostname.toLowerCase() === "gist.github.com" ? "gist.github.com" : `${parsed.hostname.toLowerCase()}${parsed.pathname}`;
  } catch {
    return null;
  }
  return KINDS.find(([pattern]) => pattern.test(place))?.[1] ?? null;
}
