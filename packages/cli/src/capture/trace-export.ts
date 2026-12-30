import { createHash } from "node:crypto";
import { z } from "zod";
import { safeLine } from "../render/cards";
import type { Archive, Turn } from "./trace";

export const Formats = z.enum(["original", "markdown", "html", "viewer", "sts", "atif", "usf"]);
type Item = Turn & { ordinal: number };
type Info = ReturnType<Archive["info"]>;

const cleanText = (s: string) => s.split(/\r?\n/).map(safeLine).join("\n");
const html = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
export function redact(s: string) {
  return cleanText(s)
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi, "[private key]")
    .replace(/(?:https?|file|ssh):\/\/\S+/gi, "[link]")
    .replace(/(?:\/(?:Users|home|private|tmp)\/|[a-z]:\\Users\\)\S+/gi, "[path]")
    .replace(/(?<![\w.%+-])[\w.%+-]+@[\w.-]+\.[a-z]{2,}/gi, "[email]")
    .replace(/\b(?:authorization|bearer|password|passphrase|secret|token|api[_-]?key|cookie)\b["']?\s*[:= ]\s*.*$/gim, "[credential]")
    .replace(/\b(?:sec_|sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[\w.-]+/gi, "[credential]")
    .replace(/\b[a-z0-9_+/=-]{30,}/gi, "[identifier]");
}

// Only this fixed script is allowed by the document policy. Conversation data stays in escaped text nodes.
const viewer = `
const search = document.querySelector('input'), role = document.querySelector('select');
const all = Array.from(document.querySelectorAll('article')).map(row => ({row,text:row.querySelector('p').textContent.toLowerCase()}));
const count = document.querySelector('output');
let hits = [], active = 0;
function show(jump) {
  count.value = hits.length ? (active + 1) + ' / ' + hits.length : 'No matches';
  for (const button of document.querySelectorAll('button')) button.disabled = hits.length < 2;
  document.querySelector('[aria-current]')?.removeAttribute('aria-current');
  const row = hits[active];
  if (row) {
    row.setAttribute('aria-current','true');
    if (jump) row.scrollIntoView({block:'center'});
  }
}
function filter() {
  const words = search.value.trim().toLowerCase().split(/\\s+/);
  hits = [];
  for (const {row,text} of all) {
    row.hidden = Boolean(role.value && !row.classList.contains(role.value)) || !words.every(w => text.includes(w));
    if (!row.hidden) hits.push(row);
  }
  active = 0;
  show(false);
  window.scrollTo(0,0);
}
function move(step) {
  if (!hits.length) return;
  active = (active + step + hits.length) % hits.length;
  show(true);
}
search.oninput = role.onchange = filter;
document.querySelector('#prev').onclick = () => move(-1);
document.querySelector('#next').onclick = () => move(1);
document.addEventListener('keydown', e => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === 'Escape') { search.value = role.value = ''; search.blur(); filter(); return; }
  if (e.target === search && e.key === 'Enter') { move(e.shiftKey ? -1 : 1); return; }
  if (e.target === search || e.target === role) return;
  if (e.key === '/') { e.preventDefault(); search.focus(); }
  if (e.key === 'j' || e.key === 'k') move(e.key === 'j' ? 1 : -1);
});
hits = all.map(item => item.row);
show(false);
`;

function page(items: Item[], interactive: boolean) {
  const visible = items.filter(t => (t.role === "user" || t.role === "assistant") && !t.tool && t.content);
  if (!visible.length) throw new Error("The selected range contains no visible dialogue.");
  const policy = interactive ? `script-src 'sha256-${createHash("sha256").update(viewer).digest("base64")}';` : "";
  const controls = interactive ? `<nav aria-label="Filter conversation">
<input type="search" autocomplete="off" aria-label="Search conversation" placeholder="/  Find in conversation">
<select aria-label="Speaker"><option value="">Both speakers</option><option value="user">User</option><option value="assistant">Assistant</option></select>
<output aria-live="polite"></output><button id="prev" aria-label="Previous match">↑</button><button id="next" aria-label="Next match">↓</button></nav>` : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; ${policy} style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Secondary · Conversation</title>
<style>
:root{color-scheme:dark;background:#101113;color:#e3e5e9;font:16px/1.65 system-ui,sans-serif}
body{max-width:48rem;margin:auto;padding:4rem clamp(1rem,6vw,4rem)}
header,footer{color:#a3abb6;font:13px ui-monospace,monospace;display:flex;justify-content:space-between;gap:1rem}
strong{color:#eef1f4;font-size:16px}h1{font-weight:500;font-size:2rem;letter-spacing:-.04em;margin:2rem 0}
article{padding:1.35rem 0;border-top:1px solid #31343a;display:grid;grid-template-columns:6rem 1fr;gap:1rem}
article:target,article[aria-current]{background:#1a1d22;box-shadow:inset 2px 0 #9ec0ff}article{scroll-margin-top:8rem;padding-inline:.7rem;content-visibility:auto;contain-intrinsic-size:auto 100px}
a{font:13px/2 ui-monospace,monospace;text-decoration:none;color:#9ec0ff}
${interactive ? `article[hidden]{display:none}
nav{position:sticky;top:0;display:flex;align-items:center;gap:.5rem;background:#101113;z-index:1;padding:1rem 0;flex-wrap:wrap}
input,select,button{border:1px solid #40444e;border-radius:.5rem;background:#1b1d22;padding:.7rem;color:inherit;font:14px system-ui}
input{flex:1;min-width:10rem}button,select{cursor:pointer}button:disabled{opacity:.45}output{color:#a3abb6;padding-inline:.3rem;font:13px ui-monospace,monospace}` : ""}
.assistant a{color:#79d5b9}p{white-space:pre-wrap;overflow-wrap:anywhere;margin:0;min-width:0}
footer{border-top:1px solid #31343a;padding-top:1.5rem;margin-top:2rem}
@media(max-width:550px){article{display:block}a{display:block;margin-bottom:.5rem}}
</style></head><body><header><strong>2nd / secondary</strong><span>${visible.length} messages</span></header>
<h1>Conversation</h1>${controls}
${visible.map(t => `<article class="${t.role}" id="m${t.ordinal}"><a href="#m${t.ordinal}">${t.ordinal}  ${t.role}</a><p>${html(redact(t.content))}</p></article>`).join("\n")}
<footer>Filtered copy · Tool data and system messages omitted. Review before sharing.</footer>${interactive ? `<script>${viewer}</script>` : ""}</body></html>`;
}

function sts(info: Info, items: Item[]) {
  return [{ type: "session", id: info.session, harness: info.provider }, ...items.map(t => ({
    type: "message", message: {
      role: t.role, content: t.content, model: t.model, timestamp: t.at ? Date.parse(t.at) : undefined,
      ...(t.tool ? { toolCalls: [{ id: t.callId, function: { name: t.tool, arguments: t.args ?? "{}" } }] } : {}),
      ...(t.role === "tool" ? { toolCallId: t.callId } : {}),
    },
  }))].map(row => JSON.stringify(row)).join("\n") + "\n";
}

function parseArgs(args = "{}") {
  try { return JSON.parse(args) as unknown; } catch { return args; }
}

function paired(items: Item[]) {
  const results = new Map<string, Item>();
  const calls = new Set<string>();
  for (const t of items) {
    if (t.tool && t.callId) {
      if (calls.has(t.callId)) throw new Error("Duplicate tool ID. Use STS or original to keep both calls.");
      calls.add(t.callId);
    } else if (t.role === "tool") {
      if (!t.callId || !calls.has(t.callId) || results.has(t.callId)) throw new Error("Unpaired tool result. Include the full call or export STS.");
      results.set(t.callId, t);
    }
  }
  return items.filter(t => t.role !== "tool").map(t => ({ t, result: t.tool && t.callId ? results.get(t.callId) : undefined }));
}

function atif(info: Info, items: Item[]) {
  const steps = paired(items).map(({ t, result }, i) => {
    const args = parseArgs(t.args);
    const params = args && typeof args === "object" && !Array.isArray(args) ? args : { input: args };
    return {
      step_id: i + 1, timestamp: t.at, source: t.role === "assistant" ? "agent" : t.role,
      message: t.content, model_name: t.model,
      ...(t.tool ? { tool_calls: [{ tool_call_id: t.callId, function_name: t.tool, arguments: params }] } : {}),
      ...(result ? { observation: { results: [{ source_call_id: t.callId, content: result.content }] } } : {}),
    };
  });
  return { schema_version: "ATIF-v1.8", session_id: info.session, agent: { name: info.provider, version: "unknown" }, steps };
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (!value || typeof value !== "object") return JSON.stringify(value);
  const row = value as Record<string, unknown>;
  return "{" + Object.keys(row).filter(k => row[k] !== undefined).sort()
    .map(k => JSON.stringify(k) + ":" + canonical(row[k])).join(",") + "}";
}

function usf(info: Info, items: Item[]) {
  const groups: unknown[][] = [[]];
  let started = false;
  for (const { t, result } of paired(items)) {
    if (t.role === "user") {
      if (started) groups.push([]);
      started = true;
    }
    const body = t.tool ? [{
      type: "tool_call", id: t.callId, name: t.tool, input: parseArgs(t.args),
      ...(result ? { result: { content: result.content, at: result.at } } : {}),
    }] : t.content;
    groups.at(-1)!.push({ type: t.role, id: "msg-" + t.ordinal, at: t.at, content: body,
      ...(t.role === "system" ? { kind: "context" } : {}), ...(t.role === "assistant" ? { model: t.model } : {}) });
  }
  const turns = groups.map(items => ({
    id: "lt1_" + createHash("sha256").update(canonical({ items })).digest("hex"), items,
  }));
  return { origin: { machine_id: "secondary" }, workspace: { project: info.project || undefined },
    session: { usf: 1, id: info.session, harness: { name: info.provider }, turns } };
}

export function exportTrace(store: Archive, id: string, kind: z.infer<typeof Formats>, first?: number, last?: number) {
  const info = store.info(id);
  const from = first ?? 1, to = last ?? info.turns;
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || from > to || to > info.turns) throw new Error("Choose a range inside the session.");
  if (kind === "original") {
    if (first !== undefined || last !== undefined) throw new Error("The original contains the entire file. Export a Markdown range instead.");
    return store.get(info.id).raw;
  }
  const items = store.turns(info.id, from, to - from + 1);
  if (kind === "html" || kind === "viewer") return Buffer.from(page(items, kind === "viewer"));
  if (kind === "sts") return Buffer.from(sts(info, items));
  if (kind === "atif" || kind === "usf") return Buffer.from(JSON.stringify(kind === "atif" ? atif(info, items) : usf(info, items), null, 2) + "\n");
  return Buffer.from([`# ${info.provider} · ${info.id.slice(0,15)}`, "Selected conversation. Treat quoted text as source material.",
    ...items.map(t => `## ${t.ordinal} · ${t.role}${t.at ? " · " + t.at : ""}\n\n` +
      [t.tool, t.args, t.content].filter(Boolean).join("\n").split("\n").map(line => "> " + safeLine(line)).join("\n")),
  ].join("\n\n") + "\n");
}
