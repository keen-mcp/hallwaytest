import { settleSubmittedCapture } from "../qa-run-waiter";
import type { D1DatabaseLike } from "./task-store";

/** The only thing the public state endpoint tells: where a task is, never its result or owner. */
export type PublicTaskState = { status: "working" | "input_required" | "completed" | "failed" | "cancelled" };

/**
 * The state behind GET /api/tasks/:taskId/status, which an agent without MCP tasks polls from a
 * background shell loop. The task id is an unguessable UUID, so the endpoint needs no sign-in, and
 * it answers with the status alone: the agent then reads the result with get_usability_result,
 * which is signed in. A submitted Jam capture is settled first, as wait_for_usability_result's
 * waiter would, or the poll would never see it complete.
 */
export async function getPublicTaskState(
  env: { DB: D1DatabaseLike; JAM_CONNECTION?: DurableObjectNamespace },
  taskId: string,
): Promise<PublicTaskState | null> {
  const read = () => env.DB
    .prepare(`-- public-task-state:get
      SELECT owner_key, status FROM mcp_tasks
      WHERE task_id = ? AND (expires_at IS NULL OR expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`)
    .bind(taskId)
    .first<{ owner_key: string; status: PublicTaskState["status"] }>();

  const row = await read();
  if (!row) return null;
  if (row.status !== "working") return { status: row.status };

  try {
    await settleSubmittedCapture(env, row.owner_key, taskId);
  } catch (error) {
    // The next poll tries again; a status read must not fail because Jam could not be reached.
    console.error("Settling a submitted capture failed", error);
    return { status: row.status };
  }
  const settled = await read();
  return settled ? { status: settled.status } : null;
}
