/**
 * Prompts a customer pastes into their coding agent, shared by the test page in /app and the
 * "result is ready" email so both say the same thing. They name the MCP tools the agent should
 * call, so keep them in step with the tool names in src/mcp.
 */

export const HALLWAY_MCP_URL = "https://mcp.hallwaytest.ai/mcp";

/** Shown wherever we point people from the web result to their agent. */
export const AGENT_ANALYSIS_TIP =
  "For the best analysis, open the result through the Hallway Test MCP in a coding agent that runs in your project folder. The agent then sees your code and can tie each problem to the place to fix it.";

/** The test the prompt is about: its MCP task id (the same id as the run) and its page in /app. */
export type PromptTest = { taskId: string; title: string; testUrl: string };

/** The test's page in the customer app, where the recording and the analysis live. */
export function customerTestUrl(origin: string, taskId: string): string {
  const url = new URL("/app", origin);
  url.searchParams.set("view", "tests");
  url.searchParams.set("test", taskId);
  return url.toString();
}

const SETUP_STEPS = [
  `Add the Hallway Test MCP server by running this command in the terminal: claude mcp add --transport http hallwaytest ${HALLWAY_MCP_URL}`,
  `Authorize it right away. Ask me to type /mcp, select "hallwaytest", choose "Authenticate" and sign in with Google using the same account I use on Hallway Test. If hallwaytest is not in the /mcp list yet, ask me to restart Claude Code with "claude --continue" first. Wait until I confirm that the sign-in worked.`,
];

function analysisSteps(test: PromptTest): string[] {
  return [
    `Call get_usability_result with taskId "${test.taskId}". This is my test "${test.title}" (${test.testUrl}).`,
    "When the result has a jamUrl, follow plan_jam_ux_audit and use the jam_* tools; when it has a mobileSessionId, use the mobile_* tools. Study this project's code so every finding points to the screen and file it comes from.",
    "Show me a short summary and a numbered list of fixes. Change code only for the fixes I pick.",
  ];
}

const numbered = (steps: string[]) => steps.map((step, index) => `${index + 1}. ${step}`).join("\n\n");

/** For someone who may not have the MCP yet: connect it only if it is missing, then analyse. */
export function analyzeResultPrompt(test: PromptTest): string {
  return [
    "Analyze my Hallway Test usability test result and help me fix what the tester struggled with.",
    "",
    numbered([
      `If the hallwaytest MCP server is not connected in this session, connect it first. ${SETUP_STEPS.join(" ")}`,
      ...analysisSteps(test),
    ]),
  ].join("\n");
}

/** For someone who has never used the MCP: set it up, then check this first test. */
export function activateMcpPrompt(test: PromptTest): string {
  return [
    "Connect the Hallway Test MCP server to Claude Code and check my first usability test with it.",
    "",
    numbered([...SETUP_STEPS, ...analysisSteps(test)]),
  ].join("\n");
}

/** Before the result exists: connect the MCP so the agent is ready when the recording arrives. */
export function connectMcpPrompt(): string {
  return [
    "Connect the Hallway Test MCP server to Claude Code so you can analyze my usability tests.",
    "",
    numbered([
      ...SETUP_STEPS,
      "Then call list_usability_tasks and show me my tests. Do not send any new test to a tester until I ask.",
    ]),
  ].join("\n");
}
