import { z } from "zod";
export const CHAT_CONNECTORS = ["claude-code", "codex", "opencode", "vscode-copilot", "gemini-cli", "cursor"] as const;
export type ChatConnector = (typeof CHAT_CONNECTORS)[number];

/** A link in a past chat the owner imported: which chat, which message, and the words around it. */
export const ChatOccurrenceSchema = z.object({
  id: z.string().min(1),
  connector: z.enum(CHAT_CONNECTORS),
  scopeId: z.string().min(1),
  sessionId: z.string().min(1),
  messageId: z.string().min(1),
  at: z.string(),
  cwd: z.string(),
  excerpt: z.string(),
  yourWords: z.string(),
  visibility: z.literal("private"),
});
export type ChatOccurrence = z.infer<typeof ChatOccurrenceSchema>;

export type ImportScope = { id: string; connector: ChatConnector; dir: string };
