import { describe, expect, test } from "vitest";
import { dispatchTaskWithRun } from "../src/mcp/dispatch";

describe("MCP task dispatch", () => {
  test("compensates the created task when run creation fails", async () => {
    const deleted: string[] = [];

    await expect(dispatchTaskWithRun({
      createTask: async () => ({ taskId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }),
      deleteTask: async (taskId) => { deleted.push(taskId); },
      createRun: async () => { throw new Error("D1 unavailable"); },
    }, { targetUrl: "https://example.test", instructions: "Test checkout", projectId: "project-1", testerId: "qa-1" }))
      .rejects.toThrow("D1 unavailable");

    expect(deleted).toEqual(["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"]);
  });
});
