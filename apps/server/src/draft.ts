// One change to a space, built up from targeted reads: the records to put and the ids to remove.
// Reading through it sees what it already holds, so the steps of one change (a batch of messages, a
// withdrawal inside taking back a route) build on each other without loading the space.
import type { ChangeReader, Rows, SpaceChange, SpaceKind } from "./store";

export type Draft = {
  readonly reader: ChangeReader;
  get<K extends SpaceKind>(kind: K, id: string): Rows[K] | undefined;
  put<K extends SpaceKind>(kind: K, item: Rows[K]): void;
  remove(kind: SpaceKind, id: string): void;
  /** What the draft holds, for `Store.changeSpace`. Undefined when it holds nothing. */
  change(): SpaceChange | undefined;
};

const KINDS = ["source", "entry", "withdrawn", "route", "occurrence", "erased", "text"] as const satisfies readonly SpaceKind[];

export function draft(reader: ChangeReader): Draft {
  const puts: { [K in SpaceKind]: Map<string, Rows[K]> } = { source: new Map(), entry: new Map(), withdrawn: new Map(), route: new Map(), occurrence: new Map(), erased: new Map(), text: new Map() };
  const putsOf = <K extends SpaceKind>(kind: K): Map<string, Rows[K]> => puts[kind];
  const removed: { [K in SpaceKind]: Set<string> } = { source: new Set(), entry: new Set(), withdrawn: new Set(), route: new Set(), occurrence: new Set(), erased: new Set(), text: new Set() };
  return {
    reader,
    get(kind, id) {
      const held = putsOf(kind).get(id);
      if (held) return held;
      return removed[kind].has(id) ? undefined : reader.get(kind, [id])[0];
    },
    put(kind, item) {
      removed[kind].delete(item.id);
      putsOf(kind).set(item.id, item);
    },
    remove(kind, id) {
      putsOf(kind).delete(id);
      removed[kind].add(id);
    },
    change() {
      const put = <K extends SpaceKind>(kind: K): Rows[K][] => [...putsOf(kind).values()];
      const change: SpaceChange = {
        put: { source: put("source"), entry: put("entry"), withdrawn: put("withdrawn"), route: put("route"), occurrence: put("occurrence"), erased: put("erased"), text: put("text") },
        remove: { source: [...removed.source], entry: [...removed.entry], withdrawn: [...removed.withdrawn], route: [...removed.route], occurrence: [...removed.occurrence], erased: [...removed.erased], text: [...removed.text] },
      };
      return KINDS.some((kind) => puts[kind].size + removed[kind].size > 0) ? change : undefined;
    },
  };
}
