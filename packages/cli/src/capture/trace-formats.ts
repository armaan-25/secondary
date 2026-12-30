import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import type { TraceData, Turn } from "./trace";

type Row = Record<string, unknown>;
const obj = (v: unknown): Row => v && typeof v === "object" && !Array.isArray(v) ? v as Row : {};
const str = (...vals: unknown[]) => vals.find((s): s is string => typeof s === "string" && Boolean(s)) ?? "";
const array = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
const rows = (v: unknown) => array(v).map(obj);
const content = (v: unknown): string => typeof v === "string" ? v :
  Array.isArray(v) ? v.map(item => content(item)).filter(Boolean).join("\n")
  : str(obj(v).text, obj(v).value, obj(v).output, obj(v).kind === "text" ? obj(v).data : undefined);
const asJson = (v: unknown) => typeof v === "string" ? v : JSON.stringify(v ?? {});
const roleOf = (s: string): Turn["role"] | undefined => {
  if (["user", "human", "request"].includes(s)) return "user";
  if (["assistant", "agent", "model", "grok", "ai", "response", "gemini"].includes(s)) return "assistant";
  if (["tool", "toolResult", "tool_result", "function_call_output", "custom_tool_call_output"].includes(s)) return "tool";
  if (s === "system" || s === "developer") return "system";
};
function timestamp(value: unknown) {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const d = new Date(typeof value === "number" && value < 1e11 ? value * 1000 : value);
  return Number.isFinite(+d) ? d.toISOString() : undefined;
}

function parse(raw: Buffer): unknown {
  if (!isUtf8(raw)) throw new Error("Sessions must be UTF-8 JSON or JSONL.");
  const source = raw.toString("utf8").replace(/^\uFEFF/, "");
  try { return JSON.parse(source); } catch {
    try { return source.split(/\r?\n/).filter(s => s.trim()).map(s => JSON.parse(s)); }
    catch { throw new Error("Invalid JSON or JSONL. Export a complete, finished session."); }
  }
}

const activity = (r: Row) => Boolean(r.title && r.time && (r.safeHtml || r.header === "Gemini Apps"));
const conversation = (r: Row) => r.mapping || r.chat_messages || r.responses || r.messages || r.steps ||
  r.contents || r.requests || r.nativeSessionId || Array.isArray(r.conversation) || obj(r.session).usf || activity(r);

function collection(value: unknown) {
  const root = obj(value);
  const entries = rows(root.conversations ?? value);
  if (!entries.length || !entries.every(conversation)) {
    throw new Error("Expected an array of conversations. For one session, use trace import directly.");
  }
  return entries;
}

export function inspectCollection(raw: Buffer) {
  return collection(parse(raw)).map((row, i) => ({
    number: i + 1, title: str(row.title, row.name, obj(row.conversation).title, obj(row.session).title, row.id, row.uuid, "Untitled"),
  }));
}

export function selectSession(raw: Buffer, number: number) {
  const entry = collection(parse(raw))[number - 1];
  if (!entry) throw new Error("Choose a conversation number returned by trace inspect.");
  return Buffer.from(JSON.stringify(entry));
}

function activePath(root: Row) {
  const nodes = obj(root.mapping);
  const result: Row[] = [];
  const seen = new Set<string>();
  let key = str(root.current_node);
  if (!key) throw new Error("ChatGPT export needs current_node to select the active branch.");
  while (key) {
    if (seen.has(key) || !Object.hasOwn(nodes, key)) throw new Error("Broken conversation branch.");
    seen.add(key);
    const node = obj(nodes[key]);
    if (node.message) result.push(obj(node.message));
    key = str(node.parent);
  }
  return result.reverse();
}

function eventFormat(stream: Row[]) {
  for (const row of stream) {
    const type = str(row.type);
    if (type === "context.append_message") return "kimi";
    if (type === "USER_INPUT" || type === "PLANNER_RESPONSE") return "antigravity";
    if (type === "user/message" || type === "assistant/message") return "deepseek";
    if (row.message_id && obj(row.message).role && obj(row.message).created_at_ms) return "minimax";
    if (["session_start", "user", "assistant"].includes(str(obj(row.payload).type))) return "kiro";
  }
  return "";
}

