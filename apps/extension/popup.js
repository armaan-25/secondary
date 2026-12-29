const el = id => document.getElementById(id);
const native = message => chrome.runtime.sendNativeMessage("org.secondary.bookmarks", message);
const show = (message = "", error = false) => {
  el("status").textContent = message;
  el("status").classList.toggle("error", error);
};
const options = { permissions: ["bookmarks"] };
let tab, account;
const selected = () => account.destinations[el("space").selectedIndex];
const address = () => ({ server: account.server, space: selected().space, scope: selected().scope });
const name = dest => dest.title === dest.space ? dest.space : dest.title + " · " + dest.space;
const audience = dest => dest.readers.length === 1 ? "Only you" : "Shared with " + dest.readers.join(", ");
function update() {
  const dest = selected();
  el("spaceName").textContent = name(dest);
  el("audience").textContent = audience(dest);
  el("watch").textContent = "Watch folder → " + name(dest);
  show();
}

async function showWatch() {
  const { watch, delivery } = await chrome.storage.local.get(["watch", "delivery"]);
  el("stop").hidden = !watch;
  el("options").hidden = true;
  el("configure").hidden = !account?.destinations?.length;
  el("automatic").hidden = !el("folders").hidden || (!watch && el("configure").hidden);
  const active = watch && watch.server === account?.server && account.destinations.some(d => d.scope === watch.scope);
  const result = delivery?.scope === watch?.scope ? delivery?.message : "";
  el("watching").textContent = watch
    ? (active ? "" : "Paused · ") + watch.label + " → " + watch.space + (watch.tag ? " · #" + watch.tag : "") + (result ? " · " + result : "")
    : "";
  el("state").textContent = !watch ? "Off" : active ? "On" : "Paused";
}

async function open() {
  await showWatch();
  try { account = await native({ type: "list" }); }
  catch {
    el("server").textContent = "Setup";
    el("setup").hidden = false;
    el("command").textContent = "node packages/cli/dist/index.js space browser " + chrome.runtime.id;
    return;
  }
  if (account.error || !account.destinations.length) {
    el("server").textContent = "Disconnected";
    show(account.error || "You need editor access to a space.", true);
    return;
  }
  el("server").textContent = account.person + " · " + new URL(account.server).host;
  el("server").title = account.server;
  el("server").parentElement.classList.add("online");
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const eligible = /^https?:\/\//i.test(tab?.url ?? "");
  if (!eligible) el("action").textContent = "Open a web page to save it";
  else el("save").title = tab.title || tab.url;
  el("save").disabled = el("details").disabled = !eligible;
  const { last } = await chrome.storage.local.get("last");
  account.destinations.sort((a, b) => a.readers.length - b.readers.length);
  for (const d of account.destinations) {
    el("space").add(new Option(name(d), d.space, false, last?.server === account.server && last.scope === d.scope));
  }
  el("destination").hidden = el("editor").hidden = false;
  update();
  await showWatch();
}

el("space").onchange = update;
el("details").onclick = () => {
  const fields = el("fields");
  fields.hidden = !fields.hidden;
  el("details").setAttribute("aria-expanded", String(!fields.hidden));
  if (!fields.hidden) el("note").focus();
};
document.addEventListener("keydown", event => {
  if (event.key === "Enter" && !event.repeat && !event.isComposing && !el("editor").hidden &&
      (event.target === document.body || event.target === document.documentElement)) {
    event.preventDefault();
    el("save").click();
  }
});
el("quote").onclick = async () => {
  try {
    const [result] = await chrome.scripting.executeScript({ target: { tabId: tab.id },
      func: () => ({ url: location.href, text: window.getSelection()?.toString().trim().slice(0, 4000) }) });
    if (result.result?.url !== tab.url) return show("Page changed. Reopen Secondary.", true);
    if (!result.result.text) return show("Highlight text on the page first.", true);
    el("note").value = [el("note").value, result.result.text].filter(Boolean).join("\n").slice(0, 4000);
    show();
  } catch { show("This page does not allow selection capture.", true); }
};

el("editor").onsubmit = async event => {
  event.preventDefault();
  if (el("save").disabled || el("editor").hidden) return;
  const target = address();
  const tags = el("tags").value.split(",").map(s => s.trim().replace(/^#/, "")).filter(Boolean);
  el("save").disabled = el("space").disabled = el("automatic").disabled = true;
  show("Saving…");
  try {
    const result = await native({ type: "save", ...target, url: tab.url, title: tab.title?.slice(0, 500) || "",
      note: el("note").value, tags });
    if (result.error) return show(result.error, true);
    await chrome.storage.local.set({ last: target });
    show((result.status === "unchanged" ? "Already saved in " : "Saved to ") + name(selected()) + ".");
  } catch { show("Could not reach the CLI. Reopen Secondary to retry.", true); }
  finally { el("save").disabled = el("space").disabled = el("automatic").disabled = false; }
};

el("automatic").onclick = async () => {
  el("automatic").hidden = el("editor").hidden = true;
  el("back").hidden = el("folders").hidden = false;
  if (el("configure").hidden) return;
  show();
  el("choose").hidden = false;
  if (await chrome.permissions.contains(options)) await listFolders();
};
async function backToPage() {
  el("back").hidden = el("folders").hidden = true;
  el("editor").hidden = el("destination").hidden;
  if (!el("editor").hidden) show();
  await showWatch();
}
el("back").onclick = backToPage;

async function listFolders() {
  try {
    const folders = el("folder");
    folders.replaceChildren(new Option("Choose a folder…", ""));
    function add(nodes, path) {
      for (const node of nodes) {
        if (node.url) continue;
        const title = path ? path + " / " + node.title : node.title;
        if (title) folders.add(new Option(title, node.id));
        add(node.children ?? [], title);
      }
    }
    add(await chrome.bookmarks.getTree(), "");
    el("choose").hidden = true;
    el("options").hidden = false;
  } catch { show("Could not open bookmark folders.", true); }
}

el("choose").onclick = async () => {
  if (!await chrome.permissions.request(options)) return show("Folder access was declined.", true);
  await listFolders();
};

el("watch").onclick = async () => {
  const folder = el("folder");
  if (!folder.value) return show("Choose one folder to watch.", true);
  const tag = el("watchTag").value.trim().replace(/^#/, "").toLowerCase().replace(/[\s_]+/g, "-");
  if (tag && !/^[a-z0-9][a-z0-9-]{0,39}$/.test(tag)) return show("Choose one tag with letters, numbers and hyphens.", true);
  await chrome.storage.local.set({ watch: { ...address(), folder: folder.value, label: folder.selectedOptions[0].text, tag } });
  await chrome.storage.local.remove("delivery");
  await chrome.action.setBadgeText({ text: "" });
  await backToPage();
  show("Watching new links for " + name(selected()) + ".");
};

el("stop").onclick = async () => {
  await chrome.storage.local.remove(["watch", "delivery"]);
  await chrome.permissions.remove(options);
  await chrome.action.setBadgeText({ text: "" });
  await backToPage();
  show("Stopped. Existing saves are unchanged.");
};

open().catch(() => show("Reopen Secondary and check your CLI login.", true));
