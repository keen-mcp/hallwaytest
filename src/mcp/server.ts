import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ZodRawShapeCompat } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import type { TaskStore } from "@modelcontextprotocol/sdk/experimental/tasks/interfaces.js";
import { ErrorCode, McpError, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { TEST_RUN_PROGRESS_ASSET_HASH } from "./config";
import { JAM_TOOLS } from "../jam/jam-tools";
import { createMobileTools, MOBILE_TOOLS, mobileReportFormat, type MobileToolName } from "../mobile/mobile-tools";
import type { MediaUsage } from "../mobile/media-usage";
import { SETUP_MOBILE_SDK_TOOL, setupMobileSdk, type SetupArgs } from "../mobile/sdk-setup";
import { SHARED_JAM_CONNECTION_KEY } from "../jam/jam-oauth";
import { TEST_REQUEST_COST } from "../credits/ledger";
import { flowStepFor, progressHeader, progressLine, statusPageUrl, type FlowStep } from "./flow-steps";
import { MCP_INSTRUCTIONS } from "./instructions";
import { waitForResultWithProgress } from "./progress";
import { registerMcpPrompts } from "./prompts";
import { requestUsabilityTest } from "./request-test";
import { settleSubmittedCapture } from "../qa-run-waiter";
import {
  createTaskStoreForAuthenticatedOwner,
  type D1DatabaseLike,
} from "./task-store";
import type { McpAuthenticatedOwner, McpScope } from "./owner-auth";
import { flowDiscoveryRules, leakFreeRules, taskMarkdownFormattingRules, testDataSpecialCaseRules } from "../suites/rules";
import { customerTestUrl } from "../web/lib/agent-prompts";
import { deriveTaskTitle } from "../web/lib/task-markdown";

/** How often a client running create_usability_task as an MCP task checks on it. */
const TASK_POLL_INTERVAL_MS = 15_000;
/** How long an agent's own background poll loop runs before it gives up. */
const BACKGROUND_POLL_LIMIT_MS = 3 * 60 * 60 * 1_000;
/** A refused background request is kept only long enough for the client to read why. */
const REFUSED_TASK_TTL_MS = 60 * 60 * 1_000;
const RESOURCE_URI = "ui://widget/test-run-progress-v6.html";
const LEGACY_RESOURCE_URIS = ["ui://widget/test-run-progress-v8.html"];
const taskIdSchema = z.uuid();
const taskStatusSchema = z.enum(["working", "input_required", "completed", "failed", "cancelled"]);
const createInputSchema: ZodRawShapeCompat = {
  targetUrl: z.url().describe(
    "Required. The website to test. For a mobile app (platform ios or android), the link testers install the build from, such as a TestFlight link.",
  ) as never,
  platform: z.enum(["web", "ios", "android"]).optional().describe(
    "What is tested: web (the default) for a website, ios or android for a mobile app that has the Hallway Test SDK.",
  ) as never,
  appKey: z.string().min(1).optional().describe(
    "Required for ios and android: the app key of the app under test, from list_mobile_apps. The tester's recording is attached automatically.",
  ) as never,
  instructions: z.string().min(1).describe(
    `Tester-facing Markdown for one task (Role, Situation, Goal, Stop when, Test data). `
    + `Use real newlines and blank lines between fields — not a single-line blob. `
    + `Wrap exact values the tester must type in backticks (\`like this\`). `
    + `Strip PM-only "Why this matters here" sections. `
    + taskMarkdownFormattingRules,
  ) as never,
};

const suitePlannerDescription = `Generates a complete Markdown (.md) file with a usability test suite covering multiple critical
  user flows in a project. This tool is TERMINAL: after it finishes, no other
  tool may be invoked in the same turn, including create_usability_task. The
  suite it produces is a set of proposals, not an execution queue.

  ## WHEN TO USE
  Use when the user requests: a usability test suite, a UX audit plan, multiple
  usability tasks, several user flows, an .md test suite, or a tester/PM
  document spanning multiple critical flows.

  Do NOT use for: a single task, click-by-click QA steps, smoke tests, or
  regression checks.

  ## BEHAVIOR
  Runs autonomously in two phases with no user interaction, no confirmation
  step, and no candidate list shown for approval.

  PHASE 1 — DISCOVER
  ${flowDiscoveryRules} If fewer than 5 real flows exist,
  write one task per real flow and state this explicitly in the document.

  PHASE 2 — WRITE
  Output ONE Markdown document: "Usability Test Suite - [Product]" with
  Product, Target user, Testing goal, Constraints, and Prepare-before-session
  sections, followed by one heading per task (### T1: ..., ### T2: ..., ...)
  with its fields written directly underneath — never inside a collapsible
  block — sorted Critical > High > Medium > Low.

  Each task block requires, in order: Role, Situation, Goal, Stop when
  (60–120 words total, permitting both success and give-up), Test data
  (literal values only — no placeholders/ranges/"any"), and a PM-only
  "Why this matters here" citing concrete project facts (routes, files,
  columns, commits). Use unique test data per task (e.g., +t1/+t2 email
  suffixes) to avoid collisions. ${leakFreeRules} Include a
  fixed "Notes for the tester" section. Follow the exact shape and format
  rules supplied in the system prompt precisely — heading format per task,
  no collapsible/expandable blocks, no tables/flat lists for tasks, American
  English test data.

  ${testDataSpecialCaseRules}
  For a task blocked on unknown login credentials, write the Test data line
  as \`login credentials — ask user before dispatch\` instead of inventing
  values, and note the closed-registration constraint in "Why this matters
  here". This suite is generated with no user interaction, so the actual
  question to the user happens later, at dispatch time via
  create_usability_task, not here.

  ${taskMarkdownFormattingRules}

  ## HARD STOP — NO FURTHER ACTION
  Once the .md document is produced, STOP COMPLETELY:
  - No analysis, summary, recommendations, or follow-up questions.
  - No tool calls of any kind, and specifically NEVER call
    create_usability_task in this same turn — not for being Critical, not
    because flows were verified, not because dispatch seems logical, and
    not because the user previously asked for testing in general.
  - The only permitted addition is one short sentence telling the user they
    may pick any task and ask for it to be sent to a manual tester.
  - Then end the turn.

  create_usability_task may ONLY be called in a SUBSEQUENT turn, only after
  the user explicitly names which task(s) to dispatch, and only for those
  named tasks. If the user's request is ambiguous about which task(s), ask
   for clarification instead of calling create_usability_task.
   
   IMPORTANT: It shlould ALWAYS generate a Markdown (.md) file`;

const jamAuditPlannerDescription = `TRIGGER
Called when a Jam URL/ID or an app recording (a mobileSessionId, a /sessions/<id> recording link, or a sessionId from list_mobile_recordings, including Windows recorder sessions) plus a test case, QA scenario, spec, or audit request is available.
Usually invoked programmatically after \`get_usability_result\` or \`wait_for_usability_result\` returns a recording, not typed directly by the user.
Produces no visible result itself — it enforces the workflow below for subsequent tool calls.

RESULT TYPE
- A Jam capture (jamUrl): follow EVIDENCE SEQUENCE, TIMECODE MATH and LINK FORMAT below as written.
- An app recording (mobileSessionId and recordingUrl, a /sessions/<id> link, or a Windows recorder session): use the mobile_* tools instead, in this order:
  1. mobile_get_details — platform, device, duration, crash, whether video and microphone audio exist, the viewer link; for Windows, the recorded app or game.
  2. mobile_get_user_events — source of truth (taps, swipes, input, screens, navigation; on Windows clicks, keys and window switches); always required.
  3. mobile_get_video_transcript — only if details shows microphoneAudio.
  4. mobile_get_frames — only after events flag a suspected moment; start with overview, then exact seconds (at) of the evidence.
  5. mobile_get_errors — crashes, JS errors, main-thread stalls, frozen Windows windows; use to explain friction already proven by events.
  6. mobile_get_metrics — FPS, CPU, GPU and memory over time, and mouse movement in games; use to explain stutters, freezes and slow screens. Always use it for a game.
  7. mobile_get_console_logs / mobile_get_network_requests — only to explain a technical cause behind proven friction (mobile only).
  If the transcript or frames are unavailable, continue from events and say spoken or visual confirmation was unavailable.
  Mobile times are already video seconds: no timecode math. Link every timecode as [m:ss](<viewerUrl>?t=<seconds>).
  The precondition does not apply: audit a recording without a test case as exploratory use, and claim nothing about what the user intended.
  Output for a recording replaces OUTPUT — PHASE 1: ${mobileReportFormat("<viewerUrl>")}
  The hard stop and PHASE 2 apply unchanged, with the table's numbers as the fixes the user can confirm.

PRECONDITION
If test-case context (the intended goal) is missing, ask once and stop.
A recording without an intended goal is a description, not an audit.

EVIDENCE SEQUENCE (strict order)
1. get_jam_details — confirms mic audio presence, gives base metadata.
2. get_user_events — source of truth for what happened; always required.
3. get_transcript — only if details confirms microphone audio.
4. get_frames — only after events flag a suspected moment; start wide (overview), then narrow to evidence-led sample.
5. get_console_logs / get_network_requests — only to explain a technical cause behind friction already proven by 1-4.
Never claim friction from a summary, single frame, silence, or one failed request alone.

TIMECODE MATH
- base = timestamp - elapsedMs (from a navigation event); confirm with a second navigation event.
- offset = epoch_timestamp - base.
- Typed events mark end of a batched typing burst.
- Click events have no timestamp — bound between stamped events, label as approximate.
- A claim is valid only if events, transcript, or this arithmetic supports it.

LINK FORMAT
Every timecode is a markdown link: [m:ss](https://jam.dev/c/<id>?startFrom=<offset_seconds>)
- Use &startFrom if the URL already has a query string.
- Never use raw epoch time.
- Screenshot recordings have no timecode.
- Multiple Jams: link each timecode to its own recording.

OUTPUT — PHASE 1 (visible, exactly 3 elements, this order)
1. Summary: 3-6 sentences on how hard the goal was — grounded in total time, worst delay, or wrong-click count. Max 2 linked timecodes.
2. Table: 3-6 proven, cause-level fixes, cheapest-first within severity tier.
   Columns: # | Fix | Evidence (linked timecode) | Severity (conversion risk / friction / polish)
3. Question: ask which numbered fixes to implement; state unmentioned fixes will be skipped.

Do NOT in phase 1: print methodology, selectors, raw events, an evidence table, or a timeline. Do NOT edit code.

## HARD STOP — NO CODE CHANGES WITHOUT EXPLICIT CONFIRMATION
Phase 1 output is recommendations ONLY. Under no circumstances may any code be
modified, created, or deleted as part of or immediately after Phase 1 —
not even for fixes that seem obvious, low-risk, or urgent. The table in
Phase 1 is the only thing the user sees; it is not an action, it is a menu.
Implementation may begin ONLY in a subsequent turn, and ONLY after the user
explicitly confirms which numbered fix(es) from the table to implement. If
the user's confirmation is ambiguous about which fix(es), ask for
clarification instead of making any change.

OUTPUT — PHASE 2 (only after user explicitly confirms which fixes to implement)
- Locate code via test route + event selectors.
- Implement only the fixes the user explicitly confirmed.
- Preserve: pricing, backend/DB behavior, button copy, test IDs.
- Verify each change.
- Report: file changed, linked evidence timecode, observable acceptance criteria, any unverified behavior.`;

/** Where a test is on the shared 5-step scale (src/mcp/flow-steps.ts). */
const flowStepSchema = z.object({
  index: z.number().int().min(1),
  total: z.number().int().min(1),
  id: z.string(),
  label: z.string(),
  detail: z.string().optional(),
});

const testRunSchema = {
  runId: taskIdSchema,
  taskId: taskIdSchema,
  status: taskStatusSchema,
  statusMessage: z.string().optional(),
  pollAfterSeconds: z.number().positive(),
  jamUrl: z.url().optional(),
  /** A mobile app test's result: the hub's session viewer, and the id the mobile_* tools take. */
  recordingUrl: z.url().optional(),
  mobileSessionId: z.string().optional(),
  /** A mobile test the tester finished with their own text instead of a recording: any link or note, unchecked. */
  resultLink: z.string().optional(),
  /**
   * Set by a plain create_usability_task call. Some clients, such as Claude Code, show the model only the
   * structured content when there is any, so the background-polling instructions must live here too.
   */
  statusUrl: z.url().optional().describe("Public endpoint that returns only this test's status, for polling."),
  nextStep: z.string().optional().describe("What to do now that the test was sent: follow it."),
  /** The shared 5-step scale; absent for a failed or cancelled test, which is outside it. */
  flowStep: flowStepSchema.optional().describe("Where the test is on the 5-step scale. Show it to the user as \"Step index of total: label\"."),
  statusPageUrl: z.url().optional().describe("Public page with this test's live progress. Give it to the user."),
  createdAt: z.string(),
  lastUpdatedAt: z.string(),
};

/** Where a test is, in the words a customer would use; the MCP task status alone stays "working" until the end. */
const testStageSchema = z.enum(["waiting_for_tester", "tester_accepted", "testing", "result_ready", "cancelled", "failed"]);
type TestStage = z.infer<typeof testStageSchema>;

const taskListSchema = {
  tasks: z.array(z.object({
    taskId: taskIdSchema,
    title: z.string().optional(),
    status: taskStatusSchema,
    stage: testStageSchema,
    flowStep: flowStepSchema.optional(),
    statusMessage: z.string().optional(),
    targetUrl: z.string().optional(),
    createdAt: z.string(),
    lastUpdatedAt: z.string(),
    testPageUrl: z.string().describe("The test's page in the Hallway Test web app."),
    jamUrl: z.string().optional(),
    recordingUrl: z.string().optional(),
    mobileSessionId: z.string().optional(),
    resultLink: z.string().optional(),
  })),
  nextCursor: z.string().optional(),
};

function assetsOrigin(assetsUrl: string): string {
  return new URL(assetsUrl).origin;
}

function withWorkerOrigin(html: string, origin: string): string {
  return html.replace(/<head(?:\s[^>]*)?>/i, `$&\n<meta name="worker-origin" content="${origin}">`);
}

async function widgetHtml(env: McpServerEnv): Promise<string> {
  const origin = assetsOrigin(env.ASSETS_URL);
  if (env.ASSETS) {
    const assetUrl = new URL(`/test-run-progress-${TEST_RUN_PROGRESS_ASSET_HASH}.html`, env.ASSETS_URL);
    const response = await env.ASSETS.fetch(new Request(assetUrl));
    if (response.ok) return withWorkerOrigin(await response.text(), origin);
  }

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="worker-origin" content="${origin}">
    <title>Test Run Progress</title>
    <link rel="stylesheet" href="${origin}/widgets/test-run-progress-${TEST_RUN_PROGRESS_ASSET_HASH}.css">
  </head>
  <body>
    <div id="test-run-progress-root"></div>
    <script type="module" src="${origin}/widgets/test-run-progress-${TEST_RUN_PROGRESS_ASSET_HASH}.js"></script>
  </body>
</html>`;
}

export type McpServerEnv = {
  ASSETS_URL: string;
  /** Mobile SDK session files, for the mobile_* tools. */
  MOBILE_FILES?: R2Bucket;
  /** Cut frames and audio from mobile screen videos, for mobile_get_frames and mobile_get_video_transcript. */
  MEDIA?: MediaBinding;
  /** Workers AI, which transcribes the tester's speech in mobile recordings. */
  AI?: Ai;
  ASSETS?: { fetch(request: Request): Promise<Response> };
  DB: D1DatabaseLike;
  HUB_QA_SEED_ID: string;
  TASK_CURSOR_SIGNING_SECRET: string;
  QA_RUN_WAITER?: DurableObjectNamespace;
  JAM_CONNECTION?: DurableObjectNamespace;
};

export type McpServerHooks = {
  /** Runs after a task is dispatched to the hub; must not block or throw into the tool call. */
  onTaskDispatched?(task: { taskId: string; targetUrl?: string; instructions: string }): void;
  /** Runs when a test is refused for a short balance; must not block or throw into the tool call. */
  onInsufficientCredits?(request: { balance: number; targetUrl?: string; instructions: string }): void;
  /** Runs after a transcript or frames cost money, or the daily limit refused one; must not block or throw. */
  onMediaUsage?(usage: MediaUsage): void;
  /** Where the person tops up, shown to them through the agent when their balance is short. */
  topUpUrl?: string;
  /** This Worker's public origin, for recording viewer links. Defaults to ASSETS_URL's origin. */
  publicOrigin?: string;
};

export function createMcpServer(
  env: McpServerEnv,
  authenticatedOwner: McpAuthenticatedOwner,
  hooks: McpServerHooks = {},
): McpServer {
  const taskStore = createTaskStoreForAuthenticatedOwner(env.DB, authenticatedOwner, {
    cursorSigningSecret: env.TASK_CURSOR_SIGNING_SECRET,
  });
  const origin = assetsOrigin(env.ASSETS_URL);
  // Links people open in a browser, such as the status page, use the Worker's public origin.
  const pageOrigin = hooks.publicOrigin ?? origin;
  const server = new McpServer({ name: "hallwaytest", version: "0.1.0" }, {
    instructions: MCP_INSTRUCTIONS,
    // MCP tasks: a client that supports them runs create_usability_task in the background, polls
    // tasks/get every pollInterval and fetches tasks/result once the tester is done.
    taskStore: protocolTaskStore(env, authenticatedOwner, taskStore, pageOrigin),
    capabilities: { tasks: { list: {}, cancel: {}, requests: { tools: { call: {} } } } },
  });
  const resourceMeta = {
    ui: {
      prefersBorder: true,
      csp: { resourceDomains: [origin], connectDomains: [origin] },
    },
    "openai/widgetCSP": {
      resource_domains: [origin],
      connect_domains: [origin],
    },
  };

  for (const resourceUri of [RESOURCE_URI, ...LEGACY_RESOURCE_URIS]) {
    registerAppResource(
      server,
      resourceUri === RESOURCE_URI ? "Test Run Progress" : "Test Run Progress Legacy",
      resourceUri,
      { description: "Test run progress markup", _meta: resourceMeta },
      async () => ({
        contents: [{
          uri: resourceUri,
          mimeType: RESOURCE_MIME_TYPE,
          text: await widgetHtml(env),
          _meta: resourceMeta,
        }],
      }),
    );
  }

  registerAppTool(
    server,
    "plan_usability_test_suite",
    {
      title: "Plan Usability Test Suite",
      description: suitePlannerDescription,
      inputSchema: {},
      annotations: { title: "Plan Usability Test Suite", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { visibility: ["model"] } },
    },
    async () => ({ content: [] }),
  );

  registerAppTool(
    server,
    "plan_jam_ux_audit",
    {
      title: "Plan Jam UX Audit",
      description: jamAuditPlannerDescription,
      inputSchema: {},
      annotations: { title: "Plan Jam UX Audit", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { visibility: ["model"] } },
    },
    async () => ({ content: [] }),
  );

  // Shared by the task path and the plain-call path: dispatches the test, or explains why not.
  const dispatchTest = async (
    { targetUrl, instructions, platform, appKey }: { targetUrl?: string; instructions: string; platform?: "web" | "ios" | "android"; appKey?: string },
    requestId: string | number,
  ): Promise<{ taskId: string } | { refused: CallToolResult }> => {
    const denied = requireScope(authenticatedOwner, "tests:dispatch");
    if (denied) return { refused: denied };
    const mobile = platform === "ios" || platform === "android" ? { platform, appKey: appKey ?? "" } : undefined;
    // test_runs.target_url is NOT NULL, so a test without a URL must be refused here rather than fail in D1.
    if (!targetUrl) {
      return { refused: toolError("targetUrl is required: the website the tester opens, or for a mobile app the install link. Ask the user for it. No test was created.") };
    }
    if (mobile && !mobile.appKey) {
      return { refused: toolError("A mobile test needs appKey (call list_mobile_apps) and targetUrl set to the install link, such as a TestFlight link. No test was created.") };
    }

    const outcome = await requestUsabilityTest({
      db: env.DB,
      taskStore,
      ownerKey: authenticatedOwner.ownerKey,
      qaSeedId: env.HUB_QA_SEED_ID,
      targetUrl,
      instructions,
      ...(mobile ? { mobile } : {}),
      requestId,
      source: "mcp",
      pollIntervalMs: TASK_POLL_INTERVAL_MS,
    });
    if (!outcome.created && outcome.reason === "unknown_app") {
      return { refused: toolError(`appKey is not one of this account's live app keys for ${platform}. Call list_mobile_apps and use one of its keys. No test was created.`) };
    }
    if (!outcome.created) {
      try {
        hooks.onInsufficientCredits?.({ balance: outcome.balance, targetUrl, instructions });
      } catch (error) {
        console.error("onInsufficientCredits hook failed", error);
      }
      return { refused: insufficientCredits(outcome.balance, hooks.topUpUrl) };
    }
    try {
      hooks.onTaskDispatched?.({ taskId: outcome.taskId, targetUrl, instructions });
    } catch (error) {
      console.error("onTaskDispatched hook failed", error);
    }
    return { taskId: outcome.taskId };
  };

  server.experimental.tasks.registerToolTask(
    "create_usability_task",
    {
      title: "Create Usability Task",
      description: `Creates one approved usability task and dispatches it to the testing hub for a manual human tester. Pass tester-facing Markdown for the named task as instructions (Role, Situation, Goal, Stop when, Test data). Strip PM-only "Why this matters here". Preserve real newlines and blank lines so the hub renders lists and fields correctly.

${taskMarkdownFormattingRules}

${testDataSpecialCaseRules}
Ask the user which login credentials the tester should use, then substitute the real answer into the instructions before calling this tool.

PROGRESS: every result about a test starts with a progress line ("▰▰▰▱▱ Step 3 of 5: ...") and a live status link. Whatever you tell the user below, show those two lines too, each on its own line.

AFTER THE CALL - it depends on how your client ran it:
A. As a background task (MCP tasks): your client checks the task every ${TASK_POLL_INTERVAL_MS / 1_000} seconds by itself. Tell the user the taskId and exactly: "A real person is now running this test. It usually takes 15-30 minutes. I'll analyze the recording as soon as the tester finishes." Then end the turn. Do not call get_usability_result or wait_for_usability_result for this task. When the task finishes, its result comes back into this session: follow the instructions in that result at once.
B. As a plain call, it returns the dispatched taskId immediately, with a public status URL and a ready background command for bash and PowerShell.
- If you can run a shell command in the background and are told when it ends: start that command in the background, tell the user the taskId and exactly: "A real person is now running this test. It usually takes 15-30 minutes. I'll analyze the recording as soon as the tester finishes." Then end the turn. When the command ends, call get_usability_result for the taskId at once and follow its result.
- Otherwise, in the same turn: tell the user the taskId and exactly: "A real person is now running this test. It usually takes 15-30 minutes. Ask me to check the status at any time." Then check once with get_usability_result. If your client keeps long requests open, you may call wait_for_usability_result instead to follow the session until the recording arrives. Telling the user does not replace this check - both must happen, message first.

PRECONDITION - verify before every call:
Call this tool only if all of the following are true:
1. In their most recent message, the user explicitly asked to send/dispatch a task to a tester.
2. The user identified which task - by ID (e.g. T1, T3), by flow name, or by explicit "all of them."
3. If the task requires signing in to a platform with closed/disabled registration, the user has supplied real login credentials for the tester to use. If credentials are still unknown, do not call this tool - ask the user for them first.

If any condition fails: do not call. Respond in text and ask what is missing.

Explicitly NOT authorization to call: finishing a suite document; user praise/approval of the document; phrases like "looks good," "let's go," "next," "proceed," "continue"; a task's Critical severity; your own judgment that dispatch is the obvious next step. A plan is a plan, not consent to execute.

Timing rule: Never call this tool in the same turn that produced the suite document. That turn must end with the document plus one offer to send a task. Dispatch only happens in a later turn, after explicit user request.

Scope rule: One call per explicitly named task. Never iterate over an entire suite. If one task is named, make exactly one call.`,
      inputSchema: createInputSchema,
      outputSchema: testRunSchema,
      annotations: { title: "Create Usability Task", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      // Optional, so clients without MCP tasks keep calling it as a plain tool.
      execution: { taskSupport: "optional" },
      _meta: { ui: { visibility: ["model"] } },
    },
    {
      createTask: async (args, extra) => {
        const dispatched = await dispatchTest(args as Parameters<typeof dispatchTest>[0], extra.requestId);
        // A task-augmented call must answer with a task: clients reject a plain tool result there.
        // A refusal therefore becomes a short-lived task that has already failed, and tasks/result
        // carries the refusal (the missing appKey, or the top-up link) to the model.
        if ("refused" in dispatched) {
          const refused = await taskStore.createTask(
            { ttl: REFUSED_TASK_TTL_MS, pollInterval: TASK_POLL_INTERVAL_MS },
            extra.requestId,
            { method: "tools/call", params: { name: "create_usability_task" } },
          );
          await taskStore.updateTaskStatus(refused.taskId, "working", "Not sent to a tester");
          await taskStore.storeTaskResult(refused.taskId, "failed", dispatched.refused);
          return { task: (await taskStore.getTask(refused.taskId)) ?? refused };
        }
        const task = await taskStore.getTask(dispatched.taskId);
        if (!task) throw new Error("The test was created but its task could not be read. Check list_usability_tasks.");
        return { task };
      },
      getTask: async (_args, extra) => {
        const task = await taskStore.getTask(extra.taskId);
        if (!task) throw new Error(`Task ${extra.taskId} not found`);
        return task;
      },
      getTaskResult: async (_args, extra) => backgroundTaskResult(await taskStore.getTask(extra.taskId), taskStore, pageOrigin),
    },
  );

  // A client without MCP tasks calls create_usability_task as a plain tool. For an 'optional' task
  // tool the SDK would then hold that call open until the task ends, which for a human tester is
  // half an hour or more, so such a call gets the immediate answer it always got instead. The SDK
  // has no public hook for this; tests/mcp-server.test.ts fails if the method it replaces goes away.
  const sdkAutomaticPolling: unknown = Reflect.get(server, "handleAutomaticTaskPolling");
  if (typeof sdkAutomaticPolling !== "function") {
    throw new Error("The MCP SDK no longer has handleAutomaticTaskPolling; revisit create_usability_task's plain-call path.");
  }
  Reflect.set(server, "handleAutomaticTaskPolling", async (
    tool: unknown,
    request: { params: { name: string; arguments?: unknown } },
    extra: { requestId: string | number },
  ) => {
    if (request.params.name !== "create_usability_task") return sdkAutomaticPolling.call(server, tool, request, extra);
    const parsed = z.object(createInputSchema as z.ZodRawShape).safeParse(request.params.arguments ?? {});
    if (!parsed.success) {
      return toolError(`Input validation error: Invalid arguments for tool create_usability_task: ${parsed.error.message}`);
    }
    const dispatched = await dispatchTest(parsed.data as Parameters<typeof dispatchTest>[0], extra.requestId);
    if ("refused" in dispatched) return dispatched.refused;
    const task = await taskStore.getTask(dispatched.taskId);
    const result = await taskResult(task, taskStore, { pageOrigin, created: true });
    if (result.isError || !task) return result;
    const statusUrl = `${pageOrigin}/api/tasks/${dispatched.taskId}/status`;
    const nextStep = `${progressHeaderFor(task, pageOrigin)}\n\n${backgroundPollText(dispatched.taskId, statusUrl)}`;
    return {
      ...result,
      content: [{ type: "text" as const, text: nextStep }],
      structuredContent: { ...result.structuredContent, statusUrl, nextStep },
    };
  });

  registerAppTool(
    server,
    "wait_for_usability_result",
    {
      title: "Wait for Usability Result",
      description: `Waits for the testing hub to return the manual tester's result for a taskId, which arrives as a JamDev recording link.

This is the long-wait variant: it keeps the request open while a human tester works, in segments of up to 15 minutes, and asks you to call it again when a segment ends. Use it only when your client tolerates long tool calls. Otherwise use get_usability_result, which answers immediately; it is the default way to check a task, including when the user says "Check task status now" after a timeout.

The widget receives taskId from the tool request, mounts immediately, and displays live status for the user until the JamDev capture is ready.

A mobile app test (created with platform ios or android) resolves with a mobileSessionId and a recordingUrl instead of a JamDev link; treat it the same way, and plan_jam_ux_audit tells you to use the mobile_* tools for it.

REQUIRED NEXT STEP: As soon as this tool returns a JamDev link or a mobile recording, you must call plan_jam_ux_audit in the same turn, passing that link or mobileSessionId as its input, before responding to the user. Do not surface the raw JamDev link to the user first — plan_jam_ux_audit is the next required action, not optional follow-up. Only after plan_jam_ux_audit returns should you summarize both the JamDev link and the audit plan to the user. If this tool instead resolves with a failed/cancelled status, report that status directly and do not call plan_jam_ux_audit.`,
      inputSchema: { taskId: taskIdSchema },
      outputSchema: testRunSchema,
      annotations: { title: "Wait for Usability Result", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: RESOURCE_URI } },
    },
    async ({ taskId }, extra) => {
      const denied = requireScope(authenticatedOwner, "runs:read");
      if (denied) return denied;

      const result = await waitForTaskCompletion(env, authenticatedOwner, taskStore, taskId, extra);
      return taskResult(result.task, taskStore, { pageOrigin, resume: result.resume });
    },
  );

  registerAppTool(
    server,
    "get_usability_result",
    {
      title: "Get Usability Result",
      description: `Returns the current status of a usability task right away, without waiting. This is the default way to check a task after create_usability_task, and whenever the user asks for the status, including "Check task status now".

While a human tester is still working, tell the user the status and that they can ask again later. Do not call this tool repeatedly in a loop within one turn: a session usually takes 15-30 minutes.

When the result has a jamUrl, call plan_jam_ux_audit next and audit that recording before summarizing. When it has a mobileSessionId, audit it with the mobile_* tools. When the task failed or was cancelled, report that status directly.`,
      inputSchema: { taskId: taskIdSchema },
      outputSchema: testRunSchema,
      annotations: { title: "Get Usability Result", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: RESOURCE_URI } },
    },
    async ({ taskId }) => {
      const denied = requireScope(authenticatedOwner, "runs:read");
      if (denied) return denied;
      // Without this, a Jam capture only becomes ready while wait_for_usability_result is running.
      await settleCapture(env, authenticatedOwner, taskId);
      return taskResult(await taskStore.getTask(taskId), taskStore, { pageOrigin, mode: "snapshot" });
    },
  );

  registerAppTool(
    server,
    "list_usability_tasks",
    {
      title: "List Usability Tasks",
      description: "Lists the usability tasks this account created, newest first: each with its title, site, stage (waiting_for_tester, tester_accepted, testing, result_ready, cancelled or failed), a link to its page in the Hallway Test web app and, once the result is in, the link to the result (jamUrl, recordingUrl with mobileSessionId, or resultLink). Use it when the user asks about their tests without giving a taskId. Pass nextCursor back as cursor to see older tasks. Audit a single result with get_usability_result.",
      inputSchema: {
        cursor: z.string().min(1).optional().describe("The nextCursor from a previous call, to list older tasks.") as never,
      },
      outputSchema: taskListSchema,
      annotations: { title: "List Usability Tasks", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { visibility: ["model"] } },
    },
    async ({ cursor }) => {
      const denied = requireScope(authenticatedOwner, "runs:read");
      if (denied) return denied;
      let page: Awaited<ReturnType<typeof taskStore.listTasks>>;
      try {
        page = await taskStore.listTasks(cursor);
      } catch {
        return { content: [{ type: "text" as const, text: "That cursor is not valid. Call list_usability_tasks without a cursor." }], isError: true };
      }
      const tasks = await Promise.all(page.tasks.map(async (task) => ({
        taskId: task.taskId,
        ...(task.run.instructions ? { title: deriveTaskTitle(task.run.instructions, task.taskId) } : {}),
        status: task.status,
        stage: testStage(task.status, task.run.status),
        ...withFlowStep(flowStepFor(task.status, task.statusMessage, task.run.status)),
        ...(task.statusMessage ? { statusMessage: task.statusMessage } : {}),
        ...(task.run.targetUrl ? { targetUrl: task.run.targetUrl } : {}),
        createdAt: task.createdAt,
        lastUpdatedAt: task.lastUpdatedAt,
        testPageUrl: customerTestUrl(pageOrigin, task.taskId),
        ...(await resultLinksFor(task, taskStore)),
      })));
      const lines = tasks.map((task) => {
        const result = "jamUrl" in task ? task.jamUrl : "recordingUrl" in task ? task.recordingUrl : "resultLink" in task ? task.resultLink : null;
        const step = "flowStep" in task && task.flowStep ? `Step ${task.flowStep.index} of ${task.flowStep.total}, ` : "";
        return `- ${task.title ? `"${task.title}" ` : ""}(${task.taskId}): ${step}${STAGE_LABELS[task.stage]}${task.targetUrl ? ` on ${task.targetUrl}` : ""}, created ${task.createdAt}. Page: ${task.testPageUrl}${result ? `. Result: ${result}` : ""}`;
      });
      return {
        content: [{
          type: "text" as const,
          text: tasks.length
            ? `${tasks.length} task${tasks.length === 1 ? "" : "s"}, newest first:\n${lines.join("\n")}${page.nextCursor ? "\nOlder tasks exist; pass nextCursor as cursor to see them." : ""}\nUse get_usability_result with a taskId for its result.`
            : "This account has no usability tasks yet.",
        }],
        structuredContent: { tasks, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) },
      };
    },
  );

  registerAppTool(
    server,
    "cancel_test_run",
    {
      title: "Cancel Test Run",
      description: "Cancels a dispatched test run.",
      inputSchema: { taskId: taskIdSchema },
      outputSchema: testRunSchema,
      annotations: { title: "Cancel Test Run", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      _meta: { ui: {} },
    },
    async ({ taskId }) => {
      const denied = requireScope(authenticatedOwner, "runs:cancel");
      if (denied) return denied;
      await taskStore.updateTaskStatus(taskId, "cancelled", "Cancelled by user");
      return taskResult(await taskStore.getTask(taskId), taskStore, { pageOrigin });
    },
  );

  for (const [name, tool] of Object.entries(MOBILE_TOOLS) as Array<[MobileToolName, (typeof MOBILE_TOOLS)[MobileToolName]]>) {
    registerAppTool(
      server,
      name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema as ZodRawShapeCompat,
        annotations: { title: tool.title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        _meta: { ui: { visibility: ["model"] } },
      },
      async (arguments_) => {
        const denied = requireScope(authenticatedOwner, "runs:read");
        if (denied) return denied;
        if (!env.MOBILE_FILES) return { content: [{ type: "text" as const, text: "Mobile recordings are unavailable." }], isError: true };
        const tools = createMobileTools(
          { DB: env.DB as unknown as D1Database, MOBILE_FILES: env.MOBILE_FILES, MEDIA: env.MEDIA, AI: env.AI },
          authenticatedOwner.ownerKey,
          hooks.publicOrigin ?? origin,
          {
            onMediaUsage: (usage) => {
              try {
                hooks.onMediaUsage?.(usage);
              } catch (error) {
                console.error("onMediaUsage hook failed", error);
              }
            },
          },
        );
        return tools.call(name, arguments_ as Record<string, unknown>);
      },
    );
  }

  registerAppTool(
    server,
    "setup_mobile_sdk",
    {
      title: SETUP_MOBILE_SDK_TOOL.title,
      description: SETUP_MOBILE_SDK_TOOL.description,
      inputSchema: SETUP_MOBILE_SDK_TOOL.inputSchema as ZodRawShapeCompat,
      outputSchema: SETUP_MOBILE_SDK_TOOL.outputSchema as ZodRawShapeCompat,
      // Not read-only: with appName it creates an app key.
      annotations: { title: SETUP_MOBILE_SDK_TOOL.title, readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: { ui: { visibility: ["model"] } },
    },
    async (arguments_) => {
      const denied = requireScope(authenticatedOwner, "runs:read");
      if (denied) return denied;
      return setupMobileSdk(
        { DB: env.DB, MOBILE_FILES: env.MOBILE_FILES },
        authenticatedOwner.ownerKey,
        hooks.publicOrigin ?? origin,
        arguments_ as SetupArgs,
        authenticatedOwner.grantedScopes.includes("tests:dispatch"),
      );
    },
  );

  for (const [name, tool] of Object.entries(JAM_TOOLS)) {
    registerAppTool(
      server,
      name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema as ZodRawShapeCompat,
        annotations: { title: tool.title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        _meta: { ui: { visibility: ["model"] } },
      },
      async (arguments_) => {
        const denied = requireScope(authenticatedOwner, "jam:read");
        if (denied) return denied;
        return callJamTool(env, tool.upstreamName, arguments_);
      },
    );
  }

  registerMcpPrompts(server);

  return server;
}

async function callJamTool(
  env: McpServerEnv,
  upstreamName: string,
  arguments_: Record<string, unknown>,
): Promise<CallToolResult> {
  if (!env.JAM_CONNECTION) {
    return { content: [{ type: "text", text: "Jam connection is unavailable." }], isError: true };
  }

  try {
    const agent = env.JAM_CONNECTION.get(env.JAM_CONNECTION.idFromName(SHARED_JAM_CONNECTION_KEY));
    const response = await agent.fetch("https://jam-connection/tool", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ upstreamName, arguments: arguments_ }),
    });
    if (!response.ok) {
      return { content: [{ type: "text", text: "Jam request failed. Reconnect Jam and try again." }], isError: true };
    }
    return await response.json() as CallToolResult;
  } catch {
    return { content: [{ type: "text", text: "Jam request failed. Reconnect Jam and try again." }], isError: true };
  }
}

