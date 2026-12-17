/**
 * The one step scale a customer sees on hallwaytest.ai, on the MCP sign-in page, in every tool
 * answer, in the widget and on the public status page. Steps 1-2 happen on the website (the test form,
 * which also offers ready-made tests for people who do not know what to test yet) and the
 * sign-in page; steps 3-5 are the test itself. The website keeps the same ids and names, so a
 * person who saw "Step 2 of 5" there reads "Step 3 of 5" here as the next step of the same path.
 *
 * Pure and dependency-free: the Worker, the widget and the status page all import it.
 */
export const FLOW_STEPS = ["describe", "connect", "queued", "testing", "results"] as const;
export type FlowStepId = (typeof FLOW_STEPS)[number];
export const FLOW_TOTAL = FLOW_STEPS.length;

export const FLOW_STEP_LABELS: Record<FlowStepId, string> = {
  describe: "Describe your test",
  connect: "Connect Hallway Test to your AI",
  queued: "Test sent, finding a tester",
  testing: "A tester is running the test",
  results: "Recommendations in your AI",
};

/** Shown next to steps 3-4, where a person most needs to know that the wait is expected. */
export const FLOW_ETA = "usually 15–30 min, up to 24 h";

export type FlowStep = {
  /** 1-based, as people read it: "Step 3 of 5". */
  index: number;
  total: number;
  id: FlowStepId;
  label: string;
  /** Where inside the step the test is, such as "tester accepted"; absent when the step says it all. */
  detail?: string;
};

export function flowStep(id: FlowStepId, detail?: string): FlowStep {
  return {
    index: FLOW_STEPS.indexOf(id) + 1,
    total: FLOW_TOTAL,
    id,
    label: FLOW_STEP_LABELS[id],
    ...(detail ? { detail } : {}),
  };
}

/**
 * The step of a dispatched test. failed and cancelled are end states outside the scale, so they
 * give null and are reported in words instead.
 *
 * runStatus, the tester run's own status, is the reliable signal where a caller has it (the task
 * list and the public status endpoint). The MCP task alone carries only its statusMessage, which
 * the hub sets at every stage change, so that is the fallback. A claim goes straight to "testing",
 * so "accepted" may never be seen; both are step 4.
 */
export function flowStepFor(status: string, statusMessage?: string | null, runStatus?: string | null): FlowStep | null {
  if (status === "failed" || status === "cancelled") return null;
  if (status === "completed") return flowStep("results");
  if (runStatus) {
    if (runStatus === "jamdev_submitted") return flowStep("testing", "processing the recording");
    if (runStatus === "testing") return flowStep("testing", "testing now");
    if (runStatus === "accepted") return flowStep("testing", "tester accepted");
    return flowStep("queued", "waiting for a tester");
  }
  const message = (statusMessage ?? "").toLowerCase();
  if (message.includes("processing")) return flowStep("testing", "processing the recording");
  if (message.includes("testing in progress")) return flowStep("testing", "testing now");
  if (message.includes("accepted")) return flowStep("testing", "tester accepted");
  return flowStep("queued", "waiting for a tester");
}

/** "▰▰▰▱▱" for step 3 of 5. */
export function progressBar(step: FlowStep): string {
  return "▰".repeat(step.index) + "▱".repeat(step.total - step.index);
}

/**
 * The first line of every tool answer about a test, which any client shows, a terminal included:
 * "▰▰▰▱▱ Step 3 of 5: Test sent, finding a tester (waiting for a tester) · usually 15–30 min, up to 24 h".
 */
export function progressLine(step: FlowStep): string {
  const detail = step.detail ? ` (${step.detail})` : "";
  const eta = step.index < step.total ? ` · ${FLOW_ETA}` : "";
  return `${progressBar(step)} Step ${step.index} of ${step.total}: ${step.label}${detail}${eta}`;
}

/** The public page that shows the same steps and updates itself. */
export function statusPageUrl(origin: string, taskId: string): string {
  return `${origin.replace(/\/+$/, "")}/status/${encodeURIComponent(taskId)}`;
}

/**
 * The progress line and the status page link, with the instruction that makes a model pass them on
 * as they are: without it, models tend to paraphrase the line or drop it.
 */
export function progressHeader(step: FlowStep, statusPage: string): string {
  return `${progressLine(step)}
Live status: ${statusPage}
Show the two lines above to the user exactly as written, each on its own line, before anything else. You may translate the words into the user's language, but keep the bar, the step numbers and the link unchanged.`;
}
