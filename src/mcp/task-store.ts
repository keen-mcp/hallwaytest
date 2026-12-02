import type { TaskStore } from "@modelcontextprotocol/sdk/experimental/tasks/interfaces.js";
import type { Request, RequestId, Result, Task } from "@modelcontextprotocol/sdk/types.js";

export interface D1BoundStatementLike {
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta?: { changes?: number } }>;
}

export interface D1StatementLike {
  bind(...values: unknown[]): D1BoundStatementLike;
}

export interface D1DatabaseLike {
  prepare(query: string): D1StatementLike;
  batch(statements: D1BoundStatementLike[]): Promise<Array<{ meta?: { changes?: number } }>>;
}

type TaskRow = {
  task_id: string;
  status: Task["status"];
  ttl_ms: number | null;
  created_at: string;
  last_updated_at: string;
  poll_interval_ms: number | null;
  status_message: string | null;
};

type ResultRow = { result_json: string };

/** A listed task with the tester run behind it, when there is one. */
type ListedTaskRow = TaskRow & { instructions: string | null; target_url: string | null; run_status: string | null };

/** What list_usability_tasks shows about the run behind a task. */
export type ListedTask = Task & { run: { instructions: string | null; targetUrl: string | null; status: string | null } };

type PublicTaskRow = {
  task_id: string;
  status: Task["status"];
  created_at: string;
  last_updated_at: string;
  poll_interval_ms: number | null;
  status_message: string | null;
  result_json: string | null;
};

export type PublicTaskStatus = {
  taskId: string;
  runId: string;
  status: Task["status"];
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  pollAfterSeconds: number;
  jamUrl?: string;
};

export type TaskStoreOptions = {
  now?: () => Date;
  pageSize?: number;
  cursorSigningSecret?: string;
};

/**
 * Stable identity derived by request authentication. Never use an MCP transport session ID here.
 */