/** What the model relays to the person when their balance cannot pay for a test. */
function insufficientCredits(balance: number, topUpUrl?: string): CallToolResult {
  const credits = (count: number) => `${count} ${count === 1 ? "credit" : "credits"}`;
  const next = topUpUrl
    ? ` Tell the user they need to top up their balance before requesting a test, and give them this link, where they can top up: ${topUpUrl} During the pilot, top-ups are arranged on a short call booked from that page. Once topped up, they can ask again.`
    : " Tell the user they need to top up their balance before requesting a test, then they can ask again.";
  return {
    content: [{
      type: "text",
      text: `Not enough credits to request a usability test. Each test costs ${credits(TEST_REQUEST_COST)} and the balance is ${credits(balance)}. No test was created.${next}`,
    }],
    isError: true,
  };
}

function requireScope(owner: McpAuthenticatedOwner, scope: McpScope): CallToolResult | null {
  return owner.grantedScopes.includes(scope)
    ? null
    : { content: [{ type: "text", text: `Insufficient scope: ${scope}.` }], isError: true };
}

async function waitForTaskCompletion(
  env: McpServerEnv,
  authenticatedOwner: McpAuthenticatedOwner,
  taskStore: ReturnType<typeof createTaskStoreForAuthenticatedOwner>,
  taskId: string,
  extra: {
    _meta?: { progressToken?: string | number };
    sendNotification: (notification: any) => Promise<void>;
  },
) : Promise<{ task: Awaited<ReturnType<ReturnType<typeof createTaskStoreForAuthenticatedOwner>["getTask"]>>; resume: boolean }> {
  const task = await taskStore.getTask(taskId);
  if (!task || ["completed", "failed", "cancelled"].includes(task.status) || !env.QA_RUN_WAITER) {
    return { task, resume: false };
  }

  const progressToken = extra._meta?.progressToken;
  const reportProgress = (progress: number, message: string) => progressToken === undefined
    ? Promise.resolve()
    : extra.sendNotification({
        method: "notifications/progress",
        params: { progressToken, progress, message },
      });
  // The message is the same step line the tool's answer opens with, read afresh for every notification.
  const stepMessage = (current: Awaited<ReturnType<typeof taskStore.getTask>>) => {
    const step = current ? flowStepFor(current.status, current.statusMessage) : null;
    return step ? progressLine(step) : current?.statusMessage ?? "Waiting for QA tester";
  };
  await reportProgress(3, stepMessage(task));

  const waiter = env.QA_RUN_WAITER.get(env.QA_RUN_WAITER.idFromName(`${authenticatedOwner.ownerKey}:${taskId}`));
  const response = await waitForResultWithProgress(
    waiter.fetch(`https://qa-run-waiter/wait?taskId=${taskId}`, {
      headers: { "x-authenticated-owner-id": authenticatedOwner.ownerKey },
    }),
    reportProgress,
    undefined,
    async () => stepMessage(await taskStore.getTask(taskId)),
  );
  return { task: await taskStore.getTask(taskId), resume: response.status === 504 };
}

