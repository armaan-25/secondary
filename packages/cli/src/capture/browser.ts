// Chrome launches a short-lived CLI process for each native message. Only the
// signed-in CLI knows how to reach the server or where the login lives.
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { endianness, homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { normalizeTags, scrubText } from "@secondary/knowledge";
import { z } from "zod";
import { cliArgv, configPath, shellWord } from "../config";
import { serverBase, SpaceError } from "../space-client";
import { savedTarget } from "../space-config";
import { destinations, publicBookmark, sendBookmarks } from "./bookmarks";

const HOST = "org.secondary.bookmarks";
const ORIGIN = /^chrome-extension:\/\/[a-p]{32}\/$/;
const Request = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("list") }),
  z.strictObject({
    type: z.literal("save"), server: z.string(), space: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
    scope: z.string().length(64), url: z.string().max(4000), title: z.string().max(500).optional(),
    note: z.string().max(4000).optional(), tags: z.array(z.string().max(80)).max(20).default([]),
  }),
]);

async function handle(raw: unknown) {
  const request = Request.safeParse(raw);
  if (!request.success) return { error: "Invalid bookmark request." };
  const input = request.data;
  const target = await savedTarget(process.env);
  const server = serverBase(target.url);
  if (input.type === "list") return { server, ...await destinations(target) };
  if (input.server !== server) return { error: "Server changed. Review the destination again." };
  const item = publicBookmark(input.url, input.title);
  if (!item) return { error: "Choose a public web link without credentials." };
  const tags = normalizeTags(input.tags);
  if (!tags.ok) return { error: "Use short tags with letters, digits or hyphens." };
  const choices = await destinations(target);
  if (!choices.destinations.some(d => d.space === input.space && d.scope === input.scope))
    return { error: "Space access changed. Review the readers and choose the space again." };
  const note = input.note?.trim();
  const [result] = await sendBookmarks(target, input, "browser", [
    { ...item, tags: tags.tags, ...(note && { note: scrubText(note) }) },
  ]);
  if (!result || result.status === "refused") return { error: result?.code === "withdrawn" ? "This link was withdrawn." : "Save refused. Check the link and tags." };
  return result;
}

// sendNativeMessage keeps stdin open while it awaits the first reply.
async function readMessage() {
  let frame = Buffer.alloc(0);
  for await (const chunk of process.stdin) {
    frame = Buffer.concat([frame, chunk]);
    if (frame.length < 4) continue;
    const size = endianness() === "LE" ? frame.readUInt32LE() : frame.readUInt32BE();
    if (!size || size > 65536 || frame.length > size + 4) break;
    if (frame.length === size + 4) return JSON.parse(frame.subarray(4).toString("utf8"));
  }
  throw new Error("Incomplete native message.");
}

export async function browserHost(origin: string) {
  if (!ORIGIN.test(origin)) throw new Error("Expected a Chrome extension origin.");
  let response: unknown;
  try {
    response = await handle(await readMessage());
  } catch (err) {
    response = { error: err instanceof SpaceError && err.code === "audience_changed"
      ? "Space access changed. Review the readers and choose the space again."
      : "Check your Secondary server and person login." };
  }
  const message = Buffer.from(JSON.stringify(response));
  const length = Buffer.alloc(4);
  if (endianness() === "LE") length.writeUInt32LE(message.length);
  else length.writeUInt32BE(message.length);
  process.stdout.write(Buffer.concat([length, message]));
}

export async function registerBrowser(id: string, browser: "chrome" | "chromium", remove: boolean) {
  if (!/^[a-p]{32}$/.test(id)) throw new Error("Use the 32-letter ID from the unpacked extension.");
  if (!["darwin", "linux"].includes(process.platform)) throw new Error("Browser setup supports macOS and Linux.");
  const origin = "chrome-extension://" + id + "/";
  const base = process.platform === "darwin"
    ? join(homedir(), "Library", "Application Support", browser === "chrome" ? "Google/Chrome" : "Chromium")
    : join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), browser === "chrome" ? "google-chrome" : "chromium");
  const folder = join(base, "NativeMessagingHosts");
  const manifest = join(folder, HOST + ".json");
  const path = join(folder, HOST + ".sh");
  const previous = await readFile(manifest, "utf8").catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  const marker = "#!/bin/sh\n# Secondary browser host\n";
  const script = await readFile(path, "utf8").catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (script !== null && !script.startsWith(marker)) throw new Error("Unrecognized native launcher. Left unchanged.");
  if (previous !== null) {
    const existing = JSON.parse(previous);
    if (existing.path !== path || existing.allowed_origins?.length !== 1 || existing.allowed_origins[0] !== origin)
      throw new Error("A different browser host is already registered here. Remove it first.");
  }
  if (remove) {
    if (previous === null) throw new Error("No registered browser host here.");
    await rm(manifest);
    await rm(path, { force: true });
    return { removed: browser };
  }
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const launcher = [
    marker.trimEnd(), '[ "$1" = ' + shellWord(origin) + ' ] || exit 1',
    "unset SECONDARY_SPACE_URL SECONDARY_SPACE_TOKEN",
    "export SECONDARY_CONFIG=" + shellWord(resolve(configPath())),
    "exec " + cliArgv().map(shellWord).join(" ") + ' space browser-host "$1"', "",
  ].join("\n");
  const descriptor = { name: HOST, description: "Save bookmarks to Secondary", path, type: "stdio", allowed_origins: [origin] };
  for (const [file, data, mode] of [[path, launcher, 0o700], [manifest, JSON.stringify(descriptor), 0o600]] as const) {
    const tmp = file + "." + process.pid;
    await writeFile(tmp, data, { mode, flag: "wx" });
    try { await rename(tmp, file); } finally { await rm(tmp, { force: true }); }
  }
  return { browser, manifest, next: "Open the extension and choose a space." };
}
