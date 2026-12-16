/** Row of the `sessions` table (one Pi session per employee per chat). */
export interface EmployeeSession {
  employeeId: number;
  chatId: number;
  session: string;
}

export interface AgentSessionContext {
  employeeId: number;
  chatId: number;
  /**
   * Cron job whose own run session this is (see `main/agent/cron-session.ts`).
   * Absent for the conversation session of the `(employee, chat)` pair.
   */
  cronJobId?: string;
}