/**
 * What tasks/result hands back for a background create_usability_task. The model reads it in a
 * later turn that nobody prompted, so a finished recording comes with the audit as the next step.
 */
async function backgroundTaskResult(
  task: Awaited<ReturnType<ReturnType<typeof createTaskStoreForAuthenticatedOwner>["getTask"]>>,
  taskStore: ReturnType<typeof createTaskStoreForAuthenticatedOwner>,
  pageOrigin: string,
): Promise<CallToolResult> {
  // Only a refused request fails here (the hub cancels instead), and its stored result says why.
  if (task?.status === "failed") {
    try {
      return await taskStore.getTaskResult(task.taskId) as CallToolResult;
    } catch {
      // No stored result: fall through to the status text.
    }
  }
  const result = await taskResult(task, taskStore, { pageOrigin, mode: "snapshot" });
  if (!task || !("structuredContent" in result)) return result;
  const links = (result.structuredContent ?? {}) as { jamUrl?: string; recordingUrl?: string; mobileSessionId?: string };
  const audit = links.jamUrl
    ? `Call plan_jam_ux_audit now, then audit the Jam capture ${links.jamUrl} with the jam_* tools as it says, before you write to the user.`
    : links.mobileSessionId
      ? `Call plan_jam_ux_audit now, then audit the recording ${links.recordingUrl} with the mobile_* tools using sessionId ${links.mobileSessionId}, before you write to the user.`
      : null;
  // A failed or cancelled task, or a typed link, has nothing to audit; the snapshot text says what to tell the user.
  if (!audit) return result;
  return {
    ...result,
    content: [{ type: "text", text: `${progressHeaderFor(task, pageOrigin)}\n\nUsability test ${task.taskId} has finished and its recording is ready. ${audit}` }],
  };
}

