import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

/**
 * Slash commands for hosts that surface MCP prompts (Claude Code shows them as
 * /mcp__<server>__<name>, Claude Desktop as prompt entries). Each one is a fixed entry point into
 * the workflow in MCP_INSTRUCTIONS, so the person picks a command instead of phrasing a request.
 * The tool descriptions still carry every rule; these messages only say where to start.
 */
export const MCP_PROMPT_NAMES = ["test-usability", "audit-recording", "check-status"] as const;

function userMessage(text: string) {
  return { messages: [{ role: "user" as const, content: { type: "text" as const, text } }] };
}

function present(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function testUsabilityPrompt(args: { target_url?: string; focus?: string }): string {
  const targetUrl = present(args.target_url);
  const focus = present(args.focus);
  return [
    "Plan a usability test suite for this project with Hallway Test.",
    focus ? `Focus on: ${focus}.` : "Cover the product's most critical user flows.",
    targetUrl
      ? `The testers will use ${targetUrl}.`
      : "If the URL testers should open is not clear from the project, ask me for it when I choose a task to send.",
    "Study the project first (routes, pages, README, forms), then follow plan_usability_test_suite.",
    "Show me the suite and stop. Do not send any task to a tester in this turn; I will name the task I want to send.",
  ].join("\n");
}

export function auditRecordingPrompt(args: { recording: string; goal?: string }): string {
  const recording = args.recording.trim();
  const goal = present(args.goal);
  const isTaskId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(recording);
  return [
    isTaskId
      ? `Audit the Hallway Test recording for task ${recording}. Call get_usability_result with that taskId first. If it has no recording yet, tell me its status and stop.`
      : `Audit this recording: ${recording}`,
    goal
      ? `The tester's goal was: ${goal}.`
      : "Use the task instructions as the goal. If you cannot find them, ask me what the tester was trying to do before auditing.",
    "For a jamUrl follow plan_jam_ux_audit with the jam_* tools; for a mobileSessionId use the mobile_* tools.",
    "Give me the summary and the numbered fixes. Do not change any code until I pick fixes.",
  ].join("\n");
}

export function checkStatusPrompt(args: { task_id?: string }): string {
  const taskId = present(args.task_id);
  return taskId
    ? `Check Hallway Test task ${taskId} with get_usability_result and tell me its status. If the recording is ready, offer to audit it.`
    : "List my recent Hallway Test tasks with list_usability_tasks and tell me which are still with a tester, which have a recording ready, and which failed or were cancelled. Offer to audit any recording that is ready.";
}

export function registerMcpPrompts(server: McpServer): void {
  server.registerPrompt(
    "test-usability",
    {
      title: "Test usability",
      description: "Plan usability tests for this project with real human testers.",
      argsSchema: {
        target_url: z.string().optional().describe("The URL testers should open, if you know it."),
        focus: z.string().optional().describe("A flow or area to focus on, such as checkout or sign-up."),
      },
    },
    (args) => userMessage(testUsabilityPrompt(args)),
  );

  server.registerPrompt(
    "audit-recording",
    {
      title: "Audit a recording",
      description: "Turn a tester's recording into UX findings with clickable timestamps.",
      argsSchema: {
        recording: z.string().min(1).describe("A Jam link, or the taskId of a Hallway Test task."),
        goal: z.string().optional().describe("What the tester was trying to do, if the task is not known."),
      },
    },
    (args) => userMessage(auditRecordingPrompt(args)),
  );

  server.registerPrompt(
    "check-status",
    {
      title: "Check test status",
      description: "See where your usability tests stand.",
      argsSchema: {
        task_id: z.string().optional().describe("One taskId to check. Leave empty to list recent tasks."),
      },
    },
    (args) => userMessage(checkStatusPrompt(args)),
  );
}
