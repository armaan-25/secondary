// The viewer's shell: raw keys in, frames out, and the only place effects run. Each key goes through
// `reduce` (model.ts); what comes back is drawn with `frame` (view.ts), and its effect, a write, a
// new source, tags, a tag rename, an invite, a route consent, stop or withdrawal, a token
// revocation, a reload, a link to open or quitting, is carried out here. After every write
// the spaces load again, so the screen shows what the server now holds. A refusal such as stale_base
// shows its code and message in the path bar, and nothing else changes.
import { execFile, spawn } from "node:child_process";
import { configuredProviders } from "../capture/native";
import { setupPage, fullDiskAccess } from "./integrations";
import { acknowledge, exportDirectory, hiddenSources, organizeSource, post, report, visit } from "../collaboration";
import { changeCapture, openCapture, stopLocal } from "../capture/state";
import { boundSpace, findBinding } from "../binding";
import { copyCommand } from "../config";
import { copiedUpTo, setProject, syncCopy } from "../folder-sync";
import { registerCopy, savedServers, savedTarget, selectServer } from "../space-config";
import { clean } from "../render/cards";
import { parseInput } from "../render/input";
import { personId, readOwner, serverDataDir } from "../serve";
import { cloudflareDir } from "../cloudflare";
import { createInvite, hostKeeps, serverBase, type SpaceTarget } from "../space-client";
import { addSource, changedSpace, consentRoute, loadShared, localServer, renameSpace, renameTag, revokeToken, sendWrite, setMemberRole, type SharedSpace, stopRoute, tagSource, withdraw, withdrawRoute } from "./data";
import { directoryAt, type Effect, hostingMenu, initial, type Launch, loaded, type Project, reduce, spaceAt, type State } from "./model";
import { counted, screenStyle } from "./theme";
import { type Arrival, frame, type Screen } from "./view";

