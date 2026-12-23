export type HarnessId = "claude" | "gemini";

export type BotStatus = "idle" | "running" | "waiting_approval" | "error";

export type PermissionMode = "plan" | "default";

export interface BotToolCall {
  readonly id: string;
  readonly name: string;
  readonly status: "running" | "done" | "error";
  readonly detail?: string;
}

export interface BotMessage {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly toolCalls: ReadonlyArray<BotToolCall>;
  readonly createdAt: string;
  readonly costUsd?: number;
}

export interface ApprovalRequest {
  readonly id: string;
  readonly botId: string;
  readonly toolName: string;
  readonly description: string;
  readonly input: unknown;
  readonly createdAt: string;
}

export interface BotRecord {
  readonly id: string;
  readonly project: string;
  readonly name: string;
  readonly role: string;
  readonly systemPrompt: string;
  readonly avatar: string;
  readonly accentColor: string;
  readonly harness: HarnessId;
  readonly model: string;
  readonly cwd: string;
  readonly mode: PermissionMode;
  readonly status: BotStatus;
  readonly sessionId: string | null;
  readonly lastPreview: string;
  readonly updatedAt: string;
  readonly messages: ReadonlyArray<BotMessage>;
  readonly pendingApprovals: ReadonlyArray<ApprovalRequest>;
  readonly error: string | null;
}

export interface HarnessStatus {
  readonly id: HarnessId;
  readonly label: string;
  readonly available: boolean;
}

export interface CreateBotInput {
  readonly project?: string;
  readonly name: string;
  readonly role: string;
  readonly systemPrompt?: string;
  readonly avatar?: string;
  readonly accentColor?: string;
  readonly harness: HarnessId;
  readonly model?: string;
  readonly cwd?: string;
  readonly mode?: PermissionMode;
}

export interface UpdateBotInput {
  readonly project?: string;
  readonly harness?: HarnessId;
  readonly model?: string;
  readonly mode?: PermissionMode;
  readonly role?: string;
  readonly systemPrompt?: string;
}

export interface ExternalClaudeSession {
  readonly sessionId: string;
  readonly summary: string;
  readonly cwd: string;
  readonly lastModified: number;
  readonly firstPrompt?: string;
}

export interface ImportClaudeSessionInput {
  readonly sessionId: string;
  readonly cwd?: string;
  readonly project?: string;
  readonly name?: string;
  readonly targetHarness?: HarnessId;
}

export interface ClankersExportBundle {
  readonly version: 1;
  readonly exportedAt: string;
  readonly bot: {
    readonly project?: string;
    readonly name: string;
    readonly role: string;
    readonly systemPrompt: string;
    readonly avatar: string;
    readonly accentColor: string;
    readonly harness: HarnessId;
    readonly model: string;
    readonly cwd: string;
    readonly mode: PermissionMode;
    readonly sessionId: string | null;
    readonly messages: ReadonlyArray<BotMessage>;
  };
}

export type BotWireEvent =
  | {
      readonly type: "snapshot";
      readonly bots: ReadonlyArray<BotRecord>;
      readonly harnesses: ReadonlyArray<HarnessStatus>;
    }
  | {
      readonly type: "bot.updated";
      readonly bot: BotRecord;
    }
  | {
      readonly type: "bot.deleted";
      readonly botId: string;
    }
  | {
      readonly type: "bot.delta";
      readonly botId: string;
      readonly messageId: string;
      readonly text: string;
    };
