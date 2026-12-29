// One explicitly chosen folder, no scan of its existing contents or other tabs.
async function capture(id, parentId) {
  const { watch } = await chrome.storage.local.get("watch");
  if (!watch || parentId !== watch.folder) return;
  let message, failed;
  try {
    const [node] = await chrome.bookmarks.get(id);
    if (!node?.url || node.parentId !== watch.folder) return;
    const result = await chrome.runtime.sendNativeMessage("org.secondary.bookmarks", {
      type: "save", server: watch.server, scope: watch.scope, space: watch.space,
      url: node.url, title: node.title.slice(0, 500), tags: watch.tag ? [watch.tag] : [],
    });
    message = result.error || (result.status === "unchanged" ? "Already saved" : "Last save succeeded");
    failed = Boolean(result.error);
  } catch {
    message = "Delivery failed. Reopen the page to save it manually.";
    failed = true;
  }
  const current = (await chrome.storage.local.get("watch")).watch;
  if (current?.scope !== watch.scope || current.folder !== watch.folder || current.tag !== watch.tag) return;
  await chrome.storage.local.set({ delivery: { scope: watch.scope, message } });
  await chrome.action.setBadgeText({ text: failed ? "!" : "" });
}

const changed = (id, node) => capture(id, node.parentId);
function listen() {
  chrome.bookmarks?.onCreated.addListener(changed);
  chrome.bookmarks?.onMoved.addListener(changed);
}
listen();
chrome.permissions.onAdded.addListener(({ permissions }) => {
  if (permissions?.includes("bookmarks")) listen();
});
chrome.permissions.onRemoved.addListener(({ permissions }) => {
  if (permissions?.includes("bookmarks")) chrome.storage.local.remove(["watch", "delivery"]);
});