/** Web links open in the browser. Nothing else is opened. */
function openLink(url: string): void {
  if (!/^https?:\/\//i.test(url)) return;
  const child = spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], { detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
}

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * This project's space: the nearest `.secondary.json` above the folder browse started in, when it
 * names this server, and how far its folder copy has caught up. A missing, malformed or foreign
 * binding, or a copy state that can't be read, shows nothing here: browse only reports on them, and
 * `secondary sync` is where they fail with their reason.
 */
async function readProject(target: SpaceTarget): Promise<Project | null> {
  try {
    const binding = await findBinding(process.cwd());
    if (!binding) return null;
    const space = boundSpace(binding, target);
    if (!binding.folder) return { space, folder: null, copied: null };
    return { space, folder: clean(binding.folder), copied: await copiedUpTo(target, binding).catch(() => null) };
  } catch {
    return null;
  }
}

async function readAll(target: SpaceTarget) {
  const [shared, project] = await Promise.all([loadShared(target), readProject(target)]);
  applyLocal(target, shared);
  return { ...shared, project };
}

function applyLocal(target: SpaceTarget, shared: { me: string; spaces: SharedSpace[] }) {
  const hasRoutes = shared.spaces.some(space => space.routes.some(route => route.publisher === shared.me));
  const store = hasRoutes ? openCapture(target.url) : null;
  try {
    for (const space of shared.spaces) {
      space.hidden = hiddenSources(target, shared.me, space.name);
      for (const route of space.routes) {
        const local = store?.get(route.id);
        if (local?.self === shared.me && local.space === space.name && (local.state === "paused" || local.state === "on")) route.local = local.state;
      }
    }
  } finally { store?.close(); }
}

export async function browse(login: SpaceTarget | null, signal?: AbortSignal, notice?: string): Promise<Launch | undefined> {
  const input = process.stdin;
  const output = process.stdout;
  if (!input.isTTY || !output.isTTY) throw new Error("secondary browse needs a terminal. For scripts, use `secondary add`, `search` and `context`.");
  /** An unreachable server fails here, before the screen is taken, so its message shows plainly. */
  async function start(login: SpaceTarget): Promise<State> {
    const first = await readAll(login);
    const visible = first.spaces.filter(space => space.browse);
    const address = serverBase(login.url);
    const alternatives = signal || process.env.SECONDARY_SPACE_URL || process.env.SECONDARY_SPACE_TOKEN
      ? [] : (await savedServers()).filter(url => url !== address);
    const server = {
      address: clean(address), alternatives, directory: clean(process.cwd()),
      local: localServer(login),
      serving: Boolean(signal),
    };
    const next: State = { ...initial(first.me, first.spaces, first.tokens, first.project), server,
      integration: { mac: process.platform === "darwin", configured: configuredProviders(process.env) } };
    if (visible.length) {
      try {
        next.seen = visit(login, first.me, visible);
      } catch {
        next.status = " Could not save the visit. Update badges are unavailable.";
      }
    }
    return next;
  }
  let target: SpaceTarget;
  let state: State = { ...initial("", []), hosting: hostingMenu(), status: notice ?? "" };
  if (login) {
    target = login;
    state = await start(login);
    if (notice) state = { ...state, hosting: hostingMenu(), status: notice };
  }
  let launch: Launch | undefined;
  if (signal?.aborted) return;
  const theme = screenStyle(!process.env.NO_COLOR);
  const screen = (): Screen => ({ width: output.columns || 100, height: output.rows || 30 });
  const mouseOn = "\x1b[?1000h\x1b[?1006h";
  const mouseOff = "\x1b[?1006l\x1b[?1000l";
  const SYNC_ON = "\x1b[?2026h";
  const SYNC_OFF = "\x1b[?2026l";
  let closed = false;
  let arrival: Arrival | undefined;
  let animation: NodeJS.Timeout | undefined;

  /** Changes that land together share one repaint: a paste arrives as one key per character. */
  let queued = false;
  const draw = () => {
    if (queued) return;
    queued = true;
    setImmediate(() => {
      queued = false;
      if (closed) return;
      output.write(`${SYNC_ON}${theme.base}\x1b[H\x1b[2J${frame(state, screen(), theme, Date.now(), arrival)}${SYNC_OFF}`);
    });
  };

  const told = (status: string) => {
    state = { ...state, status: ` ${status}` };
  };
  const reload = async () => {
    state = loaded(state, await readAll(target));
  };

  /** Carries out one effect. A failure shows in the path bar; the screen keeps what it had. */
  const run = async (effect: Effect): Promise<void> => {
    switch (effect.type) {
      case "prepareHost": {
        const owner = await readOwner(effect.host === "local" ? serverDataDir() : cloudflareDir());
        if (closed || !state.hosting) return;
        state = { ...state, status: "", hosting: { ...state.hosting, step: owner ? "confirm" : "name",
          name: owner ? clean(owner.name) : "", space: owner?.space ?? "" } };
        return;
      }
      case "loginCloudflare":
      case "launch":
        launch = effect;
        return done();
      case "role":
        await setMemberRole(target, effect.space, effect.member, effect.role);
        await reload();
        return told(`${effect.member} · ${effect.role} in ${effect.space}`);
      case "organize": {
        organizeSource(target, state.me, effect.space, effect.source, effect.action);
        const spaces = state.spaces.map(space => space.name === effect.space
          ? { ...space, hidden: hiddenSources(target, state.me, space.name) } : space);
        state = loaded(state, { me: state.me, spaces });
        return told(effect.action === "trash" ? "In local Trash for 30 days." : effect.action === "block" ? "Blocked in Browse on this device." : "Restored in Browse.");
      }
      case "capture": {
        changeCapture(target.url, { person: state.me, spaces: state.spaces.map(s => s.name) }, effect.space, effect.route, effect.action);
        await reload();
        return told(effect.action === "pause" ? "Reading and delivery paused on this device." : "Resumed. Skipped messages from the pause.");
      }
      case "server": {
        if (!state.server?.alternatives?.includes(effect.address)) throw new Error("Choose a saved server.");
        const login = await savedTarget({ ...process.env, SECONDARY_SPACE_URL: effect.address });
        const next = await start(login);
        if (closed) return;
        await selectServer(login);
        target = login;
        state = next;
        return told("Using " + clean(effect.address) + ". Restart your agents to switch their connection.");
      }
      case "project": {
        const binding = await setProject(target, process.cwd(), effect.space, effect.folder);
        try {
          await registerCopy(target.url, binding.file, Boolean(binding.folder));
          if (binding.folder) await syncCopy(target, binding);
        } catch (error) {
          throw new Error("Project saved. Copy setup failed. Run sync here. " + reason(error));
        } finally {
          state = { ...state, project: await readProject(target) };
        }
        return told(binding.folder ? "Local copy updated in " + clean(binding.folder)
          : effect.folder === null ? "Copy off. Existing files kept." : "This project now uses " + effect.space + ".");
      }
      case "export":
        await exportDirectory(target, effect.space, effect.directory, effect.path);
        return told("Wrote " + clean(effect.path));
      case "report": {
        try {
          const result = await report(target, effect.space, { ...effect.request, peek: true });
          if (closed || state.panel?.request !== effect.request) return;
          if (effect.request.type === "catchup" && result.through !== undefined) {
            acknowledge(target, state.me, effect.space, result.through);
            state = { ...state, seen: { ...state.seen, [effect.space]: Math.max(state.seen?.[effect.space] ?? 0, result.through) } };
          }
          state = { ...state, panel: { ...state.panel!, result } };
        } catch (error) {
          if (state.panel?.request !== effect.request) return;
          state = { ...state, panel: undefined };
          throw error;
        }
        return;
      }
      case "contribute": {
        const saved = await post(target, effect.space, effect.action, effect.value, effect.source);
        if (effect.action === "private") return told("Private note saved on this device. P to view.");
        await reload();
        return told(`${saved.status} · ${saved.id} · ${effect.space}`);
      }
      case "quit":
        return done();
      case "open":
        return openLink(effect.url);
      case "setupIntegration": {
        const selection = state.integration;
        const page = setupPage(selection ?? {}, effect.action === "existing");
        if (effect.action === "copy") return told(copyCommand(page) ? "Setup link copied." : "Clipboard unavailable.");
        const [bin, ...args] = process.platform === "win32" ? ["rundll32.exe", "url.dll,FileProtocolHandler"] :
          [process.platform === "darwin" ? "open" : "xdg-open"];
        const opened = await new Promise<boolean>(resolve => {
          execFile(bin!, [...args, page], { timeout: 8000, windowsHide: true }, error => resolve(!error));
        });
        if (state.integration !== selection || !state.look || state.cursor.at !== "integrations") return;
        return told(opened ? page === fullDiskAccess ? "Opened System Settings." : "Opened setup in your browser."
          : "Could not open setup. Press c to copy the link.");
      }
      case "reload":
        await reload();
        return told("Reloaded.");
      case "write": {
        const written = await sendWrite(target, effect.space, effect.body);
        await reload();
        return told(`${written.status.replace(/^./, (c) => c.toUpperCase())} ${written.entryId} v${written.version}.`);
      }
      case "addSource": {
        const added = await addSource(target, effect.space, effect.source);
        await reload();
        return told(`${added.status === "added" ? "Added" : added.status === "noted" ? "Updated" : "Already had"} ${added.source.title} in ${effect.space}.`);
      }
      case "withdraw": {
        const { status, citedBy, retained } = await withdraw(target, effect.space, effect.source);
        await reload();
        const done = retained ? `Withdrawn. ${hostKeeps(retained)}` : "Withdrawn and erased.";
        return told(`${status === "erasing" ? `Withdrawn. The server is still erasing its text: \`secondary space withdraw ${effect.space} ${effect.source}\` finishes it.` : done}${citedBy.length ? ` ${citedBy.length} ${citedBy.length === 1 ? "entry" : "entries"} citing it moved to Review.` : ""}`);
      }
      case "renameSpace": {
        const renamed = await renameSpace(target, effect.space, effect.title);
        await reload();
        return told(`Renamed to ${renamed.title}  ·  Space ID ${renamed.name}`);
      }
      case "renameTag": {
        const renamed = await renameTag(target, effect.space, effect.from, effect.to);
        await reload();
        return told(renamed.status === "renamed" ? `Renamed #${effect.from} to #${effect.to} on ${renamed.sources} ${renamed.sources === 1 ? "source" : "sources"}.` : `Nothing has #${effect.from} now. Nothing changed.`);
      }
      case "tag": {
        const tagged = await tagSource(target, effect.space, effect.source, { add: effect.add, remove: effect.remove });
        await reload();
        const tags = tagged.source.tags.map((tag) => `#${tag}`).join(" ");
        return told(tagged.status === "unchanged" ? "The tags didn't change." : `${tagged.source.title || tagged.source.url} is tagged ${tags || "with nothing now"}.`);
      }
      case "invite": {
        const invite = await createInvite(target, { id: personId(effect.name), name: effect.name }, [effect.space]);
        state = { ...state, status: "", invite: { ...invite, name: effect.name, space: effect.space } };
        return;
      }
      case "copyInvite": {
        const { invite } = state;
        if (!invite) return;
        const command = invite[effect.command];
        const copied = copyCommand(command);
        state = { ...state, invite: { ...invite, manual: copied ? undefined : command } };
        return told(copied ? effect.command === "install" ? "Copied install and join command" : "Copied join command"
          : "Clipboard unavailable. Copy this command manually.");
      }
      case "stopRoute": {
        const route = await stopRoute(target, effect.space, effect.route);
        const here = stopLocal(target.url, route.id);
        await reload();
        return told(`Stopped “${route.label || route.channel}”. What it shared stays until it's withdrawn.${here ? " This Mac stopped reading it." : ""}`);
      }
      case "withdrawRoute": {
        const taken = await withdrawRoute(target, effect.space, effect.route);
        stopLocal(target.url, effect.route);
        await reload();
        const what = `${counted(taken.messages.length, "message", "messages")} and ${counted(taken.sources.length, "source", "sources")}`;
        return told(`${taken.status === "withdrawn" ? `Stopped and took back ${what}.` : "Stopped. It had shared nothing to take back."}${taken.retained ? ` ${hostKeeps(taken.retained)}` : ""}`);
      }
      case "consent": {
        const route = await consentRoute(target, effect.space, effect.route, effect.version);
        await reload();
        return told(route.status === "active" ? `You consented to version ${effect.version}. The route is on.` : `You consented to version ${effect.version}. It waits for ${route.participants.filter((p) => route.consents[p] !== route.version).join(" and ")}.`);
      }
      case "revoke": {
        await revokeToken(target, effect.token);
        await reload();
        return told(`Revoked ${effect.token}. Its next request fails.`);
      }
    }
  };

  const announce = (id: string, step = process.env.SECONDARY_MOTION === "off" || process.env.NO_COLOR ? 2 : 0) => {
    clearTimeout(animation);
    arrival = step < 3 ? { id, step } : undefined;
    draw();
    if (arrival) animation = setTimeout(() => announce(id, step + 1), [160, 240, 8000][step]);
  };

  // Only an idle local home screen follows the selected space. A keypress or
  // server switch during the request invalidates its snapshot.
  let checking = false;
  let retryAt = 0;
  const follow = async () => {
    if (closed || checking || pending || !state.server?.local || state.cursor.at !== "directory" ||
        state.ask || state.panel || state.invite || state.hosting || state.help || Date.now() < retryAt) return;
    const before = state;
    const space = spaceAt(before);
    if (!space) return;
    checking = true;
    try {
      const next = await changedSpace({ ...target, timeoutMs: 3000 }, space);
      if (closed || pending || state !== before || !next) return;
      applyLocal(target, { me: state.me, spaces: [next] });
      state = loaded(state, { me: state.me, spaces: state.spaces.map(s => s === space ? next : s) });
      const existing = new Set(space.sources.map(source => source.id));
      const items = directoryAt(state)?.items ?? [];
      for (let i = items.length - 1; i >= 0; i--) {
        const item = items[i]!;
        if (item.kind === "source" && !existing.has(item.source.id)) return announce(item.source.id);
      }
      draw();
    } catch {
      // A manual reload still reports the error. Avoid retrying a stopped server every second.
      retryAt = Date.now() + 15_000;
    } finally {
      checking = false;
    }
  };
  const updates = setInterval(follow, 1500);
  let finish: () => void = () => {};
  const done = () => {
    if (closed) return;
    closed = true;
    clearInterval(updates);
    clearTimeout(animation);
    signal?.removeEventListener("abort", done);
    input.off("data", onData);
    output.off("resize", draw);
    input.setRawMode(false);
    input.pause();
    output.write(`${mouseOff}\x1b[0m\x1b[?25h\x1b[?1049l`);
    finish();
  };

  let pending = 0;
  let changing = false;
  const onData = (data: Buffer) => {
    for (const event of parseInput(data.toString("utf8"))) {
      if (closed) return;
      if (event.type === "mouse" && event.action !== "wheelUp" && event.action !== "wheelDown") continue;
      const key = event.type === "key" ? event : { name: event.action === "wheelUp" ? "up" : "down" };
      if (changing && !(event.type === "key" && event.ctrl && event.name === "c")) continue;
      clearTimeout(animation);
      arrival = undefined;
      const next = reduce(state, key);
      state = next.state;
      if (next.effect) {
        const hosting = next.effect.type === "prepareHost" || next.effect.type === "launch" || next.effect.type === "loginCloudflare";
        const exclusive = hosting || next.effect.type === "server" || next.effect.type === "project" || next.effect.type === "invite";
        if (exclusive && pending) {
          told("Wait for the current action to finish, then try again.");
          continue;
        }
        if (exclusive) {
          changing = true;
          told(hosting ? "Checking setup…" : next.effect.type === "server" ? "Connecting…" : next.effect.type === "invite" ? "Creating invite…" : "Saving project…");
        }
        pending++;
        run(next.effect)
          .catch((error: unknown) => told(clean(reason(error))))
          .finally(() => { pending--; if (exclusive) changing = false; draw(); });
      }
    }
    draw();
  };

  await new Promise<void>((resolve) => {
    finish = resolve;
    signal?.addEventListener("abort", done, { once: true });
    output.write("\x1b[?1049h\x1b[?25l" + mouseOn);
    input.setRawMode(true);
    input.on("data", onData);
    output.on("resize", draw);
    input.resume();
    draw();
  });
  return launch;
}
