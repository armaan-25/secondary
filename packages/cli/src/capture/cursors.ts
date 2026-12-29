import { createHash } from "node:crypto";

export interface Cursors {
  get(scopeId: string, session: string): string | null;
  set(scopeId: string, session: string, position: string): void;
}

const key = (session: string) => createHash("sha256").update(session).digest("hex").slice(0, 32);

export function memoryCursors(): Cursors & { dump(): Record<string, string> } {
  const map = new Map<string, string>();
  return {
    get: (scopeId, session) => map.get(`${scopeId}\0${key(session)}`) ?? null,
    set: (scopeId, session, position) => void map.set(`${scopeId}\0${key(session)}`, position),
    dump: () => Object.fromEntries(map),
  };
}
