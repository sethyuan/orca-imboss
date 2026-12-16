import { ASSISTANT_ID } from "@shared/constants/employees";
import * as dbEmployees from "../db/employees";
import { getModelRuntime, resolveModel } from "./model-runtime";

/**
 * Whether the assistant has a model to run with (mirrors `session.ts`).
 *
 * Shared by the wakes the app issues on its own initiative (`run-recovery`,
 * `task-progress-reminder`): without a model such a run fails immediately and
 * leaves a visible `error` notice in the chat, so they skip the pass instead.
 */
export async function hasUsableModel(): Promise<boolean> {
  try {
    const runtime = await getModelRuntime();
    const assistant = dbEmployees.getEmployee(ASSISTANT_ID);
    return resolveModel(runtime, assistant?.modelId) !== undefined;
  } catch (err) {
    console.error(
      "[model] could not resolve a model:",
      err instanceof Error ? err.message : err,
    );
    return false;
  }
}
