import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { spaceRequest, type SpaceTarget } from "../space-client";
import { scanClaudeCode } from "./claude-code";
import { scanCodex } from "./codex";
import { scanCursor } from "./cursor";
import { memoryCursors } from "./cursors";
import { scanGeminiCli } from "./gemini-cli";
import { scanOpenCode } from "./opencode";
import { ChatOccurrenceSchema, type ChatConnector } from "./session";
import { scanVscodeCopilot } from "./vscode-copilot";

const readers = {
  "claude-code": scanClaudeCode, codex: scanCodex, cursor: scanCursor, "gemini-cli": scanGeminiCli,
  opencode: scanOpenCode, "vscode-copilot": scanVscodeCopilot,
};

const Info = z.object({
  url: z.string(), title: z.string().nullish(), notes: z.string().nullish(), description: z.string().nullish(),
  tags: z.array(z.string()).default([]), deletedAt: z.string().nullish(), mediaType: z.string().nullish(),
});

export async function privateWriter(target: SpaceTarget, space: string, personal = false) {
  const path = `v1/spaces/${encodeURIComponent(space)}/private-import`;
  const check = z.object({ allowed: z.boolean(), personal: z.boolean().optional() }).parse(await spaceRequest(target, "GET", path));
  if (personal && !check.personal) throw new Error("Choose a new private capture space. Existing spaces cannot be converted.");
  if (!check.allowed) throw new Error("Import requires a person token and a space only you can read.");
  return async (source: { url: string; title?: string; note?: string; text?: string; tags?: string[] }) => {
    const result = await spaceRequest(target, "POST", path, source);
    return z.object({ status: z.string() }).parse(result).status;
  };
}

export async function importLibrary(target: SpaceTarget, space: string, folder: string) {
  const save = await privateWriter(target, space);
  const items = join(resolve(folder), "items");
  if (!(await lstat(items)).isDirectory()) throw new Error("Expected a Library items directory.");
  const result = { imported: 0, unchanged: 0, skipped: 0, unreadable: 0 };
  for (const item of await readdir(items, { withFileTypes: true })) {
    if (!item.isDirectory() || !item.name.endsWith(".info")) continue;
    let info: z.infer<typeof Info>;
    try {
      const file = await open(join(items, item.name, "info.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!(await file.stat()).isFile()) throw new Error("Expected an item file.");
        info = Info.parse(JSON.parse(await file.readFile("utf8")));
      } finally {
        await file.close();
      }
    } catch {
      result.unreadable++;
      continue;
    }
    const note = info.mediaType === "text" && /^secondary:local\/[a-zA-Z0-9_-]{1,128}$/.test(info.url);
    if (info.deletedAt != null || (!note && !/^https?:\/\//i.test(info.url))) {
      result.skipped++;
      continue;
    }
    const status = await save({ url: info.url, title: info.title || (note ? "Imported note" : undefined),
      note: info.notes ?? undefined, text: info.description ?? undefined, tags: info.tags });
    if (status === "unchanged") result.unchanged++;
    else result.imported++;
  }
  return result;
}

export async function importSessions(target: SpaceTarget, space: string, connector: ChatConnector, folder: string, project: string) {
  const save = await privateWriter(target, space);
  const root = resolve(folder);
  if (!(await lstat(root)).isDirectory()) throw new Error("Expected a session directory.");
  let failure: unknown;
  let imported = 0;
  const result = await readers[connector]({ connector, id: connector, dir: resolve(project) }, {
    root, cursors: memoryCursors(), current: () => !failure,
    async record(url, raw) {
      try {
        const source = ChatOccurrenceSchema.parse(raw);
        const note = [source.yourWords, `${connector} · ${source.at} · ${source.id}`].filter(Boolean).join("\n");
        if (await save({ url, note }) !== "unchanged") imported++;
      } catch (error) {
        failure = error;
        throw error;
      }
    },
  });
  if (failure) throw failure;
  return { ...result, imported };
}
