// Feeds routes. The Messages adapter is read for each route that's on; events a script or another
// connector sends as JSON lines arrive here directly. Either way they go through the same
// `classify`, in the route store's one transaction. A channel's own logic stays in its adapter.
import type { LocalEvent } from "@secondary/knowledge";
import { readChat } from "./messages";
import type { RouteStore } from "./store";

export type ScanReport = { route: string; space: string; label: string; status: "ok" | "unreadable" | "no_chat" | "unrecognized" | "participants_changed"; shared: number; kept: number };

/**
 * Reads each Messages route's chat after its cursor. A chat.db that can't be opened is reported as
 * `unreadable` on the route, so it never looks like a quiet conversation. If the chat's participants
 * differ from those the route was created with, the route pauses and reads nothing more.
 */
export function scanMessageRoutes(store: RouteStore, root: string, now: string, selected?: ReadonlySet<string>): ScanReport[] {
  return store
    .list()
    .filter((route) => route.channel === "messages" && route.state === "on" && (!selected || selected.has(route.id)))
    .map((route) => {
      const base = { route: route.id, space: route.space, label: route.label, shared: 0, kept: 0 };
      const read = readChat(root, route.conversation, Number(route.cursor ?? 0), route.account, route.participants);
      if (!read.ok) {
        if (read.reason === "participants_changed") store.pause(route.id);
        store.scanned(route.id, now, read.reason);
        return { ...base, status: read.reason };
      }
      const captured = store.capture(route.id, read.events, String(read.cursor));
      store.scanned(route.id, now, null);
      return { ...base, status: "ok", ...captured };
    });
}

export type Intake = { routed: number; shared: number; kept: number; saved: number; dropped: number };

/**
 * Events from JSON lines. Those from a conversation a route reads go to that route. The rest stay
 * private. The caller supplies an explicit private destination for links. Unmatched messages
 * without a link are counted and dropped.
 */
export async function intake(store: RouteStore, events: readonly LocalEvent[], savePrivately: (event: LocalEvent) => Promise<number>): Promise<Intake> {
  const result: Intake = { routed: 0, shared: 0, kept: 0, saved: 0, dropped: 0 };
  const groups = new Map<string, LocalEvent[]>();
  for (const event of events) {
    const key = JSON.stringify([event.channel, event.account, event.conversation]);
    const group = groups.get(key);
    if (group) group.push(event);
    else groups.set(key, [event]);
  }
  for (const group of groups.values()) {
    const [first] = group;
    if (!first) continue;
    const routes = store.forConversation(first.channel, first.account, first.conversation);
    if (routes.length) {
      result.routed += group.length;
      for (const route of routes) {
        const captured = store.capture(route.id, group, null);
        result.shared += captured.shared;
        result.kept += captured.kept;
      }
      continue;
    }
    for (const event of group) {
      if (event.links.length) result.saved += await savePrivately(event);
      else result.dropped += 1;
    }
  }
  return result;
}
