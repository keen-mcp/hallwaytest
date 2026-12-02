import { describe, expect, test } from "vitest";
import {
  createTaskStoreForAuthenticatedOwner,
  D1TaskStore,
  type D1DatabaseLike,
} from "../src/mcp/task-store";

const OWNER_A = "11111111-1111-4111-8111-111111111111";
const OWNER_B = "22222222-2222-4222-8222-222222222222";
const CURSOR_SIGNING_SECRET = "test-cursor-signing-secret";
const AUTHENTICATED_OWNER_A = { ownerKey: OWNER_A };
const AUTHENTICATED_OWNER_B = { ownerKey: OWNER_B };

type TaskRow = {
  task_id: string;
  owner_key: string;
  status: string;
  ttl_ms: number | null;
  created_at: string;
  last_updated_at: string;
  expires_at: string | null;
  poll_interval_ms: number | null;
  status_message: string | null;
};

class FakeD1Database implements D1DatabaseLike {
  readonly tasks = new Map<string, TaskRow>();
  readonly results = new Map<string, string>();

  prepare(query: string) {
    return {
      bind: (...values: unknown[]) => ({
        first: async <T>() => this.first<T>(query, values),
        all: async <T>() => ({ results: this.all<T>(query, values) }),
        run: async () => this.run(query, values),
      }),
    };
  }

  async batch(statements: Array<{ run(): Promise<{ meta?: { changes?: number } }> }>) {
    return Promise.all(statements.map((statement) => statement.run()));
  }

  private first<T>(query: string, values: unknown[]): T | null {
    if (query.includes("-- task-store:get-task")) {
      const [ownerKey, taskId, now] = values as [string, string, string];
      const task = this.tasks.get(taskId);
      return task && task.owner_key === ownerKey && (!task.expires_at || task.expires_at > now)
        ? ({ ...task } as T)
        : null;
    }

    if (query.includes("-- task-store:get-result")) {
      const [ownerKey, taskId, now] = values as [string, string, string];
      const task = this.tasks.get(taskId);
      const result = this.results.get(taskId);
      return task && task.owner_key === ownerKey && (!task.expires_at || task.expires_at > now) && result
        ? ({ result_json: result } as T)
        : null;
    }

    throw new Error(`Unhandled first query: ${query}`);
  }

  private all<T>(query: string, values: unknown[]): T[] {
    if (!query.includes("-- task-store:list-tasks")) {
      throw new Error(`Unhandled all query: ${query}`);
    }

    const [ownerKey, now, cursorCreatedAt, , , cursorTaskId, limit] = values as [
      string,
      string,
      string | null,
      string | null,
      string | null,
      string | null,
      number,
    ];
    return [...this.tasks.values()]
      .filter((task) => task.owner_key === ownerKey && (!task.expires_at || task.expires_at > now))
      .filter(
        (task) =>
          !cursorCreatedAt ||
          task.created_at < cursorCreatedAt ||
          (task.created_at === cursorCreatedAt && task.task_id < cursorTaskId!),
      )
      .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.task_id.localeCompare(a.task_id))
      .slice(0, limit)
      .map((task) => ({ ...task } as T));
  }

  private run(query: string, values: unknown[]) {
    if (query.includes("-- task-store:create-task")) {
      const [taskId, ownerKey, ttlMs, createdAt, , sixthValue, seventhValue] = values as [
        string,
        string,
        number | null,
        string,
        string,
        string | number | null,
        number | undefined,
      ];
      const [expiresAt, pollIntervalMs] = query.includes("NULL, ?, NULL)")
        ? [null, sixthValue as number | null]
        : [sixthValue as string | null, seventhValue ?? null];
      this.tasks.set(taskId, {
        task_id: taskId,
        owner_key: ownerKey,
        status: "working",
        ttl_ms: ttlMs,
        created_at: createdAt,
        last_updated_at: createdAt,
        expires_at: expiresAt,
        poll_interval_ms: pollIntervalMs,
        status_message: null,
      });
      return Promise.resolve({ success: true, meta: { changes: 1 } });
    }

    if (query.includes("-- task-store:store-result:insert")) {
      const [taskId, resultJson, , , ownerKey, now] = values as [string, string, string, string, string, string];
      const task = this.tasks.get(taskId);
      if (!task || task.owner_key !== ownerKey || (task.expires_at && task.expires_at <= now) || isTerminal(task.status)) {
        return Promise.resolve({ success: true, meta: { changes: 0 } });
      }
      this.results.set(taskId, resultJson);
      return Promise.resolve({ success: true, meta: { changes: 1 } });
    }

    if (query.includes("-- task-store:store-result:update")) {
      const [status, updatedAt, expiresAt, taskId, ownerKey, now] = values as [
        "completed" | "failed",
        string,
        string | null,
        string,
        string,
        string,
      ];
      const task = this.tasks.get(taskId);
      if (!task || task.owner_key !== ownerKey || (task.expires_at && task.expires_at <= now) || isTerminal(task.status)) {
        return Promise.resolve({ success: true, meta: { changes: 0 } });
      }
      this.tasks.set(taskId, { ...task, status, last_updated_at: updatedAt, expires_at: expiresAt });
      return Promise.resolve({ success: true, meta: { changes: 1 } });
    }

    if (query.includes("-- task-store:update-status")) {
      const [status, statusMessage, updatedAt, expiresAt, taskId, ownerKey, now] = values as [
        string,
        string | null,
        string,
        string | null,
        string,
        string,
        string,
      ];
      const task = this.tasks.get(taskId);
      if (!task || task.owner_key !== ownerKey || (task.expires_at && task.expires_at <= now) || isTerminal(task.status)) {
        return Promise.resolve({ success: true, meta: { changes: 0 } });
      }
      this.tasks.set(taskId, {
        ...task,
        status,
        status_message: statusMessage,
        last_updated_at: updatedAt,
        expires_at: expiresAt,
      });
      return Promise.resolve({ success: true, meta: { changes: 1 } });
    }

    throw new Error(`Unhandled run query: ${query}`);
  }
}

