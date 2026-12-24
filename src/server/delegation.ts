import type { BotRecord } from "../shared/types.ts";

export interface DelegationDirective {
  readonly bot: string;
  readonly title: string;
  readonly prompt: string;
}

function isDirective(value: unknown): value is DelegationDirective {
  if (!value || typeof value !== "object") return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.bot === "string" &&
    obj.bot.trim().length > 0 &&
    typeof obj.title === "string" &&
    obj.title.trim().length > 0 &&
    typeof obj.prompt === "string" &&
    obj.prompt.trim().length > 0
  );
}

export function parseDelegationBlocks(text: string): ReadonlyArray<DelegationDirective> {
  const results: DelegationDirective[] = [];
  const regex = /```(?:json\s+)?delegate\s*\n([\s\S]*?)```/gi;
  for (const match of text.matchAll(regex)) {
    const raw = match[1]?.trim();
    if (!raw) continue;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (isDirective(item)) {
            results.push({
              bot: item.bot.trim(),
              title: item.title.trim(),
              prompt: item.prompt.trim(),
            });
          }
        }
      } else if (isDirective(parsed)) {
        results.push({
          bot: parsed.bot.trim(),
          title: parsed.title.trim(),
          prompt: parsed.prompt.trim(),
        });
      }
    } catch {
      // Ignore malformed delegation blocks
    }
  }
  return results;
}

export function buildDelegationSystemPrompt(
  basePrompt: string,
  workers: ReadonlyArray<BotRecord>,
): string {
  if (workers.length === 0) return basePrompt;
  const roster = workers
    .map((w) => `- "${w.name}" (id: ${w.id}, harness: ${w.harness}, role: ${w.role})`)
    .join("\n");

  return `${basePrompt}

You are part of a team of bots in clankerscode.
Available teammates:
${roster}

Whenever the user asks you to send a message, ask, hand off, or delegate a task to one or more teammates, include a fenced \`\`\`delegate\`\`\` JSON block (single object or array):
\`\`\`delegate
[
  { "bot": "Review Bot", "title": "Short task title", "prompt": "Message or self-contained instructions for the teammate" }
]
\`\`\`
The runtime will automatically deliver each message to that teammate and track the result in the Manager's Review Queue.`;
}

export function summarizeResult(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return "Completed with empty response.";
  if (normalized.length <= 220) return normalized;
  return `${normalized.slice(0, 217)}...`;
}