export function decodeTrace(raw: Buffer, override = ""): TraceData {
  const source = parse(raw);
  const group = rows(source);
  const first = group[0] ?? obj(source);
  if (obj(source).conversations || (group.length > 1 && group.some(conversation))) {
    throw new Error("Choose one session at a time. Use trace inspect on the collection, then import with --select.");
  }
  const root = group.length === 1 ? first : obj(source);
  const meta = obj(first.payload);
  const envelope = obj(root.session);
  const atif = typeof root.schema_version === "string" && root.schema_version.startsWith("ATIF-");
  const usf = envelope.usf === 1;
  const sts = first.type === "session";
  const takeout = activity(first);
  const events = group.length ? group : [first];
  const format = eventFormat(events);
  let provider = override || str(obj(envelope.harness).name, first.harness, obj(root.agent).name, root.provider);
  if (!provider) provider = root.mapping ? "chatgpt" : root.chat_messages ? "claude" : root.responses ? "grok"
    : first.type === "session.start" ? "github-copilot" : sts && first.version && first.cwd ? "pi"
    : root.requests ? "vscode-copilot" : Array.isArray(root.conversation) ? "cursor"
    : obj(root.info).directory && root.messages ? "opencode" : root.sessionId && root.messages ? "gemini-cli"
    : root.nativeSessionId && root.turns ? "codexhost-antigravity"
    : takeout || root.contents ? "gemini" : first.type === "session_meta" ? "codex" : format || (first.sessionId ? "claude-code" : "");
  if (!provider) throw new Error("Specify --provider for this JSON message format.");
  const session = str(envelope.id, root.session_id, root.trajectory_id, root.sessionId, root.uuid, root.id, root.composerId, obj(root.info).id, first.sessionId, meta.id, meta.session_id,
    root.nativeSessionId, obj(root.conversation).id, obj(root.conversation).conversationId, obj(first.data).sessionId, sts ? first.id : "", createHash("sha256").update(raw).digest("hex"));
  const turns: Turn[] = [];
  const add = (turn: Turn) => { if (turn.content || turn.tool) turns.push(turn); };

  function message(row: Row, outer: Row = {}) {
    const kind = str(row.type);
    const body = obj(row.content);
    if (obj(row.metadata).is_visually_hidden_from_conversation ||
        ["reasoning", "thinking", "redacted_thinking", "thoughts", "reasoning_recap"].includes(str(body.content_type, kind))) return;
    const role = roleOf(str(row.role, row.sender, row.source, obj(row.author).role, kind, outer.type));
    const at = timestamp(row.at ?? row.timestamp ?? row.create_time ?? row.createTime ?? row.created_at ?? row.createdAt ?? row.created_at_ms ?? outer.timestamp);
    const model = str(row.model, row.model_name, obj(row.metadata).model_slug) || undefined;
    const toolCall = (call: Row) => {
      const fn = obj(call.function);
      const tool = str(call.name, fn.name, call.function_name, call.toolName);
      if (!tool) return;
      const callId = str(call.call_id, call.id, call.tool_call_id, call.toolCallId) || "call-" + (turns.length + 1);
      const args = asJson(call.input ?? call.arguments ?? fn.arguments ?? call.args);
      add({ role: "assistant", content: "", at, model, tool, callId, args });
      const result = obj(call.result);
      if (result.content !== undefined) add({ role: "tool", callId, at: timestamp(result.at), content: content(result.content) });
    };
    if (kind === "function_call" || kind === "custom_tool_call" || kind === "tool_use" || kind === "tool_call") { toolCall(row); return; }
    if (!role) return;
    const parts = body.parts ?? row.parts ?? row.content;
    const recipient = str(row.recipient);
    if (role === "assistant" && ((recipient && recipient !== "all") || body.content_type === "code")) {
      toolCall({ name: recipient || "code", id: row.id, input: content(parts) });
      return;
    }
    if (Array.isArray(parts)) {
      let text = "";
      const flush = () => { if (text) add({ role, content: text, at, model, callId: str(row.toolCallId, row.tool_call_id) || undefined }); text = ""; };
      for (const item of parts) {
        const part = obj(item);
        if (["think", "reasoning", "thinking", "redacted_thinking", "tool-call"].includes(str(part.type)) || part.thought || part.ignored || part.synthetic) continue;
        if (part.type === "tool" && part.tool) {
          flush();
          const state = obj(part.state);
          toolCall({ id: part.callID, name: part.tool, input: state.input, result: { content: state.output } });
          continue;
        }
        if (part.type === "tool_result" || part.type === "tool-result" || part.functionResponse) {
          flush();
          const response = obj(part.functionResponse);
          add({ role: "tool", callId: str(part.tool_use_id, part.toolCallId, row.toolCallId, response.id, response.name), at, content: content(part.content) || asJson(response.response) });
        } else if (["tool_use", "tool_call", "toolCall"].includes(str(part.type)) || part.functionCall) {
          flush();
          toolCall(part.functionCall ? obj(part.functionCall) : part);
        } else if (content(item)) text += (text ? "\n" : "") + content(item);
      }
      flush();
    } else {
      add({ role, content: content(parts) || str(row.text, row.message, row.output, row.value), at, model,
        callId: str(row.toolCallId, row.call_id, row.tool_call_id, row.source_call_id) || undefined });
    }
    for (const call of rows(row.toolCalls ?? row.tool_calls ?? row.toolRequests)) toolCall(call);
    for (const result of rows(obj(row.observation).results)) message({ ...result, role: "tool" });
  }

  if (root.mapping) for (const row of activePath(root)) message(row);
  else if (usf) {
    for (const turn of rows(envelope.turns)) {
      if (turn.ref) throw new Error("Import a self-contained USF file with all turns inline.");
      for (const item of rows(turn.items)) if (!item.state) message(item);
    }
  } else if (atif) {
    for (const step of rows(root.steps)) message({ ...step, content: step.message });
  } else if (root.requests) {
    for (const r of rows(root.requests)) {
      if (r.hiddenFromTranscript || r.requestHiddenFromTranscript) continue;
      message({ role: "user", content: r.message, timestamp: r.timestamp });
      message({ role: "assistant", content: r.response });
    }
  } else if (Array.isArray(root.conversation)) {
    for (const r of rows(root.conversation)) {
      if (r.capabilityType != null) continue;
      message({ ...r, role: r.type === 1 ? "user" : r.type === 2 ? "assistant" : r.role });
    }
  } else if (root.nativeSessionId && root.turns) {
    for (const turn of rows(root.turns)) {
      message({ role: "user", content: turn.input });
      for (const envelope of rows(turn.items)) {
        const item = obj(envelope.item);
        if (item.type === "agentMessage") message({ role: "assistant", text: item.text });
        else if (item.type === "commandExecution" || item.type === "toolExecution") {
          message({ ...item, type: "tool_call", name: item.toolName ?? "command", input: item.arguments ?? item.command });
        }
      }
    }
  } else if (format === "antigravity") {
    for (const row of events) {
      if (row.type === "USER_INPUT") {
        const text = str(row.content);
        const requests = Array.from(text.matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/g), match => match[1]!.trim());
        message({ role: "user", content: requests.length ? requests.join("\n") : text }, row);
      } else if (row.type === "PLANNER_RESPONSE") message({ ...row, role: "assistant" });
      else if (row.type === "TOOL_RESPONSE") message({ ...row, role: "tool" });
    }
  } else if (format === "deepseek") {
    for (const row of events) {
      const data = obj(row.data), inner = obj(data.message);
      if (row.type === "user/message" && (!data.source || obj(data.source).kind === "user")) message({ role: "user", content: data.content }, row);
      if (row.type === "assistant/message") message({ ...inner, role: "assistant" }, row);
      if (row.type === "tool/call") message({ ...data, type: "tool_call", id: data.callId }, row);
      if (row.type === "tool/result") message({ ...inner, role: "tool", toolCallId: obj(inner.source).callId }, row);
    }
  } else if (format === "kiro") {
    for (const row of events) {
      const payload = obj(row.payload);
      if (["user", "assistant", "tool_result", "tool_call"].includes(str(payload.type))) message(payload, row);
    }
  } else if (format === "kimi") {
    const active: Row[] = [];
    for (const row of events) {
      if (row.type === "context.clear") active.length = 0;
      if (row.type === "context.undo" && Number.isSafeInteger(row.count) && Number(row.count) > 0) active.splice(-Number(row.count));
      if (row.type === "context.append_message") active.push(row);
    }
    for (const row of active) {
      const m = obj(row.message);
      if (m.role === "user" && m.origin && obj(m.origin).kind !== "user") continue;
      message(m, row);
    }
  } else if (takeout) {
    const at = timestamp(first.time);
    add({ role: "user", at, content: str(first.title).replace(/^Prompted /, "") });
    if (first.safeHtml) add({ role: "assistant", at, content: str(first.safeHtml).replace(/<[^>]*>/g, " ") });
  } else {
    const stream = root.chat_messages ?? root.responses ?? root.messages ?? root.contents ?? (group.length ? group : [root]);
    const ids = new Set<string>();
    for (const row of rows(stream)) {
      if ((row.type === "session" || row.type === "session.start") && row !== first) throw new Error("Choose one session per file.");
      if (row.type === "session_meta") ids.add(str(obj(row.payload).id, obj(row.payload).session_id));
      if (row.sessionId) ids.add(str(row.sessionId));
      if (ids.size > 1) throw new Error("Choose one session per file.");
      const data = obj(row.data);
      if (row.type === "user.message" || row.type === "assistant.message") {
        message({ ...data, role: row.type === "user.message" && !data.agentAuthored ? "user" : "assistant" }, row);
      } else if (row.type === "tool.execution_complete") {
        message({ role: "tool", toolCallId: data.toolCallId, content: obj(data.result).content ?? obj(data.error).message }, row);
      } else if (row.info && row.parts) message({ ...obj(row.info), parts: row.parts, timestamp: obj(obj(row.info).time).created });
      else if (row.type === "response_item") message(obj(row.payload), row);
      else if (row.type === "event_msg" || row.type === "session_meta" || row.type === "session") continue;
      else if (typeof row.message === "object" && row.message) message(obj(row.message), row);
      else if (row.response && typeof row.response === "object") message(obj(row.response), row);
      else message(row);
    }
  }
  const title = str(root.title, root.name, envelope.title, first.name, obj(root.conversation).title, turns.find(t => t.role === "user")?.content, session).slice(0, 150);
  return { provider, session, title, turns };
}
