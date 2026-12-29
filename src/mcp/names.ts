/**
 * Wire-level names shared by the orchestrator (which attaches the MCP server to
 * every run) and the MCP endpoint (which serves the tools). Kept dependency-free
 * so both sides can import it without a cycle.
 */
export const ORCHESTRATOR_MCP_SERVER_NAME = "clankers";
export const ORCHESTRATOR_MCP_PATH = "/mcp";

/** Header carrying the calling run's `TaskId`; it identifies the calling bot. */
export const RUN_ID_HEADER = "x-clankers-run";

export const ORCHESTRATOR_MCP_TOOLS = [
  "list_bots",
  "list_work_tasks",
  "get_work_task",
  "create_work_task",
  "update_work_task",
  "delegate_work_task",
  "message_bot",
  "update_notes",
] as const;
