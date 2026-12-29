import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { chatFacts } from "./messages";
import { openRouteStore, type RouteStore } from "./store";

export function capturePath(url: URL, env: NodeJS.ProcessEnv = process.env): string {
  const root = env.SECONDARY_CONFIG ? dirname(env.SECONDARY_CONFIG) :
    join(env.XDG_STATE_HOME || join(env.HOME || homedir(), ".local", "state"), "secondary");
  const server = createHash("sha256").update(url.href.replace(/\/+$/, "")).digest("hex");
  return join(root, server, "capture.db");
}

export function openCapture(url: URL, create = false): RouteStore | null {
  const path = capturePath(url);
  if (!create && !existsSync(path)) return null;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  return openRouteStore(path);
}

export const messagesRoot = () => process.env.SECONDARY_MESSAGES_DIR || join(homedir(), "Library", "Messages");

export function stopLocal(url: URL, id: string) {
  const store = openCapture(url);
  if (!store) return false;
  try {
    if (!store.get(id)) return false;
    store.stop(id);
    return true;
  } finally {
    store.close();
  }
}

export function previewChat(chat: string) {
  const facts = chatFacts(messagesRoot(), chat);
  if (!facts.ok) throw new Error(`That chat could not be read (${facts.reason}).`);
  if (facts.handles.length !== 1) throw new Error("A route requires a chat between two people.");
  return { ...facts, startsAfter: `message ${facts.cursor}, the newest in the chat now` };
}

export function changeCapture(url: URL, me: { person: string; spaces: string[] }, space: string, id: string, action: "pause" | "resume") {
  const store = openCapture(url);
  try {
    const local = store?.get(id);
    if (!store || !local || local.space !== space || local.self !== me.person || !me.spaces.includes(local.space)) throw new Error("No matching local route for this login.");
    const state = action === "pause" ? "paused" : "on";
    if (local.state !== state) {
      if (local.state !== "paused" && local.state !== "on") throw new Error("Stopped or changed conversations need a new route.");
      let cursor = null;
      if (action === "resume" && local.channel === "messages") {
        const chat = previewChat(local.conversation);
        if (chat.account !== local.account || chat.handles[0] !== local.participants?.[0]) throw new Error("The account or participant changed. Create a new route.");
        cursor = String(chat.cursor);
      }
      const changed = action === "pause" ? store.suspend(local.id) : store.resume(local.id, new Date().toISOString(), cursor);
      if (!changed) throw new Error("Route state changed. Check space route status.");
    }
    return { id: local.id, state };
  } finally { store?.close(); }
}
