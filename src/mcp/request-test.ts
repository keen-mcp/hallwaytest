import { MOBILE_APP_ACCESS_SQL } from "../app/mobile-apps";
import { createCreditLedger, TEST_REQUEST_COST } from "../credits/ledger";
import { D1HubRunRepository } from "../hub/d1-run-repository";
import { deriveTaskTitle } from "../web/lib/task-markdown";
import { resolveDefaultDispatchAssignment } from "./default-dispatch-assignment";
import { dispatchTaskWithRun } from "./dispatch";
import type { D1DatabaseLike, D1TaskStore } from "./task-store";

export type TestRequestOutcome =
  | { created: true; taskId: string }
  | { created: false; reason: "insufficient_credits"; balance: number }
  | { created: false; reason: "unknown_app" };

/** The app a mobile test runs on; the key must be a live key the requester owns or was given. */
export type MobileTestTarget = { platform: "ios" | "android"; appKey: string };

class InsufficientCreditsError extends Error {
  readonly balance: number;

  constructor(balance: number) {
    super("Insufficient credits");
    this.balance = balance;
  }
}

/**
 * Requests one usability test for an account and charges it TEST_REQUEST_COST credits. Shared by
 * the MCP tool and the customer hub, so both bill, dispatch, and compensate the same way.
 */
export async function requestUsabilityTest(input: {
  db: D1DatabaseLike;
  taskStore: D1TaskStore;
  ownerKey: string;
  qaSeedId: string;
  targetUrl?: string;
  instructions: string;
  /** Set for a mobile app test; `targetUrl` is then the install link. */
  mobile?: MobileTestTarget;
  /** Identifies the originating call for the task store, e.g. the MCP request id. */
  requestId: string | number;
  source: "mcp" | "hub";
  /** How often a client should check the task, in milliseconds; MCP tasks pass it on as pollInterval. */
  pollIntervalMs?: number;
}): Promise<TestRequestOutcome> {
  const { db, taskStore, ownerKey, targetUrl, instructions } = input;
  const credits = createCreditLedger(db);
  const runs = new D1HubRunRepository(db);

  if (input.mobile) {
    const app = await db.prepare(`-- request-test:mobile-app
      SELECT app.platform FROM mobile_apps AS app
      WHERE app.app_key = ? AND app.revoked_at IS NULL AND ${MOBILE_APP_ACCESS_SQL}`)
      .bind(input.mobile.appKey, ownerKey, ownerKey)
      .first<{ platform: string | null }>();
    if (!app || (app.platform && app.platform !== input.mobile.platform)) return { created: false, reason: "unknown_app" };
  }

  // Checked up front so an account without credits gets a clear answer and no task is created.
  const balance = await credits.balance(ownerKey);
  if (balance < TEST_REQUEST_COST) return { created: false, reason: "insufficient_credits", balance };

  const { projectId, testerId } = await resolveDefaultDispatchAssignment(db, ownerKey, input.qaSeedId);
  const note = `Usability test: ${deriveTaskTitle(instructions, "request")}`;
  let task: { taskId: string };
  try {
    task = await dispatchTaskWithRun({
      createTask: () => taskStore.createTask({ pollInterval: input.pollIntervalMs ?? 10_000 }, input.requestId, {
        method: input.source === "mcp" ? "tools/call" : "hub/request_test",
        params: { name: "create_usability_task", arguments: { targetUrl, instructions, ...(input.mobile ? { platform: input.mobile.platform } : {}) } },
      }),
      deleteTask: (taskId) => taskStore.deleteTaskForCompensation(taskId),
      // The charge is the authoritative balance check: it only succeeds while the balance covers
      // it, so two requests racing on the last credits cannot both be charged.
      createRun: async ({ taskId, ...run }) => {
        const charge = await credits.spend({ userId: ownerKey, amount: TEST_REQUEST_COST, taskId, note });
        if (!charge.spent) throw new InsufficientCreditsError(charge.balance);
        try {
          return await runs.create({ taskId, ...run, source: input.source === "mcp" ? "mcp" : "app" });
        } catch (error) {
          await credits.refund({ userId: ownerKey, amount: TEST_REQUEST_COST, taskId, note: `Refund: ${note}` });
          throw error;
        }
      },
    }, { targetUrl, instructions, projectId, testerId, ...(input.mobile ? { mobile: input.mobile } : {}) });
  } catch (error) {
    if (error instanceof InsufficientCreditsError) {
      return { created: false, reason: "insufficient_credits", balance: error.balance };
    }
    throw error;
  }

  await taskStore.updateTaskStatus(task.taskId, "working", "Waiting for QA tester");
  return { created: true, taskId: task.taskId };
}