/**
 * The store behind tasks/get, tasks/result, tasks/list and tasks/cancel. Those requests reach it
 * without passing through a tool, so it applies the scopes the matching tools require, and it
 * settles a submitted Jam capture on every read, as wait_for_usability_result's waiter would.
 */
function protocolTaskStore(
  env: McpServerEnv,
  owner: McpAuthenticatedOwner,
  store: ReturnType<typeof createTaskStoreForAuthenticatedOwner>,
  pageOrigin: string,
): TaskStore {
  const allow = (scope: McpScope) => {
    if (!owner.grantedScopes.includes(scope)) throw new McpError(ErrorCode.InvalidRequest, `Insufficient scope: ${scope}.`);
  };
  const settledTask = async (taskId: string) => {
    await settleCapture(env, owner, taskId);
    return store.getTask(taskId);
  };
  return {
    createTask: (params, requestId, request, sessionId) => {
      allow("tests:dispatch");
      return store.createTask(params, requestId, request, sessionId);
    },
    getTask: (taskId) => {
      allow("runs:read");
      return settledTask(taskId);
    },
    storeTaskResult: (taskId, status, result) => {
      allow("tests:dispatch");
      return store.storeTaskResult(taskId, status, result);
    },
    getTaskResult: async (taskId) => {
      allow("runs:read");
      const task = await store.getTask(taskId);
      if (!task) throw new McpError(ErrorCode.InvalidParams, `Task not found: ${taskId}`);
      return backgroundTaskResult(task, store, pageOrigin);
    },
    updateTaskStatus: (taskId, status, statusMessage) => {
      allow("runs:cancel");
      return store.updateTaskStatus(taskId, status, statusMessage);
    },
    listTasks: (cursor) => {
      allow("runs:read");
      return store.listTasks(cursor);
    },
  };
}

