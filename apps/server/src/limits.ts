// Limits on failed attempts: wrong tokens on any route, and wrong invite codes at /v1/join. A key
// that fails `failures` times within `windowMs` of its first failure is refused until that window
// ends, then starts again from nothing. A success doesn't clear the count, so one good token can't be
// used to reset an address that is guessing others. Counts live in memory: a restart forgets them.
export type Rule = { failures: number; windowMs: number };

/** Per client address and per token prefix, on every route that takes a token. */
export const AUTH_FAILURES: Rule = { failures: 20, windowMs: 15 * 60_000 };
/** Per client address, at /v1/join. */
export const JOIN_FAILURES: Rule = { failures: 10, windowMs: 60 * 60_000 };

export interface Limiter {
  /** Seconds until every key may try again; 0 when none is blocked. */
  wait(keys: readonly string[]): number;
  fail(keys: readonly string[]): void;
}

/** `capacity` bounds the keys kept; past it the oldest is dropped, so a flood of addresses can't grow memory. */
export function limiter(rule: Rule, now: () => number, capacity = 10_000): Limiter {
  const counts = new Map<string, { failures: number; until: number }>();
  const live = (key: string) => {
    const count = counts.get(key);
    if (!count || count.until > now()) return count;
    counts.delete(key);
    return undefined;
  };
  return {
    wait(keys) {
      const ends = keys.flatMap((key) => {
        const count = live(key);
        return count && count.failures >= rule.failures ? [count.until] : [];
      });
      return ends.length ? Math.max(1, Math.ceil((Math.max(...ends) - now()) / 1000)) : 0;
    },
    fail(keys) {
      for (const key of keys) {
        const count = live(key);
        if (count) count.failures += 1;
        else {
          if (counts.size >= capacity) counts.delete(counts.keys().next().value ?? key);
          counts.set(key, { failures: 1, until: now() + rule.windowMs });
        }
      }
    },
  };
}

/**
 * The key for a client address. An IPv6 client usually holds a whole /64, so that's one key; an
 * IPv4 address written as IPv6 is the IPv4 address. No address at all is one shared key, so a
 * runtime that can't say who is calling still limits failures rather than none.
 */
export function addressKey(address: string | undefined): string {
  if (!address) return "ip:unknown";
  const plain = address.trim().toLowerCase().split("%")[0] ?? "";
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(plain);
  if (mapped) return `ip:${mapped[1]}`;
  if (!plain.includes(":")) return `ip:${plain}`;
  const [head = "", tail] = plain.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array.from({ length: Math.max(0, 8 - left.length - right.length) }, () => "0"), ...right];
  return `ip:${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/**
 * The key for a presented token: its first 16 characters. A person's token is `sec_` and 12 more
 * random characters there, so only someone holding that token can share its key, and someone else's
 * wrong tokens never lock it out.
 */
export const tokenKey = (token: string) => `token:${token.slice(0, 16)}`;
