import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type {
  BotRecord,
  BotWireEvent,
  CreateBotInput,
  CreateTaskInput,
  ExternalClaudeSession,
  HarnessId,
  JiraAuthStatus,
  JiraWorkItem,
  TaskRecord,
  UpdateBotInput,
} from "../../src/shared/types.ts";
import type { ApprovalDecision } from "../../src/server/adapters/types.ts";

export async function createBotApi(input: CreateBotInput): Promise<BotRecord> {
  const res = await fetch("/api/bots", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const data = (await res.json()) as { bot?: BotRecord; error?: string };
  if (!res.ok || !data.bot) throw new Error(data.error ?? "Failed to create bot");
  return data.bot;
}

export async function updateBotApi(botId: string, input: UpdateBotInput): Promise<BotRecord> {
  const res = await fetch(`/api/bots/${encodeURIComponent(botId)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const data = (await res.json()) as { bot?: BotRecord; error?: string };
  if (!res.ok || !data.bot) throw new Error(data.error ?? "Failed to update bot");
  return data.bot;
}

export async function deleteBotApi(botId: string): Promise<void> {
  await fetch(`/api/bots/${encodeURIComponent(botId)}`, { method: "DELETE" });
}

export async function sendMessageApi(botId: string, message: string): Promise<void> {
  const res = await fetch(`/api/bots/${encodeURIComponent(botId)}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message }),
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error ?? "Failed to send message");
  }
}

export async function stopBotApi(botId: string): Promise<void> {
  await fetch(`/api/bots/${encodeURIComponent(botId)}/stop`, { method: "POST" });
}

export async function resetBotApi(botId: string): Promise<void> {
  await fetch(`/api/bots/${encodeURIComponent(botId)}/reset`, { method: "POST" });
}

export async function resolveApprovalApi(
  botId: string,
  approvalId: string,
  decision: ApprovalDecision,
): Promise<void> {
  await fetch(
    `/api/bots/${encodeURIComponent(botId)}/approvals/${encodeURIComponent(approvalId)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision }),
    },
  );
}

export async function listClaudeSessionsApi(): Promise<ReadonlyArray<ExternalClaudeSession>> {
  const res = await fetch("/api/import/claude-sessions");
  const data = (await res.json()) as {
    sessions?: ReadonlyArray<ExternalClaudeSession>;
    error?: string;
  };
  if (!res.ok || !data.sessions) throw new Error(data.error ?? "Failed to list Claude sessions");
  return data.sessions;
}

export async function importClaudeSessionApi(input: {
  readonly sessionId: string;
  readonly cwd: string;
  readonly name: string;
  readonly targetHarness: HarnessId;
}): Promise<BotRecord> {
  const res = await fetch("/api/import/claude-sessions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const data = (await res.json()) as { bot?: BotRecord; error?: string };
  if (!res.ok || !data.bot) throw new Error(data.error ?? "Failed to import Claude session");
  return data.bot;
}

export async function importBundleApi(jsonText: string): Promise<BotRecord> {
  const parsed = JSON.parse(jsonText) as unknown;
  const res = await fetch("/api/import/bundle", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(parsed),
  });
  const data = (await res.json()) as { bot?: BotRecord; error?: string };
  if (!res.ok || !data.bot) throw new Error(data.error ?? "Failed to import bundle");
  return data.bot;
}

export async function dispatchTaskApi(input: CreateTaskInput): Promise<TaskRecord> {
  const res = await fetch("/api/tasks", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const data = (await res.json()) as { task?: TaskRecord; error?: string };
  if (!res.ok || !data.task) throw new Error(data.error ?? "Failed to dispatch task");
  return data.task;
}

export async function reviewTaskApi(
  taskId: string,
  action: "done" | "reopen",
): Promise<TaskRecord> {
  const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/review`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action }),
  });
  const data = (await res.json()) as { task?: TaskRecord; error?: string };
  if (!res.ok || !data.task) throw new Error(data.error ?? "Failed to review task");
  return data.task;
}

export async function deleteTaskApi(taskId: string): Promise<void> {
  const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}`, { method: "DELETE" });
  if (!res.ok) throw new Error("Failed to delete task");
}

export async function runTaskApi(taskId: string, assignedBotId?: string): Promise<TaskRecord> {
  const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/run`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(assignedBotId ? { assignedBotId } : {}),
  });
  const data = (await res.json()) as { task?: TaskRecord; error?: string };
  if (!res.ok || !data.task) throw new Error(data.error ?? "Failed to start task");
  return data.task;
}

export async function searchJiraIssuesApi(
  jql: string,
): Promise<{ readonly status: JiraAuthStatus; readonly issues: ReadonlyArray<JiraWorkItem> }> {
  const params = new URLSearchParams({ jql, limit: "25" });
  const res = await fetch(`/api/jira/issues?${params.toString()}`);
  const data = (await res.json()) as {
    status?: JiraAuthStatus;
    issues?: ReadonlyArray<JiraWorkItem>;
    error?: string;
  };
  if (!res.ok || !data.status) throw new Error(data.error ?? "Failed to search Jira");
  return { status: data.status, issues: data.issues ?? [] };
}

const APP_MODE_KEY = "clankerscode.appMode";
const BOSS_NAME_KEY = "clankerscode.bossName";
const DEFAULT_BOSS_NAME = "TrungDo";

export function loadAppMode(): "minimum" | "office" {
  try {
    return localStorage.getItem(APP_MODE_KEY) === "office" ? "office" : "minimum";
  } catch {
    return "minimum";
  }
}

export function saveAppMode(mode: "minimum" | "office"): void {
  try {
    localStorage.setItem(APP_MODE_KEY, mode);
  } catch {
    // Ignore storage unavailability
  }
}

export function loadBossName(): string {
  try {
    return localStorage.getItem(BOSS_NAME_KEY)?.trim() || DEFAULT_BOSS_NAME;
  } catch {
    return DEFAULT_BOSS_NAME;
  }
}

export function saveBossName(name: string): void {
  try {
    const clean = name.trim();
    if (clean) localStorage.setItem(BOSS_NAME_KEY, clean);
    else localStorage.removeItem(BOSS_NAME_KEY);
  } catch {
    // Ignore storage unavailability
  }
}

export function eventSourceStream(): Stream.Stream<BotWireEvent> {
  return Stream.callback<BotWireEvent>((queue) =>
    Effect.sync(() => {
      const es = new EventSource("/api/events");
      es.onmessage = (ev) => {
        try {
          const parsed = JSON.parse(ev.data) as BotWireEvent;
          Effect.runSync(Queue.offer(queue, parsed));
        } catch {
          // Ignore malformed event
        }
      };
      return Effect.sync(() => {
        es.close();
      });
    }),
  );
}
