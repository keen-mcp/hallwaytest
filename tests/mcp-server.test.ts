import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { describe, expect, test } from "vitest";
import { TEST_RUN_PROGRESS_ASSET_HASH } from "../src/mcp/config";
import { createMcpServer } from "../src/mcp/server";

/** Gives a fake database a funded credit balance so dispatch tests are not stopped by billing. */
function withCredits<T extends { prepare(query: string): unknown; batch(statements: never[]): unknown }>(db: T, balance = 100): T {
  return {
    ...db,
    prepare(query: string) {
      if (!query.includes("-- credits:")) return db.prepare(query);
      return {
        bind: () => ({
          first: async () => ({ balance }),
          all: async () => ({ results: [] }),
          run: async () => ({ meta: { changes: 1 } }),
        }),
      };
    },
    batch: (statements: never[]) => db.batch(statements),
  } as T;
}

const DEVELOPMENT_OWNER = {
  ownerKey: "00000000-0000-4000-8000-000000000001",
  grantedScopes: ["tests:dispatch", "runs:read", "runs:cancel", "jam:read"] as const,
};

test("MCP server source has no TypeScript syntax diagnostics", () => {
  const source = readFileSync(resolve("src/mcp/server.ts"), "utf8");
  const result = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
    reportDiagnostics: true,
  });

  expect(result.diagnostics).toEqual([]);
});

async function connectClient(assets?: { fetch(request: Request): Promise<Response> }) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer({
    ASSETS_URL: "https://example.workers.dev",
    DB: {} as never,
    HUB_QA_SEED_ID: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    TASK_CURSOR_SIGNING_SECRET: "test-cursor-signing-secret",
    ...(assets ? { ASSETS: assets } : {}),
  }, DEVELOPMENT_OWNER);
  const client = new Client({ name: "backend-contract-test", version: "1.0.0" });

  await server.connect(serverTransport);
  await client.connect(clientTransport);

  return client;
}

