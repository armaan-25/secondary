// `secondary mcp --remote`: for an agent whose host can only start a stdio MCP server. It reads
// newline-delimited JSON-RPC from stdin, posts each message to the space server's /mcp with the
// agent's token, and writes the answers to stdout. It defines no tools of its own, so the agent
// gets exactly the tools and limits the server gives its token.
import { createInterface } from "node:readline";
import { endpoint, type SpaceTarget } from "./space-client";

type Message = { jsonrpc?: string; id?: string | number | null; method?: string; result?: { protocolVersion?: unknown } };

function errorReply(id: Message["id"], message: string): string {
  return JSON.stringify({ jsonrpc: "2.0", id: id ?? null, error: { code: -32001, message } });
}

/** A response is one JSON body or an event stream whose `data:` lines each hold a message. */
function messagesIn(contentType: string, text: string): string[] {
  if (!contentType.includes("text/event-stream")) return text.trim() ? [text.trim()] : [];
  return text
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter(Boolean);
}

export async function runBridge(target: SpaceTarget, input: NodeJS.ReadableStream = process.stdin, output: Pick<NodeJS.WriteStream, "write"> = process.stdout): Promise<void> {
  const url = endpoint(target, "mcp");
  let protocolVersion: string | undefined;
  const lines = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let message: Message;
    try {
      message = JSON.parse(line) as Message;
    } catch {
      output.write(`${errorReply(null, "The bridge got a line that isn't JSON.")}\n`);
      continue;
    }
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${target.token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(protocolVersion ? { "mcp-protocol-version": protocolVersion } : {}),
        },
        body: line,
        redirect: "error",
      });
      const text = await response.text();
      if (!response.ok) {
        if (message.id !== undefined) output.write(`${errorReply(message.id, `The space server refused this (${response.status}): ${text.slice(0, 500)}`)}\n`);
        continue;
      }
      for (const reply of messagesIn(response.headers.get("content-type") ?? "", text)) {
        if (message.method === "initialize") {
          const version = (JSON.parse(reply) as Message).result?.protocolVersion;
          if (typeof version === "string") protocolVersion = version;
        }
        output.write(`${reply}\n`);
      }
    } catch (error) {
      if (message.id !== undefined) output.write(`${errorReply(message.id, `Couldn't reach the space server: ${error instanceof Error ? error.message : String(error)}`)}\n`);
    }
  }
}
