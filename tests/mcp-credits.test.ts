import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, test } from "vitest";
import { createCreditLedger, TEST_REQUEST_COST } from "../src/credits/ledger";
import { createMcpServer, type McpServerHooks } from "../src/mcp/server";
import type { D1DatabaseLike } from "../src/mcp/task-store";
import { d1, migratedSqlite } from "./support/sqlite-d1";

const OWNER = {
  ownerKey: "00000000-0000-4000-8000-0000000000aa",
  grantedScopes: ["tests:dispatch", "runs:read", "runs:cancel", "jam:read"] as const,
};
const SEED_QA = "00000000-0000-4000-8000-0000000000bb";

let sqlite: DatabaseSync;
let db: D1DatabaseLike;

beforeEach(() => {
  sqlite = migratedSqlite();
  db = d1(sqlite);
});

async function fund(amount: number) {
  await createCreditLedger(db).grant({ userId: OWNER.ownerKey, amount, note: null, actor: { id: "admin", email: "admin@hallwaytest.ai" } });
}

async function requestTest(database: D1DatabaseLike = db, hooks: McpServerHooks = {}) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer({
    ASSETS_URL: "https://example.workers.dev",
    DB: database,
    HUB_QA_SEED_ID: SEED_QA,
    TASK_CURSOR_SIGNING_SECRET: "test-cursor-signing-secret",
  }, OWNER, hooks);
  const client = new Client({ name: "credits-test", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client.callTool({
    name: "create_usability_task",
    arguments: { targetUrl: "https://shop.example.com", instructions: "**Goal:** Buy a gift card" },
  });
}

const count = (table: string) => (sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

describe("charging for usability tests", () => {
  test(`takes ${TEST_REQUEST_COST} credits for each requested test and links the charge to it`, async () => {
    await fund(25);

    const result = await requestTest();

    expect(result.isError).toBeFalsy();
    expect(await createCreditLedger(db).balance(OWNER.ownerKey)).toBe(15);
    const spend = sqlite.prepare("SELECT amount, kind, note, task_id FROM credit_transactions WHERE kind = 'spend'").get() as Record<string, unknown>;
    const run = sqlite.prepare("SELECT id FROM test_runs").get() as { id: string };
    expect(spend).toEqual({ amount: -10, kind: "spend", note: "Usability test: Buy a gift card", task_id: run.id });
  });

  test("refuses the request and asks for a top-up when the balance is short", async () => {
    await fund(9);

    const result = await requestTest();

    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ text: string }>)[0].text;
    expect(text).toContain("Not enough credits");
    expect(text).toContain("costs 10 credits and the balance is 9 credits");
    expect(text).toContain("top up their balance");
    expect(count("mcp_tasks")).toBe(0);
    expect(count("test_runs")).toBe(0);
    expect(await createCreditLedger(db).balance(OWNER.ownerKey)).toBe(9);
  });

  test("gives the agent the top-up link and tells the admins, only when the balance is short", async () => {
    const refused: unknown[] = [];
    const hooks: McpServerHooks = {
      topUpUrl: "https://hub.example.test/app?view=profile&topup=1",
      onInsufficientCredits: (request) => refused.push(request),
    };
    await fund(4);

    const result = await requestTest(db, hooks);
    await fund(10);
    await requestTest(db, hooks);

    expect((result.content as Array<{ text: string }>)[0].text).toContain("give them this link, where they can top up: https://hub.example.test/app?view=profile&topup=1");
    expect(refused).toEqual([{ balance: 4, targetUrl: "https://shop.example.com", instructions: "**Goal:** Buy a gift card" }]);
  });

  test("refuses an account that never had credits", async () => {
    const result = await requestTest();

    expect(result.isError).toBe(true);
    expect((result.content as Array<{ text: string }>)[0].text).toContain("the balance is 0 credits");
    expect(count("mcp_tasks")).toBe(0);
  });

  test("allows exactly as many tests as the balance pays for", async () => {
    await fund(20);

    const outcomes = [await requestTest(), await requestTest(), await requestTest()].map((result) => Boolean(result.isError));

    expect(outcomes).toEqual([false, false, true]);
    expect(await createCreditLedger(db).balance(OWNER.ownerKey)).toBe(0);
    expect(count("test_runs")).toBe(2);
  });

  test("refunds the charge when the test cannot be created after paying", async () => {
    await fund(10);
    const failingRunInsert: D1DatabaseLike = {
      prepare: (query) => (query.includes("-- hub-runs:create") ? db.prepare("SELECT RAISE(ABORT, 'run insert failed')") : db.prepare(query)),
      batch: (statements) => db.batch(statements),
    };

    await expect(requestTest(failingRunInsert)).resolves.toMatchObject({ isError: true });

    expect(await createCreditLedger(db).balance(OWNER.ownerKey)).toBe(10);
    // Ordered by kind: the spend and its refund may share a millisecond, so time cannot order them.
    expect(sqlite.prepare("SELECT kind, amount FROM credit_transactions ORDER BY kind").all()).toEqual([
      { kind: "grant", amount: 10 },
      { kind: "refund", amount: 10 },
      { kind: "spend", amount: -10 },
    ]);
    expect(count("mcp_tasks")).toBe(0);
  });
});