/** Never fails a status read: if the check cannot run, the next read tries again. */
async function settleCapture(env: McpServerEnv, owner: McpAuthenticatedOwner, taskId: string): Promise<void> {
  try {
    await settleSubmittedCapture({ DB: env.DB, JAM_CONNECTION: env.JAM_CONNECTION }, owner.ownerKey, taskId);
  } catch (error) {
    console.error("Settling a submitted capture failed", error);
  }
}

/**
 * What a plain create_usability_task call returns. A client without MCP tasks cannot be woken by
 * the server, but an agent with a shell can wake itself: a background command that polls the
 * public status endpoint and exits when the test ends brings the agent back to the session.
 */
function backgroundPollText(taskId: string, statusUrl: string): string {
  const seconds = TASK_POLL_INTERVAL_MS / 1_000;
  const polls = Math.round(BACKGROUND_POLL_LIMIT_MS / TASK_POLL_INTERVAL_MS);
  return `Task created with taskId ${taskId}. A human tester now runs it, usually for 15-30 minutes.

If you can run a shell command in the background and are told when it ends (for example in Claude Code, Cursor or Codex), start one of these in the background now. It checks ${statusUrl} every ${seconds} seconds and exits once the test is finished, or after ${BACKGROUND_POLL_LIMIT_MS / 3_600_000} hours:
bash: for i in $(seq ${polls}); do s=$(curl -fsS "${statusUrl}") && echo "$s" | grep -Eq '"(completed|failed|cancelled)"' && { echo "$s"; break; }; sleep ${seconds}; done
PowerShell: for ($i = 0; $i -lt ${polls}; $i++) { try { $s = (Invoke-RestMethod '${statusUrl}').status; if ($s -in 'completed','failed','cancelled') { $s; break } } catch {}; Start-Sleep ${seconds} }
Then tell the user the test was sent and that you will analyze the recording as soon as the tester finishes, and end the turn. When the command finishes, call get_usability_result with taskId ${taskId} at once and follow what it returns: for a recording, plan_jam_ux_audit and the audit.

If you cannot run background commands, tell the user the test was sent and check once with get_usability_result.`;
}