function isTerminal(status: string) {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function createStore(ownerKey = OWNER_A) {
  let now = new Date("2026-07-15T12:00:00.000Z");
  const db = new FakeD1Database();
  const store = createTaskStoreForAuthenticatedOwner(db, { ownerKey }, {
    now: () => now,
    pageSize: 2,
    cursorSigningSecret: CURSOR_SIGNING_SECRET,
  });
  return {
    db,
    store,
    advance(milliseconds: number) {
      now = new Date(now.getTime() + milliseconds);
    },
  };
}

async function createTask(store: D1TaskStore, ttl: number | null = null) {
  return store.createTask(
    { ttl, pollInterval: 250 },
    "request-1",
    { jsonrpc: "2.0", id: "request-1", method: "tools/call" },
    "untrusted-session-id",
  );
}

describe("D1TaskStore", () => {
  test("creates UUID tasks bound to its constructor owner instead of session identity", async () => {
    const { db, store } = createStore();
    const otherOwnerStore = createTaskStoreForAuthenticatedOwner(db, AUTHENTICATED_OWNER_B, { cursorSigningSecret: CURSOR_SIGNING_SECRET });
    const task = await createTask(store);

    expect(task).toMatchObject({
      taskId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i),
      status: "working",
      ttl: null,
      pollInterval: 250,
    });
    expect(await store.getTask(task.taskId, "another-session-id")).toMatchObject({ taskId: task.taskId });
    expect(await otherOwnerStore.getTask(task.taskId, "untrusted-session-id")).toBeNull();
    expect(() => new D1TaskStore(new FakeD1Database(), { ownerKey: "33333333-3333-7333-8333-333333333333" }, { cursorSigningSecret: CURSOR_SIGNING_SECRET })).not.toThrow();
    expect(() => new D1TaskStore(new FakeD1Database(), AUTHENTICATED_OWNER_A, { cursorSigningSecret: "" })).toThrow("cursor signing secret");
    expect(() => new D1TaskStore(new FakeD1Database(), { ownerKey: "not-a-uuid" }, { cursorSigningSecret: CURSOR_SIGNING_SECRET })).toThrow("owner key must be a UUID");
  });

  test("stores and retrieves only completed or failed task results", async () => {
    const { store } = createStore();
    const task = await createTask(store);
    const result = { content: [{ type: "text", text: "finished" }] };

    await expect(store.getTaskResult(task.taskId)).rejects.toThrow("has no result");
    await store.storeTaskResult(task.taskId, "completed", result);
    await expect(store.getTaskResult(task.taskId)).resolves.toEqual(result);
    await expect(store.storeTaskResult(task.taskId, "failed", result)).rejects.toThrow("terminal");
  });

  test("rejects transitions from terminal states and never returns a result for a cancelled task", async () => {
    const { store } = createStore();
    const task = await createTask(store);

    await store.updateTaskStatus(task.taskId, "cancelled", "Stopped by user");
    await expect(store.updateTaskStatus(task.taskId, "working")).rejects.toThrow("terminal");
    await expect(store.getTaskResult(task.taskId)).rejects.toThrow("has no result");
  });

  test("requires completed and failed tasks to be finalized through storeTaskResult", async () => {
    const { store } = createStore();
    const completedTask = await createTask(store);
    const failedTask = await createTask(store);

    await expect(store.updateTaskStatus(completedTask.taskId, "completed")).rejects.toThrow("storeTaskResult");
    await expect(store.updateTaskStatus(failedTask.taskId, "failed")).rejects.toThrow("storeTaskResult");
    await expect(store.getTask(completedTask.taskId)).resolves.toMatchObject({ status: "working" });
    await expect(store.getTask(failedTask.taskId)).resolves.toMatchObject({ status: "working" });
  });

  test("expires terminal tasks and their results after the configured TTL", async () => {
    const { store, advance } = createStore();
    const task = await createTask(store, 1_000);

    await store.storeTaskResult(task.taskId, "completed", { content: [] });
    advance(1_000);

    await expect(store.getTask(task.taskId)).resolves.toBeNull();
    await expect(store.getTaskResult(task.taskId)).rejects.toThrow("not found");
  });

  test("expires working tasks after their creation TTL", async () => {
    const { store, advance } = createStore();
    const task = await createTask(store, 1_000);

    advance(1_000);

    await expect(store.getTask(task.taskId)).resolves.toBeNull();
  });

  test("keeps the creation expiry when status or result updates occur", async () => {
    const { store, advance } = createStore();
    const task = await createTask(store, 1_000);

    advance(500);
    await store.updateTaskStatus(task.taskId, "input_required", "Waiting for QA tester");
    advance(500);

    await expect(store.getTask(task.taskId)).resolves.toBeNull();
  });

  test("does not extend a task TTL when storing its final result", async () => {
    const { store, advance } = createStore();
    const task = await createTask(store, 1_000);

    advance(500);
    await store.storeTaskResult(task.taskId, "completed", { content: [] });
    advance(500);

    await expect(store.getTask(task.taskId)).resolves.toBeNull();
  });

  test("lists owner-scoped tasks through opaque, validated cursors", async () => {
    const { store, advance } = createStore();
    const first = await createTask(store);
    advance(1);
    const second = await createTask(store);
    advance(1);
    const third = await createTask(store);

    const pageOne = await store.listTasks();
    expect(pageOne.tasks.map((task) => task.taskId)).toEqual([third.taskId, second.taskId]);
    expect(pageOne.nextCursor).toEqual(expect.any(String));
    expect(pageOne.nextCursor).not.toBe(second.taskId);

    const pageTwo = await store.listTasks(pageOne.nextCursor);
    expect(pageTwo).toEqual({ tasks: [expect.objectContaining({ taskId: first.taskId })] });
    await expect(store.listTasks("bad-cursor")).rejects.toThrow("Invalid cursor");
  });

  test("rejects tampered cursors and cursors signed for another owner", async () => {
    const { db, store, advance } = createStore();
    await createTask(store);
    advance(1);
    await createTask(store);
    advance(1);
    await createTask(store);
    const page = await store.listTasks();
    const [payload, signature] = page.nextCursor!.split(".");
    const alteredPayload = `${payload.slice(0, -1)}${payload.endsWith("A") ? "B" : "A"}`;
    const otherOwnerStore = createTaskStoreForAuthenticatedOwner(db, AUTHENTICATED_OWNER_B, { cursorSigningSecret: CURSOR_SIGNING_SECRET });

    expect(signature).toEqual(expect.any(String));
    await expect(store.listTasks(`${alteredPayload}.${signature}`)).rejects.toThrow("Invalid cursor");
    await expect(otherOwnerStore.listTasks(page.nextCursor)).rejects.toThrow("Invalid cursor");
  });

  test("scopes reads and listings to the supplied authenticated owner context", async () => {
    const { db, store: ownerAStore } = createStore(OWNER_A);
    const ownerBStore = createTaskStoreForAuthenticatedOwner(db, AUTHENTICATED_OWNER_B, { cursorSigningSecret: CURSOR_SIGNING_SECRET });
    const ownerATask = await createTask(ownerAStore);
    const ownerBTask = await createTask(ownerBStore);

    await expect(ownerBStore.getTask(ownerATask.taskId)).resolves.toBeNull();
    await expect(ownerAStore.listTasks()).resolves.toEqual({ tasks: [expect.objectContaining({ taskId: ownerATask.taskId })] });
    await expect(ownerBStore.listTasks()).resolves.toEqual({ tasks: [expect.objectContaining({ taskId: ownerBTask.taskId })] });
  });
});