async function connectRunClient(status: string, statusMessage: string, jamUrl?: string) {
  const taskId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const ownerKey = DEVELOPMENT_OWNER.ownerKey;
  const task = {
    task_id: taskId,
    status,
    ttl_ms: null,
    created_at: "2026-07-15T12:00:00.000Z",
    last_updated_at: "2026-07-15T12:01:00.000Z",
    poll_interval_ms: 1000,
    status_message: statusMessage,
  };
  const result = JSON.stringify({ structuredContent: { jamUrl } });
  const db = {
    prepare(query: string) {
      return {
        bind: (...values: unknown[]) => ({
          first: async () => {
            if (query.includes("-- task-store:get-task")) return values[0] === ownerKey && values[1] === taskId ? task : null;
            if (query.includes("-- task-store:get-result")) return values[0] === ownerKey && values[1] === taskId ? { result_json: result } : null;
            throw new Error(`Unhandled query: ${query}`);
          },
          all: async () => ({ results: [] }),
          run: async () => ({ meta: { changes: 1 } }),
        }),
      };
    },
    batch: async () => [],
  };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer({
    ASSETS_URL: "https://example.workers.dev",
    DB: withCredits(db),
    HUB_QA_SEED_ID: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    TASK_CURSOR_SIGNING_SECRET: "test-cursor-signing-secret",
  }, DEVELOPMENT_OWNER);
  const client = new Client({ name: "backend-contract-test", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, taskId };
}

async function connectScopedClient(grantedScopes: Array<"tests:dispatch" | "runs:read" | "runs:cancel" | "jam:read">) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer({
    ASSETS_URL: "https://example.workers.dev",
    DB: {
      prepare: () => ({ bind: () => ({ first: async () => null, all: async () => ({ results: [] }), run: async () => ({ meta: { changes: 0 } }) }) }),
      batch: async () => [],
    },
    HUB_QA_SEED_ID: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    TASK_CURSOR_SIGNING_SECRET: "test-cursor-signing-secret",
  }, { ownerKey: DEVELOPMENT_OWNER.ownerKey, grantedScopes });
  const client = new Client({ name: "backend-contract-test", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

describe("test run MCP app", () => {
  test("creates task IDs and tracks existing tasks separately", async () => {
    const client = await connectClient();
    const { tools } = await client.listTools();
    const create = tools.find(({ name }) => name === "create_usability_task");
    const wait = tools.find(({ name }) => name === "wait_for_usability_result");

    expect(create?.inputSchema.required).not.toContain("taskId");
    expect(create?.inputSchema.properties).not.toHaveProperty("taskId");
    expect(wait?.inputSchema.required).toContain("taskId");
    expect(wait?.inputSchema.properties).toEqual({ taskId: expect.objectContaining({ type: "string" }) });
  });

  test("advertises an interactive dispatch tool that can also run as an MCP task", async () => {
    const client = await connectClient();
    const { tools } = await client.listTools();
    const planner = tools.find(({ name }) => name === "plan_usability_test_suite");
    const create = tools.find(({ name }) => name === "create_usability_task");
    const wait = tools.find(({ name }) => name === "wait_for_usability_result");
    const cancel = tools.find(({ name }) => name === "cancel_test_run");

    expect(tools.map(({ name }) => name)).toEqual([
      "plan_usability_test_suite",
      "plan_jam_ux_audit",
      "create_usability_task",
      "wait_for_usability_result",
      "get_usability_result",
      "list_usability_tasks",
      "cancel_test_run",
      "list_mobile_apps",
      "list_mobile_recordings",
      "mobile_get_details",
      "mobile_get_user_events",
      "mobile_get_video_transcript",
      "mobile_get_frames",
      "mobile_get_errors",
      "mobile_get_metrics",
      "mobile_get_console_logs",
      "mobile_get_network_requests",
      "setup_mobile_sdk",
      "jam_get_details",
      "jam_get_user_events",
      "jam_get_video_transcript",
      "jam_get_frames",
      "jam_get_console_logs",
      "jam_get_network_requests",
    ]);
    expect(planner).toMatchObject({
      name: "plan_usability_test_suite",
      inputSchema: { type: "object", properties: {} },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { ui: { visibility: ["model"] } },
    });
    expect(planner?._meta?.ui).not.toHaveProperty("resourceUri");
    expect(planner?.description).toEqual(expect.stringContaining("Generates a complete Markdown (.md) file with a usability test suite"));
    expect(planner?.description).toEqual(expect.stringContaining("Do NOT use for: a single task"));
    expect(planner?.description).toEqual(expect.stringContaining("Mine all available project/session context"));
    expect(planner?.description).toEqual(expect.stringContaining("Runs autonomously in two phases"));
    expect(planner?.description).toEqual(expect.stringContaining("Critical: failure loses a sale or account immediately"));
    expect(planner?.description).toEqual(expect.stringContaining("<details>"));
    expect(planner?.description).toEqual(expect.stringContaining("Each task block requires, in order: Role, Situation, Goal, Stop when"));
    expect(planner?.description).toEqual(expect.stringContaining("literal values only"));
    expect(planner?.description).toEqual(expect.stringContaining("Tester-facing fields must be leak-free"));
    expect(planner?.description).toEqual(expect.stringContaining("American\n  English test data"));
    expect(planner?.description).toEqual(expect.stringContaining("Once the .md document is produced, STOP COMPLETELY"));
    expect(planner?.description).toEqual(expect.stringContaining("No tool calls of any kind"));
    expect(planner?.description).toEqual(expect.stringContaining("MARKDOWN FORMATTING"));
    expect(planner?.description).toEqual(expect.stringContaining("real newline characters"));
    expect(planner?.description).toEqual(expect.stringContaining("single backticks"));
    const jamAudit = tools.find(({ name }) => name === "plan_jam_ux_audit");
    expect(jamAudit).toMatchObject({
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: { type: "object", properties: {} },
      _meta: { ui: { visibility: ["model"] } },
    });
    expect(jamAudit?.description).toContain("test-case context");
    expect(jamAudit?.description).toContain("1. get_jam_details");
    expect(jamAudit?.description).toContain("timestamp - elapsedMs");
    expect(jamAudit?.description).toContain("startFrom=");
    expect(jamAudit?.description).toContain("OUTPUT — PHASE 1 (visible, exactly 3 elements, this order)");
    expect(jamAudit?.description).toContain("Do NOT edit code.");
    expect(create).toMatchObject({
      name: "create_usability_task",
      inputSchema: {
        type: "object",
        properties: {
          targetUrl: { type: "string" },
          instructions: { type: "string" },
        },
      },
      annotations: { readOnlyHint: false },
      _meta: { ui: { visibility: ["model"] } },
    });
    expect(create?._meta?.ui).not.toHaveProperty("resourceUri");
    expect(create?.description).toContain("returns the dispatched taskId immediately");
    expect(create?.description).toContain("wait_for_usability_result");
    expect(create?.description).toContain("MARKDOWN FORMATTING");
    expect(create?.description).toContain("real newline characters");
    expect(create?.description).toContain("Why this matters here");
    expect(create?.inputSchema.properties).not.toHaveProperty("projectId");
    expect(create?.inputSchema.properties).not.toHaveProperty("testerId");
    expect(create?.inputSchema.properties?.instructions).toMatchObject({
      description: expect.stringContaining("Markdown"),
    });
    expect(create?.inputSchema.properties?.instructions).toMatchObject({
      description: expect.stringContaining("real newlines"),
    });
    expect(create?.inputSchema.properties?.instructions).toMatchObject({
      description: expect.stringContaining("backticks"),
    });
    expect(wait).toMatchObject({
      name: "wait_for_usability_result",
      inputSchema: { type: "object", properties: { taskId: { type: "string" } } },
      outputSchema: {
        properties: {
          runId: { type: "string" },
          taskId: { type: "string" },
          status: { type: "string" },
          statusMessage: { type: "string" },
          createdAt: { type: "string" },
          lastUpdatedAt: { type: "string" },
        },
      },
      _meta: {
        ui: { resourceUri: "ui://widget/test-run-progress-v6.html" },
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    });
    expect(wait).toMatchObject({ execution: { taskSupport: "forbidden" } });
    // Dispatch may run as an MCP task; waiting on a result never does, it keeps a plain request open.
    expect((client as unknown as { getServerCapabilities(): { tasks?: unknown } }).getServerCapabilities()).toHaveProperty("tasks.requests.tools.call");
    expect(create).toMatchObject({ execution: { taskSupport: "optional" } });
    expect(wait?.description).toContain("result for a taskId");
    expect(wait?.description).toContain("keeps the request open");
    expect(wait?.description).toContain("15 minutes");
    expect(cancel).toMatchObject({
      annotations: { destructiveHint: true },
      inputSchema: { properties: { taskId: { type: "string" } } },
    });
    expect(tools.find(({ name }) => name === "jam_get_console_logs")).toMatchObject({
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: { properties: { jamId: { type: "string" }, logLevel: { type: "string" }, limit: { type: "integer" } } },
    });
  });

  test("documents every tool on the public docs page", async () => {
    const client = await connectClient();
    const { tools } = await client.listTools();
    const docs = readFileSync(resolve("public/docs.html"), "utf8");
    const documented = [...docs.matchAll(/<article class="tool card" id="([a-z_]+)">/g)].map(([, name]) => name);

    expect(documented.sort()).toEqual(tools.map(({ name }) => name).sort());
  });

  test("gives every tool an annotations.title for directory listings", async () => {
    const client = await connectClient();
    const { tools } = await client.listTools();

    for (const tool of tools) {
      expect(tool.annotations?.title, tool.name).toBe(tool.title);
    }
  });

  test("plans a suite without producing user-visible output", async () => {
    const client = await connectClient();

    const result = await client.callTool({ name: "plan_usability_test_suite", arguments: {} });

    expect(result).toEqual({ content: [] });
  });

  test("creates a working run through a normal InMemory client call", async () => {
    const taskId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const queries: string[] = [];
    let createdTask = false;
    let statusMessage: string | null = null;
    const db = {
      prepare(query: string) {
        queries.push(query);
        return {
          bind: (..._values: unknown[]) => ({
            first: async () => {
              if (query.includes("-- owner-default-project:resolve")) {
                return {
                  project_id: `mcp-default-${DEVELOPMENT_OWNER.ownerKey}`,
                  tester_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                };
              }
              if (query.includes("-- task-store:get-task") && createdTask) {
                return {
                  task_id: taskId,
                  status: "working",
                  ttl_ms: null,
                  created_at: "2026-07-15T12:00:00.000Z",
                  last_updated_at: "2026-07-15T12:00:00.000Z",
                  poll_interval_ms: 10000,
                  status_message: statusMessage,
                };
              }
              return null;
            },
            all: async () => ({ results: [] }),
            run: async () => {
              if (query.includes("-- task-store:create-task")) createdTask = true;
              if (query.includes("-- task-store:update-status")) statusMessage = "Waiting for QA tester";
              return { meta: { changes: 1 } };
            },
          }),
        };
      },
      batch: async () => [],
    };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const dispatched: unknown[] = [];
    const server = createMcpServer({
      ASSETS_URL: "https://example.workers.dev",
      DB: withCredits(db),
      HUB_QA_SEED_ID: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      TASK_CURSOR_SIGNING_SECRET: "test-cursor-signing-secret",
    }, DEVELOPMENT_OWNER, { onTaskDispatched: (task) => void dispatched.push(task) });
    const client = new Client({ name: "backend-contract-test", version: "1.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const result = await client.callTool({
      name: "create_usability_task",
      arguments: { taskId, targetUrl: "https://example.test", instructions: "Check the checkout flow" },
    });

    expect(dispatched).toEqual([{ taskId: expect.any(String), targetUrl: "https://example.test", instructions: "Check the checkout flow" }]);

    expect(result).toMatchObject({
      content: [{ text: expect.stringContaining("A human tester now runs it") }],
      structuredContent: {
        taskId,
        runId: taskId,
        status: "working",
        statusMessage: "Waiting for QA tester",
        pollAfterSeconds: 10,
      },
    });
    const text = (result.content as Array<{ text: string }>)[0].text;
    const createdId = dispatched[0]?.taskId;
    expect(text).toContain(`https://example.workers.dev/api/tasks/${createdId}/status`);
    expect(text).toContain(`call get_usability_result with taskId ${createdId}`);
    expect(queries).toContainEqual(expect.stringContaining("-- task-store:create-task"));
    expect(queries).toContainEqual(expect.stringContaining("-- task-store:update-status"));
  });

  test.skip("deprecated caller-supplied dispatch task ID contract", async () => {
    const taskId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    let persistedTaskId: unknown;
    let persistedRunId: unknown;
    const db = {
      prepare(query: string) {
        return {
          bind: (..._values: unknown[]) => ({
            first: async () => {
              if (query.includes("-- owner-default-project:resolve")) {
                return {
                  project_id: `mcp-default-${DEVELOPMENT_OWNER.ownerKey}`,
                  tester_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                };
              }
              if (query.includes("-- task-store:get-task") && persistedTaskId === taskId) {
                return {
                  task_id: taskId,
                  status: "working",
                  ttl_ms: null,
                  created_at: "2026-07-15T12:00:00.000Z",
                  last_updated_at: "2026-07-15T12:00:00.000Z",
                  poll_interval_ms: 10000,
                  status_message: "Waiting for QA tester",
                };
              }
              return null;
            },
            all: async () => ({ results: [] }),
            run: async () => {
              if (query.includes("-- task-store:create-task")) persistedTaskId = values[0];
              if (query.includes("-- hub-runs:create")) persistedRunId = values[0];
              return { meta: { changes: 1 } };
            },
          }),
        };
      },
      batch: async () => [],
    };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createMcpServer({
      ASSETS_URL: "https://example.workers.dev",
      DB: withCredits(db),
      HUB_QA_SEED_ID: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      TASK_CURSOR_SIGNING_SECRET: "test-cursor-signing-secret",
    }, DEVELOPMENT_OWNER);
    const client = new Client({ name: "backend-contract-test", version: "1.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const { tools } = await client.listTools();
    const dispatch = tools.find(({ name }) => name === "dispatch_usability_task");
    expect(dispatch).toMatchObject({
      inputSchema: {
        required: expect.arrayContaining(["taskId"]),
        properties: { taskId: { type: "string", format: "uuid" } },
      },
    });

    const result = await client.callTool({
      name: "dispatch_usability_task",
      arguments: { taskId, targetUrl: "https://example.test", instructions: "Check the checkout flow" },
    });

    expect(persistedTaskId).toBe(taskId);
    expect(persistedRunId).toBe(taskId);
    expect(result).toMatchObject({ structuredContent: { taskId, runId: taskId } });
  });

  test("creates a working run when the scenario does not include a target URL", async () => {
    const taskId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    let createdTask = false;
    const db = {
      prepare(query: string) {
        return {
          bind: () => ({
            first: async () => {
              if (query.includes("-- owner-default-project:resolve")) {
                return { project_id: `mcp-default-${DEVELOPMENT_OWNER.ownerKey}`, tester_id: taskId };
              }
              if (query.includes("-- task-store:get-task") && createdTask) {
                return {
                  task_id: taskId,
                  status: "working",
                  ttl_ms: null,
                  created_at: "2026-07-15T12:00:00.000Z",
                  last_updated_at: "2026-07-15T12:00:00.000Z",
                  poll_interval_ms: 10000,
                  status_message: "Waiting for QA tester",
                };
              }
              return null;
            },
            all: async () => ({ results: [] }),
            run: async () => {
              if (query.includes("-- task-store:create-task")) createdTask = true;
              return { meta: { changes: 1 } };
            },
          }),
        };
      },
      batch: async () => [],
    };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createMcpServer({
      ASSETS_URL: "https://example.workers.dev",
      DB: withCredits(db),
      HUB_QA_SEED_ID: taskId,
      TASK_CURSOR_SIGNING_SECRET: "test-cursor-signing-secret",
    }, DEVELOPMENT_OWNER);
    const client = new Client({ name: "backend-contract-test", version: "1.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const result = await client.callTool({
      name: "create_usability_task",
      arguments: { taskId, instructions: "Start from the shop homepage and evaluate checkout." },
    });

    expect(result).toMatchObject({
      structuredContent: { taskId, status: "working", statusMessage: "Waiting for QA tester" },
    });
  });

  test("creates immediately and leaves result waiting to the wait tool", async () => {
    const taskId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    let createdTask = false;
    let waited = false;
    const db = {
      prepare(query: string) {
        return {
          bind: (..._values: unknown[]) => ({
            first: async () => {
              if (query.includes("-- owner-default-project:resolve")) {
                return { project_id: `mcp-default-${DEVELOPMENT_OWNER.ownerKey}`, tester_id: taskId };
              }
              if (query.includes("-- task-store:get-task") && createdTask) {
                return {
                  task_id: taskId,
                  status: waited ? "completed" : "working",
                  ttl_ms: null,
                  created_at: "2026-07-15T12:00:00.000Z",
                  last_updated_at: "2026-07-15T12:01:00.000Z",
                  poll_interval_ms: 10000,
                  status_message: waited ? "Jam capture submitted" : "Waiting for QA tester",
                };
              }
              if (query.includes("-- task-store:get-result") && waited) {
                return { result_json: JSON.stringify({ structuredContent: { jamUrl: "https://jam.dev/c/capture-1" } }) };
              }
              return null;
            },
            all: async () => ({ results: [] }),
            run: async () => {
              if (query.includes("-- task-store:create-task")) createdTask = true;
              return { meta: { changes: 1 } };
            },
          }),
        };
      },
      batch: async () => [],
    };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createMcpServer({
      ASSETS_URL: "https://example.workers.dev",
      DB: withCredits(db),
      HUB_QA_SEED_ID: taskId,
      TASK_CURSOR_SIGNING_SECRET: "test-cursor-signing-secret",
      QA_RUN_WAITER: {
        idFromName: () => "waiter-id",
        get: () => ({ fetch: async () => {
          waited = true;
          return new Response(null, { status: 204 });
        } }),
      } as never,
    }, DEVELOPMENT_OWNER);
    const client = new Client({ name: "backend-contract-test", version: "1.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const created = await client.callTool({
      name: "create_usability_task",
      arguments: { taskId, instructions: "Start from the shop homepage and evaluate checkout." },
    });

    expect(created).toMatchObject({
      structuredContent: {
        taskId,
        runId: taskId,
        status: "working",
        statusMessage: "Waiting for QA tester",
        createdAt: "2026-07-15T12:00:00.000Z",
        lastUpdatedAt: "2026-07-15T12:01:00.000Z",
      },
    });
    expect(waited).toBe(false);

    const tracked = await client.callTool({
      name: "wait_for_usability_result",
      arguments: { taskId },
    });

    expect(waited).toBe(true);
    expect(tracked).toMatchObject({
      structuredContent: {
        taskId,
        status: "completed",
        statusMessage: "Jam capture submitted",
        jamUrl: "https://jam.dev/c/capture-1",
        pollAfterSeconds: 10,
      },
    });
  });

  test("returns creation without waiting on progress notifications", async () => {
    const taskId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    let createdTask = false;
    const db = {
      prepare(query: string) {
        return {
          bind: () => ({
            first: async () => {
              if (query.includes("-- owner-default-project:resolve")) {
                return { project_id: `mcp-default-${DEVELOPMENT_OWNER.ownerKey}`, tester_id: taskId };
              }
              if (query.includes("-- task-store:get-task") && createdTask) {
                return {
                  task_id: taskId,
                  status: "working",
                  ttl_ms: null,
                  created_at: "2026-07-15T12:00:00.000Z",
                  last_updated_at: "2026-07-15T12:00:00.000Z",
                  poll_interval_ms: 10000,
                  status_message: "Waiting for QA tester",
                };
              }
              return null;
            },
            all: async () => ({ results: [] }),
            run: async () => {
              if (query.includes("-- task-store:create-task")) createdTask = true;
              return { meta: { changes: 1 } };
            },
          }),
        };
      },
      batch: async () => [],
    };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createMcpServer({
      ASSETS_URL: "https://example.workers.dev",
      DB: withCredits(db),
      HUB_QA_SEED_ID: taskId,
      TASK_CURSOR_SIGNING_SECRET: "test-cursor-signing-secret",
    }, DEVELOPMENT_OWNER);
    const client = new Client({ name: "backend-contract-test", version: "1.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const progress: Array<{ progress: number; total?: number; message?: string }> = [];

    const result = await (client as unknown as {
      request: (request: unknown, schema: typeof CallToolResultSchema, options: { onprogress: (update: { progress: number; total?: number; message?: string }) => void }) => Promise<{ structuredContent: { taskId: string; status: string; statusMessage?: string; pollAfterSeconds?: number } }>;
    }).request(
      {
        method: "tools/call",
        params: {
          name: "create_usability_task",
          arguments: { taskId, targetUrl: "https://example.test", instructions: "Check the checkout flow" },
          _meta: { progressToken: "dispatch-progress" },
        },
      },
      CallToolResultSchema,
      { onprogress: (update) => progress.push(update) },
    );

    expect(progress).toEqual([]);
    expect(result.structuredContent).toMatchObject({ status: "working", statusMessage: "Waiting for QA tester", pollAfterSeconds: 10 });
  });

  test("instructs the model to resume after a wait segment expires", async () => {
    const taskId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const task = {
      task_id: taskId,
      status: "working",
      ttl_ms: null,
      created_at: "2026-07-15T12:00:00.000Z",
      last_updated_at: "2026-07-15T12:01:00.000Z",
      poll_interval_ms: 10_000,
      status_message: "Waiting for QA tester",
    };
    const db = {
      prepare(query: string) {
        return {
          bind: (...values: unknown[]) => ({
            first: async () => {
              if (query.includes("-- task-store:get-task")) {
                return values[0] === DEVELOPMENT_OWNER.ownerKey && values[1] === taskId ? task : null;
              }
              return null;
            },
            all: async () => ({ results: [] }),
            run: async () => ({ meta: { changes: 1 } }),
          }),
        };
      },
      batch: async () => [],
    };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createMcpServer({
      ASSETS_URL: "https://example.workers.dev",
      DB: withCredits(db),
      HUB_QA_SEED_ID: taskId,
      TASK_CURSOR_SIGNING_SECRET: "test-cursor-signing-secret",
      QA_RUN_WAITER: {
        idFromName: () => "waiter-id",
        get: () => ({ fetch: async () => new Response("Timed out waiting for QA", { status: 504 }) }),
      } as never,
    }, DEVELOPMENT_OWNER);
    const client = new Client({ name: "backend-contract-test", version: "1.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const result = await client.callTool({ name: "wait_for_usability_result", arguments: { taskId } });

    expect(result.content).toEqual([expect.objectContaining({
      text: expect.stringContaining("Immediately call wait_for_usability_result again"),
    })]);
  });

  test.each(["javascript:alert(1)", "ftp://example.test", "mailto:test@example.test"])(
    "rejects non-web task target URL %s",
    async (targetUrl) => {
      const client = await connectClient();

      const result = await client.callTool({
        name: "create_usability_task",
        arguments: {
          taskId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          targetUrl,
          instructions: "Check the checkout flow",
          projectId: "project-1",
          testerId: "qa-1",
        },
      });

      expect(result.isError).toBe(true);
    },
  );

  test("serves the test-run progress resource with strict Worker-origin CSP", async () => {
    const client = await connectClient();
    const resource = await client.readResource({ uri: "ui://widget/test-run-progress-v8.html" });
    const content = resource.contents[0];

    expect(content).toMatchObject({
      uri: "ui://widget/test-run-progress-v8.html",
      mimeType: RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: true,
          csp: {
            resourceDomains: ["https://example.workers.dev"],
            connectDomains: ["https://example.workers.dev"],
          },
        },
        "openai/widgetCSP": {
          resource_domains: ["https://example.workers.dev"],
          connect_domains: ["https://example.workers.dev"],
        },
      },
    });
    expect(content.text).toContain("<!doctype html>");
    expect(TEST_RUN_PROGRESS_ASSET_HASH).toMatch(/^[a-f0-9]{12}$/);
    expect(content.text).toContain(`/widgets/test-run-progress-${TEST_RUN_PROGRESS_ASSET_HASH}.js`);
    expect(content.text).toContain('<meta name="worker-origin" content="https://example.workers.dev">');
  });

  test("serves the legacy progress resource used by existing ChatGPT connectors", async () => {
    const client = await connectClient();

    const resource = await client.readResource({ uri: "ui://widget/test-run-progress-v6.html" });

    expect(resource.contents[0]).toMatchObject({
      uri: "ui://widget/test-run-progress-v6.html",
      mimeType: RESOURCE_MIME_TYPE,
    });
  });

  test("inlines the built widget document so existing app iframes do not load hashed assets", async () => {
    const client = await connectClient({
      fetch: async (request) => {
        expect(request.url).toBe(`https://example.workers.dev/test-run-progress-${TEST_RUN_PROGRESS_ASSET_HASH}.html`);
        return new Response("<!doctype html><html><head></head><body><script>window.widgetLoaded = true;</script></body></html>");
      },
    });

    const resource = await client.readResource({ uri: "ui://widget/test-run-progress-v8.html" });

    expect(resource.contents[0]?.text).toContain("window.widgetLoaded = true;");
    expect(resource.contents[0]?.text).not.toContain(`/widgets/test-run-progress-${TEST_RUN_PROGRESS_ASSET_HASH}.js`);
    expect(resource.contents[0]?.text).toContain('<meta name="worker-origin" content="https://example.workers.dev">');
  });

  test.each([
    {
      status: "working",
      statusMessage: "Waiting for QA tester",
      narration: "Waiting for QA tester. Check again in 1 second.",
    },
    {
      status: "working",
      statusMessage: "QA tester accepted the task",
      narration: "QA tester accepted the task. Check again in 1 second.",
    },
    {
      status: "working",
      statusMessage: "QA testing in progress",
      narration: "QA testing in progress. Check again in 1 second.",
    },
    {
      status: "completed",
      statusMessage: "Jam capture submitted",
      jamUrl: "https://jam.dev/c/capture-1",
      narration: "Jam capture submitted. View the Jam capture at https://jam.dev/c/capture-1.",
    },
  ])("narrates $statusMessage for model polling", async ({ status, statusMessage, jamUrl, narration }) => {
    const { client, taskId } = await connectRunClient(status, statusMessage, jamUrl);

    const result = await client.callTool({ name: "wait_for_usability_result", arguments: { taskId } });

    expect(result).toMatchObject({
      content: [{ type: "text", text: narration }],
      structuredContent: {
        taskId,
        status,
        statusMessage,
          pollAfterSeconds: 1,
        ...(jamUrl ? { jamUrl } : {}),
      },
    });
  });

  test("rejects a tool call when its OAuth scope was not granted", async () => {
    const client = await connectScopedClient([]);

    const result = await client.callTool({
      name: "wait_for_usability_result",
      arguments: { taskId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
    });

    expect(result).toMatchObject({ isError: true, content: [{ text: "Insufficient scope: runs:read." }] });
  });


  test("tells the model the whole workflow when a client connects", async () => {
    const client = await connectClient();
    const { tools } = await client.listTools();
    const instructions = client.getInstructions() ?? "";

    expect(client.getServerVersion()?.name).toBe("hallwaytest");
    expect(instructions.split(/\s+/).length).toBeLessThanOrEqual(320);
    // Every tool the model should pick on its own is named, so a renamed tool breaks this test
    // until the overview is updated. jam_* and mobile_* are named as families.
    const named = tools
      .map(({ name }) => name)
      .filter((name) => !name.startsWith("jam_get_") && !name.startsWith("mobile_get_") && name !== "cancel_test_run");
    for (const name of named) expect(instructions).toContain(name);
    expect(instructions).toContain("jam_* tools");
    expect(instructions).toContain("mobile_* tools");
    expect(instructions).toContain("not permission to send");
    expect(instructions).toContain("Change code only for the fixes the person picks");
  });

  test("offers three slash commands that start the workflow", async () => {
    const client = await connectClient();
    const { prompts } = await client.listPrompts();

    expect(prompts.map(({ name }) => name)).toEqual(["test-usability", "audit-recording", "check-status"]);
    expect(prompts.find(({ name }) => name === "audit-recording")?.arguments).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "recording", required: true }),
    ]));

    const plan = await client.getPrompt({ name: "test-usability", arguments: { target_url: "https://shop.example", focus: "checkout" } });
    expect(plan.messages).toHaveLength(1);
    expect(plan.messages[0]).toMatchObject({ role: "user", content: { type: "text" } });
    const planText = (plan.messages[0].content as { text: string }).text;
    expect(planText).toContain("plan_usability_test_suite");
    expect(planText).toContain("https://shop.example");
    expect(planText).toContain("checkout");
    expect(planText).toContain("Do not send any task");

    const byTask = await client.getPrompt({ name: "audit-recording", arguments: { recording: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } });
    expect((byTask.messages[0].content as { text: string }).text).toContain("Call get_usability_result with that taskId first");
    const byLink = await client.getPrompt({ name: "audit-recording", arguments: { recording: "https://jam.dev/c/abc", goal: "buy a gift card" } });
    const byLinkText = (byLink.messages[0].content as { text: string }).text;
    expect(byLinkText).toContain("https://jam.dev/c/abc");
    expect(byLinkText).toContain("buy a gift card");
    expect(byLinkText).not.toContain("get_usability_result");

    const one = await client.getPrompt({ name: "check-status", arguments: { task_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } });
    expect((one.messages[0].content as { text: string }).text).toContain("get_usability_result");
    const all = await client.getPrompt({ name: "check-status", arguments: {} });
    expect((all.messages[0].content as { text: string }).text).toContain("list_usability_tasks");
  });

  test.each([
    {
      status: "working",
      statusMessage: "QA testing in progress",
      narration: "QA testing in progress. Not finished yet. Tell the user and stop; check again with get_usability_result when they ask.",
    },
    {
      status: "failed",
      statusMessage: "Tester could not open the site",
      narration: "Tester could not open the site. No recording will arrive for this task.",
    },
    {
      status: "completed",
      statusMessage: "Jam capture submitted",
      jamUrl: "https://jam.dev/c/capture-1",
      narration: "Jam capture submitted. View the Jam capture at https://jam.dev/c/capture-1.",
    },
  ])("answers $status immediately with get_usability_result", async ({ status, statusMessage, jamUrl, narration }) => {
    const { client, taskId } = await connectRunClient(status, statusMessage, jamUrl);

    const result = await client.callTool({ name: "get_usability_result", arguments: { taskId } });

    expect(result).toMatchObject({
      content: [{ type: "text", text: narration }],
      structuredContent: { taskId, status, statusMessage, ...(jamUrl ? { jamUrl } : {}) },
    });
  });

  test("advertises get_usability_result as the immediate check with the progress widget", async () => {
    const client = await connectClient();
    const { tools } = await client.listTools();
    const get = tools.find(({ name }) => name === "get_usability_result");

    expect(get).toMatchObject({
      inputSchema: { properties: { taskId: { type: "string" } }, required: ["taskId"] },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: "ui://widget/test-run-progress-v6.html" } },
    });
    expect(get?.description).toContain("without waiting");
    expect(get?.description).toContain("plan_jam_ux_audit");
  });

  test("lists only the owner's tasks, newest first", async () => {
    const ownerKey = DEVELOPMENT_OWNER.ownerKey;
    const rows = [
      { task_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", status: "working", ttl_ms: null, created_at: "2026-10-22T10:00:00.000Z", last_updated_at: "2026-10-22T10:05:00.000Z", poll_interval_ms: 1000, status_message: "QA testing in progress", instructions: "# Make a purchase\n\nBuy something.", target_url: "https://shop.example.com", run_status: "testing" },
      { task_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", status: "completed", ttl_ms: null, created_at: "2026-10-21T09:00:00.000Z", last_updated_at: "2026-10-21T09:40:00.000Z", poll_interval_ms: 1000, status_message: null, instructions: null, target_url: null, run_status: null },
    ];
    const queriedOwners: unknown[] = [];
    const db = {
      prepare(query: string) {
        return {
          bind: (...values: unknown[]) => ({
            first: async () => null,
            all: async () => {
              if (!query.includes("-- task-store:list-tasks")) throw new Error(`Unhandled query: ${query}`);
              queriedOwners.push(values[0]);
              return { results: rows };
            },
            run: async () => ({ meta: { changes: 1 } }),
          }),
        };
      },
      batch: async () => [],
    };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createMcpServer({
      ASSETS_URL: "https://example.workers.dev",
      DB: db,
      HUB_QA_SEED_ID: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      TASK_CURSOR_SIGNING_SECRET: "test-cursor-signing-secret",
    }, DEVELOPMENT_OWNER);
    const client = new Client({ name: "backend-contract-test", version: "1.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const result = await client.callTool({ name: "list_usability_tasks", arguments: {} });

    expect(queriedOwners).toEqual([ownerKey]);
    expect(result.structuredContent).toEqual({
      tasks: [
        {
          taskId: rows[0].task_id,
          title: "Make a purchase",
          status: "working",
          stage: "testing",
          statusMessage: "QA testing in progress",
          targetUrl: "https://shop.example.com",
          createdAt: rows[0].created_at,
          lastUpdatedAt: rows[0].last_updated_at,
          testPageUrl: `https://example.workers.dev/app?view=tests&test=${rows[0].task_id}`,
        },
        {
          taskId: rows[1].task_id,
          status: "completed",
          stage: "result_ready",
          createdAt: rows[1].created_at,
          lastUpdatedAt: rows[1].last_updated_at,
          testPageUrl: `https://example.workers.dev/app?view=tests&test=${rows[1].task_id}`,
        },
      ],
    });
    expect((result.content as Array<{ text: string }>)[0].text).toContain("2 tasks, newest first");
  });

  test("refuses a forged list cursor without throwing", async () => {
    const client = await connectScopedClient(["runs:read"]);

    const result = await client.callTool({ name: "list_usability_tasks", arguments: { cursor: "forged.cursor" } });

    expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("cursor is not valid") }] });
  });

});
