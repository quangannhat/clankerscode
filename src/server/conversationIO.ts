import {
  getSessionMessages,
  listSessions,
  type SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  BotMessage,
  BotRecord,
  BotToolCall,
  ClankersExportBundle,
  ExternalClaudeSession,
} from "../shared/types.ts";

function extractContentTextAndTools(rawMessage: unknown): {
  readonly text: string;
  readonly toolCalls: ReadonlyArray<BotToolCall>;
} {
  if (typeof rawMessage !== "object" || rawMessage === null) {
    return { text: "", toolCalls: [] };
  }
  const msgObj = rawMessage as { content?: unknown };
  const content = msgObj.content;
  if (typeof content === "string") {
    return { text: content, toolCalls: [] };
  }
  if (!Array.isArray(content)) {
    return { text: "", toolCalls: [] };
  }

  const parts: string[] = [];
  const toolCalls: BotToolCall[] = [];
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const b = block as { type?: unknown; text?: unknown; id?: unknown; name?: unknown };
    if (b.type === "text" && typeof b.text === "string") {
      parts.push(b.text);
    } else if (b.type === "tool_use" && typeof b.name === "string") {
      toolCalls.push({
        id: typeof b.id === "string" ? b.id : `tool_${toolCalls.length}`,
        name: b.name,
        status: "done",
      });
    }
  }
  return { text: parts.join(""), toolCalls };
}

export function normalizeClaudeSessionMessages(
  rawMessages: ReadonlyArray<SessionMessage>,
): ReadonlyArray<BotMessage> {
  const now = new Date().toISOString();
  const out: BotMessage[] = [];
  for (const entry of rawMessages) {
    if (entry.parent_tool_use_id !== null) continue;
    if (entry.type !== "user" && entry.type !== "assistant") continue;
    const { text, toolCalls } = extractContentTextAndTools(entry.message);
    if (!text.trim() && toolCalls.length === 0) continue;
    out.push({
      id: entry.uuid,
      role: entry.type,
      text,
      toolCalls,
      createdAt: now,
    });
  }
  return out;
}

export function buildPortableHandoffPrompt(
  baseSystemPrompt: string,
  messages: ReadonlyArray<BotMessage>,
): string {
  const recent = messages.slice(-12);
  const transcript = recent
    .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.text.slice(0, 600)}`)
    .join("\n\n");
  if (!transcript) return baseSystemPrompt;
  return `${baseSystemPrompt}\n\n[Imported Conversation History]\n${transcript}`;
}

export function formatBotAsExportBundle(bot: BotRecord): ClankersExportBundle {
  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    bot: {
      project: bot.project,
      name: bot.name,
      role: bot.role,
      systemPrompt: bot.systemPrompt,
      avatar: bot.avatar,
      accentColor: bot.accentColor,
      harness: bot.harness,
      model: bot.model,
      cwd: bot.cwd,
      mode: bot.mode,
      sessionId: bot.sessionId,
      messages: bot.messages,
    },
  };
}

export function formatBotAsMarkdown(bot: BotRecord): string {
  const header = [
    `# ${bot.name}`,
    ``,
    `- **Role:** ${bot.role}`,
    `- **Harness:** ${bot.harness} (${bot.model})`,
    `- **CWD:** \`${bot.cwd}\``,
    ...(bot.sessionId ? [`- **Session ID:** \`${bot.sessionId}\``] : []),
    ``,
    `---`,
    ``,
  ];

  const body = bot.messages.flatMap((m) => {
    const label = m.role === "user" ? "## User" : `## ${bot.name}`;
    const tools =
      m.toolCalls.length > 0 ? [`*Tools: ${m.toolCalls.map((t) => t.name).join(", ")}*`, ``] : [];
    return [label, ``, ...tools, m.text, ``];
  });

  return [...header, ...body].join("\n");
}

export function parseExportBundle(raw: unknown): ClankersExportBundle {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("Invalid export bundle: expected JSON object");
  }
  const obj = raw as Partial<ClankersExportBundle>;
  if (obj.version !== 1 || typeof obj.bot !== "object" || obj.bot === null) {
    throw new Error("Invalid export bundle: expected version 1 and bot payload");
  }
  const bot = obj.bot;
  if (
    typeof bot.name !== "string" ||
    !bot.name.trim() ||
    !Array.isArray(bot.messages) ||
    (bot.harness !== "claude" && bot.harness !== "gemini")
  ) {
    throw new Error("Invalid export bundle: missing bot name, harness, or messages");
  }
  return obj as ClankersExportBundle;
}

export async function listExternalClaudeSessions(
  limit = 20,
): Promise<ReadonlyArray<ExternalClaudeSession>> {
  const sessions = await listSessions({ limit });
  return sessions.map((s) => ({
    sessionId: s.sessionId,
    summary: s.customTitle ?? s.summary ?? s.firstPrompt ?? "(untitled session)",
    cwd: s.cwd ?? process.cwd(),
    lastModified: s.lastModified,
    ...(s.firstPrompt !== undefined ? { firstPrompt: s.firstPrompt } : {}),
  }));
}

export async function loadExternalClaudeMessages(
  sessionId: string,
  cwd?: string,
): Promise<ReadonlyArray<BotMessage>> {
  const raw = await getSessionMessages(sessionId, cwd ? { dir: cwd } : undefined);
  return normalizeClaudeSessionMessages(raw);
}