export type AuthenticatedTaskOwner = {
  ownerKey: string;
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TERMINAL_STATUSES = new Set<Task["status"]>(["completed", "failed", "cancelled"]);

export class D1TaskStore implements TaskStore {
  private readonly db: D1DatabaseLike;
  private readonly ownerKey: string;
  private readonly now: () => Date;
  private readonly pageSize: number;
  private readonly cursorSigningKey: Promise<CryptoKey>;

  constructor(
    db: D1DatabaseLike,
    authenticatedOwner: AuthenticatedTaskOwner,
    options: TaskStoreOptions = {},
  ) {
    const { ownerKey } = authenticatedOwner;
    if (!UUID_PATTERN.test(ownerKey)) {
      throw new Error("Task store owner key must be a UUID");
    }
    if (!options.cursorSigningSecret?.trim()) {
      throw new Error("Task store cursor signing secret must be non-empty");
    }
    this.db = db;
    this.ownerKey = ownerKey;
    this.now = options.now ?? (() => new Date());
    this.pageSize = options.pageSize ?? 10;
    this.cursorSigningKey = crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(options.cursorSigningSecret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"],
    );
  }

  async createTask(
    taskParams: { taskId?: string; ttl?: number | null; pollInterval?: number },
    _requestId: RequestId,
    _request: Request,
    _sessionId?: string,
  ): Promise<Task> {
    const ttl = taskParams.ttl ?? null;
    if (ttl !== null && (!Number.isFinite(ttl) || ttl < 0)) {
      throw new Error("Task TTL must be a non-negative finite number or null");
    }

    const createdAt = this.now().toISOString();
    const expiresAt = expiration(ttl, createdAt);
    const task: Task = {
      taskId: taskParams.taskId ?? crypto.randomUUID(),
      status: "working",
      ttl,
      createdAt,
      lastUpdatedAt: createdAt,
      pollInterval: taskParams.pollInterval ?? 1000,
    };
    await this.db
      .prepare(`-- task-store:create-task
        INSERT INTO mcp_tasks (
          task_id, owner_key, status, ttl_ms, created_at, last_updated_at, expires_at, poll_interval_ms, status_message
        ) VALUES (?, ?, 'working', ?, ?, ?, ?, ?, NULL)`)
      .bind(task.taskId, this.ownerKey, ttl, createdAt, createdAt, expiresAt, task.pollInterval)
      .run();
    return task;
  }

  async getTask(taskId: string, _sessionId?: string): Promise<Task | null> {
    const row = await this.db
      .prepare(`-- task-store:get-task
        SELECT task_id, status, ttl_ms, created_at, last_updated_at, poll_interval_ms, status_message
        FROM mcp_tasks
        WHERE owner_key = ? AND task_id = ? AND (expires_at IS NULL OR expires_at > ?)`)
      .bind(this.ownerKey, taskId, this.now().toISOString())
      .first<TaskRow>();
    return row ? toTask(row) : null;
  }

  async storeTaskResult(
    taskId: string,
    status: "completed" | "failed",
    result: Result,
    _sessionId?: string,
  ): Promise<void> {
    const task = await this.requireMutableTask(taskId);
    const updatedAt = this.now().toISOString();
    const expiresAt = expiration(task.ttl, task.createdAt);
    const responses = await this.db.batch([
      this.db
        .prepare(`-- task-store:store-result:insert
          INSERT INTO mcp_task_results (task_id, result_json, created_at)
          SELECT ?, ?, ?
          WHERE EXISTS (
            SELECT 1 FROM mcp_tasks
            WHERE task_id = ? AND owner_key = ? AND (expires_at IS NULL OR expires_at > ?)
              AND status NOT IN ('completed', 'failed', 'cancelled')
          )
          ON CONFLICT(task_id) DO NOTHING`)
        .bind(taskId, JSON.stringify(result), updatedAt, taskId, this.ownerKey, updatedAt),
      this.db
        .prepare(`-- task-store:store-result:update
          UPDATE mcp_tasks
        SET status = ?, last_updated_at = ?, expires_at = ?
        WHERE task_id = ? AND owner_key = ? AND (expires_at IS NULL OR expires_at > ?)
          AND status NOT IN ('completed', 'failed', 'cancelled')`)
        .bind(status, updatedAt, expiresAt, taskId, this.ownerKey, updatedAt),
    ]);

    if (responses[1]?.meta?.changes !== 1) {
      throw new Error(`Cannot store result for task ${taskId} in terminal status`);
    }
  }

  async getTaskResult(taskId: string, _sessionId?: string): Promise<Result> {
    const task = await this.getTask(taskId);
    if (!task) {
      throw new Error(`Task with ID ${taskId} not found`);
    }
    if (task.status !== "completed" && task.status !== "failed") {
      throw new Error(`Task ${taskId} has no result stored`);
    }

    const row = await this.db
      .prepare(`-- task-store:get-result
        SELECT result_json
        FROM mcp_task_results AS result
        JOIN mcp_tasks AS task ON task.task_id = result.task_id
        WHERE task.owner_key = ? AND task.task_id = ? AND (task.expires_at IS NULL OR task.expires_at > ?)
          AND task.status IN ('completed', 'failed')`)
      .bind(this.ownerKey, taskId, this.now().toISOString())
      .first<ResultRow>();
    if (!row) {
      throw new Error(`Task ${taskId} has no result stored`);
    }
    return JSON.parse(row.result_json) as Result;
  }

  async updateTaskStatus(
    taskId: string,
    status: Task["status"],
    statusMessage?: string,
    _sessionId?: string,
  ): Promise<void> {
    if (status === "completed" || status === "failed") {
      throw new Error("Completed and failed tasks must be finalized through storeTaskResult");
    }
    const task = await this.requireMutableTask(taskId);
    const updatedAt = this.now().toISOString();
    const expiresAt = expiration(task.ttl, task.createdAt);
    const response = await this.db
      .prepare(`-- task-store:update-status
        UPDATE mcp_tasks
        SET status = ?, status_message = ?, last_updated_at = ?, expires_at = ?
        WHERE task_id = ? AND owner_key = ? AND (expires_at IS NULL OR expires_at > ?)
          AND status NOT IN ('completed', 'failed', 'cancelled')`)
      .bind(status, statusMessage ?? null, updatedAt, expiresAt, taskId, this.ownerKey, updatedAt)
      .run();

    if (response.meta?.changes !== 1) {
      throw new Error(`Cannot update task ${taskId} from terminal status`);
    }
  }

  async deleteTaskForCompensation(taskId: string): Promise<void> {
    const response = await this.db
      .prepare(`-- task-store:delete-task-for-compensation
        DELETE FROM mcp_tasks WHERE task_id = ? AND owner_key = ? AND status = 'working'`)
      .bind(taskId, this.ownerKey)
      .run();
    if (response.meta?.changes !== 1) {
      throw new Error(`Cannot compensate task ${taskId}`);
    }
  }

  async listTasks(cursor?: string, _sessionId?: string): Promise<{ tasks: ListedTask[]; nextCursor?: string }> {
    const cursorValue = cursor ? await this.decodeCursor(cursor) : null;
    const rows = await this.db
      .prepare(`-- task-store:list-tasks
        SELECT task.task_id, task.status, task.ttl_ms, task.created_at, task.last_updated_at, task.poll_interval_ms, task.status_message,
          run.instructions, run.target_url, run.status AS run_status
        FROM mcp_tasks AS task
        LEFT JOIN test_runs AS run ON run.id = task.task_id
        WHERE task.owner_key = ? AND (task.expires_at IS NULL OR task.expires_at > ?)
          AND (? IS NULL OR task.created_at < ? OR (task.created_at = ? AND task.task_id < ?))
        ORDER BY task.created_at DESC, task.task_id DESC
        LIMIT ?`)
      .bind(
        this.ownerKey,
        this.now().toISOString(),
        cursorValue?.createdAt ?? null,
        cursorValue?.createdAt ?? null,
        cursorValue?.createdAt ?? null,
        cursorValue?.taskId ?? null,
        this.pageSize + 1,
      )
      .all<ListedTaskRow>();
    const hasMore = rows.results.length > this.pageSize;
    const page = rows.results.slice(0, this.pageSize);
    const lastTask = page.at(-1);

    return {
      tasks: page.map((row) => ({
        ...toTask(row),
        run: { instructions: row.instructions ?? null, targetUrl: row.target_url ?? null, status: row.run_status ?? null },
      })),
      ...(hasMore && lastTask ? { nextCursor: await this.encodeCursor(lastTask) } : {}),
    };
  }

  private async encodeCursor(task: TaskRow): Promise<string> {
    const payload = encodeCursorPayload(task);
    const signature = await crypto.subtle.sign(
      "HMAC",
      await this.cursorSigningKey,
      new TextEncoder().encode(`${this.ownerKey}.${payload}`),
    );
    return `${payload}.${toBase64Url(signature)}`;
  }

  private async decodeCursor(cursor: string): Promise<{ createdAt: string; taskId: string }> {
    try {
      const [payload, signature, extra] = cursor.split(".");
      if (!payload || !signature || extra) {
        throw new Error("invalid cursor signature");
      }
      const valid = await crypto.subtle.verify(
        "HMAC",
        await this.cursorSigningKey,
        fromBase64Url(signature),
        new TextEncoder().encode(`${this.ownerKey}.${payload}`),
      );
      if (!valid) {
        throw new Error("invalid cursor signature");
      }
      return decodeCursorPayload(payload);
    } catch {
      throw new Error("Invalid cursor");
    }
  }

  private async requireMutableTask(taskId: string): Promise<Task> {
    const task = await this.getTask(taskId);
    if (!task) {
      throw new Error(`Task with ID ${taskId} not found`);
    }
    if (TERMINAL_STATUSES.has(task.status)) {
      throw new Error(`Cannot update task ${taskId} from terminal status '${task.status}'`);
    }
    return task;
  }
}

/**
 * Creates a per-request TaskStore scoped to an authenticated owner, never an MCP session ID.
 */
export function createTaskStoreForAuthenticatedOwner(
  db: D1DatabaseLike,
  authenticatedOwner: AuthenticatedTaskOwner,
  options: TaskStoreOptions,
): D1TaskStore {
  return new D1TaskStore(db, authenticatedOwner, options);
}

export async function getPublicTaskStatusById(
  db: D1DatabaseLike,
  taskId: string,
): Promise<PublicTaskStatus | null> {
  const row = await db
    .prepare(`-- task-store:get-public-task
      SELECT task.task_id, task.status, task.created_at, task.last_updated_at,
        task.poll_interval_ms, task.status_message, result.result_json
      FROM mcp_tasks AS task
      LEFT JOIN mcp_task_results AS result ON result.task_id = task.task_id
      WHERE task.task_id = ? AND (task.expires_at IS NULL OR task.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`)
    .bind(taskId)
    .first<PublicTaskRow>();
  if (!row) return null;

  return {
    taskId: row.task_id,
    runId: row.task_id,
    status: row.status,
    ...(row.status_message ? { statusMessage: row.status_message } : {}),
    createdAt: row.created_at,
    lastUpdatedAt: row.last_updated_at,
    pollAfterSeconds: (row.poll_interval_ms ?? 1_000) / 1_000,
    ...(row.status === "completed" ? publicJamUrl(row.result_json) : {}),
  };
}

function toTask(row: TaskRow): Task {
  return {
    taskId: row.task_id,
    status: row.status,
    ttl: row.ttl_ms,
    createdAt: row.created_at,
    lastUpdatedAt: row.last_updated_at,
    ...(row.poll_interval_ms === null ? {} : { pollInterval: row.poll_interval_ms }),
    ...(row.status_message === null ? {} : { statusMessage: row.status_message }),
  };
}

function publicJamUrl(resultJson: string | null): { jamUrl: string } | Record<never, never> {
  if (!resultJson) return {};
  try {
    const result = JSON.parse(resultJson) as { structuredContent?: { jamUrl?: unknown } };
    return typeof result.structuredContent?.jamUrl === "string"
      ? { jamUrl: result.structuredContent.jamUrl }
      : {};
  } catch {
    return {};
  }
}

function expiration(ttl: number | null, updatedAt: string): string | null {
  return ttl === null ? null : new Date(new Date(updatedAt).getTime() + ttl).toISOString();
}

function encodeCursorPayload(task: TaskRow): string {
  return btoa(JSON.stringify({ createdAt: task.created_at, taskId: task.task_id }))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function decodeCursorPayload(cursor: string): { createdAt: string; taskId: string } {
  try {
    const encoded = cursor.replaceAll("-", "+").replaceAll("_", "/");
    const value = JSON.parse(atob(encoded)) as { createdAt?: unknown; taskId?: unknown };
    if (typeof value.createdAt !== "string" || typeof value.taskId !== "string" || !UUID_PATTERN.test(value.taskId)) {
      throw new Error("invalid cursor payload");
    }
    return { createdAt: value.createdAt, taskId: value.taskId };
  } catch {
    throw new Error("Invalid cursor");
  }
}

function toBase64Url(value: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(value)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function fromBase64Url(value: string): ArrayBuffer {
  const encoded = value.replaceAll("-", "+").replaceAll("_", "/");
  return Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0)).buffer as ArrayBuffer;
}
