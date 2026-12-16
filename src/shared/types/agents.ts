export interface AgentEnvironment {
  rootDir: string;
}

/**
 * Renderer-facing view of the agent working directory setting.
 *
 * `configured` is the raw `agent.workdir` value (`null` when unset);
 * `effective` is the path actually used (the configured path, or the app's
 * default `~/.imboss/workdir`); `isDefault` is true when no custom path is set.
 */
export interface WorkDirState {
  configured: string | null;
  effective: string;
  isDefault: boolean;
}

export interface TeamToolOptions {
  env: AgentEnvironment;
  employeeId: number;
  chatId: number;
  /** Employee's configured MCP/tool selection; may include built-in opt-in markers. */
  mcp?: string[];
  /**
   * This session is the boss's own 1:1 conversation with `employeeId`
   * (`chats.direct_employee_id`), which is the only place an employee gets
   * `imb_ask` — asking the boss only makes sense with him right there.
   */
  directChat?: boolean;
  /**
   * Cron job whose own run session these tools belong to. Lets a tool that asks
   * the queue about "the group that woke this run" find the job's own state
   * instead of the conversation session's (see `readWakeGroup`).
   */
  cronJobId?: string;
}