function toolError(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

type TaskResultOptions = {
  /** Origin for the public status page link. */
  pageOrigin: string;
  /** A wait segment ended while the tester still works: the model must call the wait tool again, silently. */
  resume?: boolean;
  /** The task was just created. */
  created?: boolean;
  /** "snapshot" is read by a model that will not be woken up later; "wait" by one that keeps waiting. */
  mode?: "wait" | "snapshot";
};

async function taskResult(
  task: Awaited<ReturnType<ReturnType<typeof createTaskStoreForAuthenticatedOwner>["getTask"]>>,
  taskStore: ReturnType<typeof createTaskStoreForAuthenticatedOwner>,
  { pageOrigin, resume = false, created = false, mode = "wait" }: TaskResultOptions,
) {
  if (!task) {
    return { content: [{ type: "text" as const, text: "Test run not found." }], isError: true };
  }

  const step = flowStepFor(task.status, task.statusMessage);
  const structuredContent = {
    ...taskBridgeData(task),
    ...(await resultLinksFor(task, taskStore)),
    ...withFlowStep(step),
    statusPageUrl: statusPageUrl(pageOrigin, task.taskId),
  };
  const statusNarration = task.statusMessage ?? `Test run is ${task.status}`;
  // A snapshot is read by a model that will not be woken up later, so it must hand control back
  // to the person instead of polling on its own every second.
  const pollNarration = mode === "snapshot"
    ? task.status === "failed" || task.status === "cancelled"
      ? `${statusNarration}. No recording will arrive for this task.`
      : task.status === "completed"
        ? `${statusNarration}. The task is complete, but no recording link was stored; point the user to their dashboard.`
        : `${statusNarration}. Not finished yet. Tell the user and stop; check again with get_usability_result when they ask.`
    : `${statusNarration}. Check again in ${structuredContent.pollAfterSeconds} second${structuredContent.pollAfterSeconds === 1 ? "" : "s"}.`;
  // Every answer the model may relay opens with the step line. A resumed wait is not relayed, and a
  // failed or cancelled test is outside the scale, so those carry no header.
  const header = !resume && step ? `${progressHeader(step, structuredContent.statusPageUrl)}\n\n` : "";
  return {
    content: [{
      type: "text" as const,
      text: header + (resume
        ? `The 15-minute wait segment expired while the QA tester is still working. Do not write to the user. Immediately call wait_for_usability_result again with taskId ${task.taskId} in this same assistant turn.`
        : created
          ? `Task created with taskId ${task.taskId}. A human tester now runs it; check its status with get_usability_result.`
        : "jamUrl" in structuredContent && structuredContent.jamUrl
          ? `${statusNarration}. View the Jam capture at ${structuredContent.jamUrl}.`
          : "mobileSessionId" in structuredContent && structuredContent.mobileSessionId
            ? `${statusNarration}. The mobile app recording is at ${structuredContent.recordingUrl}; audit it with the mobile_* tools using sessionId ${structuredContent.mobileSessionId}.`
            : "resultLink" in structuredContent && structuredContent.resultLink
              ? `${statusNarration}. The tester attached no recording, only this link or note: ${structuredContent.resultLink}. There is no recording for the mobile_* tools; tell the user what the tester sent.`
              : pollNarration),
    }],
    structuredContent,
  };
}

/** The step header for a task, or nothing for a failed or cancelled one. */
function progressHeaderFor(
  task: NonNullable<Awaited<ReturnType<ReturnType<typeof createTaskStoreForAuthenticatedOwner>["getTask"]>>>,
  pageOrigin: string,
): string {
  const step = flowStepFor(task.status, task.statusMessage);
  return step ? progressHeader(step, statusPageUrl(pageOrigin, task.taskId)) : "";
}

/** The flowStep field of a result, left out for a test outside the scale. */
function withFlowStep(step: FlowStep | null): { flowStep: FlowStep } | Record<never, never> {
  return step ? { flowStep: step } : {};
}

function taskBridgeData(task: NonNullable<Awaited<ReturnType<ReturnType<typeof createTaskStoreForAuthenticatedOwner>["getTask"]>>>) {
  return {
    runId: task.taskId,
    taskId: task.taskId,
    status: task.status,
    ...(task.statusMessage ? { statusMessage: task.statusMessage } : {}),
    pollAfterSeconds: (task.pollInterval ?? 1_000) / 1_000,
    createdAt: task.createdAt,
    lastUpdatedAt: task.lastUpdatedAt,
  };
}

/** A completed task's result: a Jam capture link, a mobile recording's viewer link and id, or a tester's typed link. */
const STAGE_LABELS: Record<TestStage, string> = {
  waiting_for_tester: "waiting for a tester",
  tester_accepted: "a tester accepted it",
  testing: "being tested now",
  result_ready: "result ready",
  cancelled: "cancelled",
  failed: "failed",
};

/** Combines the MCP task status with the tester run's status, which says how far the test got. */
function testStage(taskStatus: string, runStatus: string | null): TestStage {
  if (taskStatus === "cancelled") return "cancelled";
  if (taskStatus === "failed") return "failed";
  if (taskStatus === "completed" || runStatus === "jamdev_submitted") return "result_ready";
  if (runStatus === "testing") return "testing";
  if (runStatus === "accepted") return "tester_accepted";
  return "waiting_for_tester";
}

async function resultLinksFor(
  task: NonNullable<Awaited<ReturnType<ReturnType<typeof createTaskStoreForAuthenticatedOwner>["getTask"]>>>,
  taskStore: ReturnType<typeof createTaskStoreForAuthenticatedOwner>,
): Promise<{ jamUrl: string } | { recordingUrl: string; mobileSessionId: string } | { resultLink: string } | Record<never, never>> {
  if (task.status !== "completed") return {};
  try {
    const result = await taskStore.getTaskResult(task.taskId) as { structuredContent?: { jamUrl?: unknown; recordingUrl?: unknown; mobileSessionId?: unknown; resultLink?: unknown } };
    const content = result.structuredContent;
    if (typeof content?.jamUrl === "string") return { jamUrl: content.jamUrl };
    if (typeof content?.recordingUrl === "string" && typeof content.mobileSessionId === "string") {
      return { recordingUrl: content.recordingUrl, mobileSessionId: content.mobileSessionId };
    }
    if (typeof content?.resultLink === "string") return { resultLink: content.resultLink };
    return {};
  } catch {
    return {};
  }
}
