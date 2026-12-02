import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, test } from "vitest";
import { createMcpServer } from "../src/mcp/server";
import { d1, migratedSqlite } from "./support/sqlite-d1";

const OWNER = { ownerKey: "00000000-0000-4000-8000-0000000000d1", grantedScopes: ["runs:read"] as const };
const OTHER = "00000000-0000-4000-8000-0000000000d2";

describe("list_usability_tasks on a real database", () => {
  test("returns the account's tests with their title, stage, page and result link", async () => {
    const sqlite = migratedSqlite();
    sqlite.exec(`
      INSERT INTO users (id, email, name, role, created_at, updated_at) VALUES ('qa', 'qa@x.test', 'QA', 'qa', 'now', 'now');
      INSERT INTO projects (id, owner_user_id, name, created_at, updated_at) VALUES ('project', 'qa', 'P', 'now', 'now');
    `);
    const add = (id: string, owner: string, taskStatus: string, runStatus: string, created: string, title: string) => {
      sqlite.prepare(`INSERT INTO mcp_tasks (task_id, owner_key, status, created_at, last_updated_at) VALUES (?, ?, ?, ?, ?)`).run(id, owner, taskStatus, created, created);
      sqlite.prepare(`INSERT INTO test_runs (id, project_id, tester_id, status, target_url, instructions, created_at) VALUES (?, 'project', 'qa', ?, 'https://shop.example.com', ?, ?)`)
        .run(id, runStatus, `# ${title}\n\nDo it.`, created);
    };
    add("11111111-1111-4111-8111-111111111111", OWNER.ownerKey, "completed", "jamdev_submitted", "2026-11-20T10:00:00.000Z", "Make a purchase");
    add("22222222-2222-4222-8222-222222222222", OWNER.ownerKey, "working", "waiting_for_tester", "2026-11-21T10:00:00.000Z", "Create an account");
    add("33333333-3333-4333-8333-333333333333", OTHER, "working", "testing", "2026-11-22T10:00:00.000Z", "Not mine");
    sqlite.prepare(`INSERT INTO mcp_task_results (task_id, result_json, created_at) VALUES (?, ?, 'now')`)
      .run("11111111-1111-4111-8111-111111111111", JSON.stringify({ structuredContent: { jamUrl: "https://jam.dev/c/capture_1" } }));

    const server = createMcpServer({
      ASSETS_URL: "https://example.workers.dev",
      DB: d1(sqlite),
      HUB_QA_SEED_ID: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      TASK_CURSOR_SIGNING_SECRET: "test-cursor-signing-secret",
    }, OWNER, { publicOrigin: "https://mcp.hallwaytest.ai" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "list-test", version: "1.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const result = await client.callTool({ name: "list_usability_tasks", arguments: {} });
    const { tasks } = result.structuredContent as { tasks: Array<Record<string, unknown>> };

    expect(tasks.map((task) => task.title)).toEqual(["Create an account", "Make a purchase"]);
    expect(tasks[0]).toMatchObject({
      stage: "waiting_for_tester",
      targetUrl: "https://shop.example.com",
      testPageUrl: "https://mcp.hallwaytest.ai/app?view=tests&test=22222222-2222-4222-8222-222222222222",
    });
    expect(tasks[0]).not.toHaveProperty("jamUrl");
    expect(tasks[1]).toMatchObject({ stage: "result_ready", jamUrl: "https://jam.dev/c/capture_1" });
    const text = (result.content as Array<{ text: string }>)[0].text;
    expect(text).toContain('"Make a purchase"');
    expect(text).toContain("Result: https://jam.dev/c/capture_1");
  });
});
