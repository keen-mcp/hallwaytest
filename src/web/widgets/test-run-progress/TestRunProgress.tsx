import { ExternalLink, LoaderCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { useWebplusGlobal } from "../../hooks/use-webplus-global";
import { FLOW_ETA, FLOW_STEPS, FLOW_STEP_LABELS, FLOW_TOTAL, flowStepFor, type FlowStep } from "../../../mcp/flow-steps";

type TestRunProgressData = Record<string, unknown> & {
  runId?: string;
  taskId?: string;
  status: string;
  statusMessage?: string;
  jamUrl?: string;
  statusPageUrl?: string;
  pollAfterSeconds?: number;
};

export function mapTestRunProgressData(
  toolInput: unknown,
  toolOutput: unknown,
): TestRunProgressData {
  const input = isRecord(toolInput) ? toolInput : {};
  const output = isRecord(toolOutput) ? toolOutput : {};
  return {
    ...(typeof input.runId === "string" ? { runId: input.runId } : {}),
    ...(typeof input.taskId === "string" ? { taskId: input.taskId } : {}),
    ...(typeof input.status === "string" ? { status: input.status } : {}),
    ...(typeof input.statusMessage === "string" ? { statusMessage: input.statusMessage } : {}),
    ...(typeof output.runId === "string" ? { runId: output.runId } : {}),
    ...(typeof output.taskId === "string" ? { taskId: output.taskId } : {}),
    ...(typeof output.status === "string" ? { status: output.status } : {}),
    ...(typeof output.statusMessage === "string" ? { statusMessage: output.statusMessage } : {}),
    ...(typeof output.jamUrl === "string" ? { jamUrl: output.jamUrl } : {}),
    ...(typeof output.statusPageUrl === "string" ? { statusPageUrl: output.statusPageUrl } : {}),
    ...(typeof output.pollAfterSeconds === "number" ? { pollAfterSeconds: output.pollAfterSeconds } : {}),
    status: typeof output.status === "string"
      ? output.status
      : typeof input.status === "string"
        ? input.status
        : "Waiting for QA tester",
  };
}

const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled"]);

export function shouldPollTestRunStatus(status: string): boolean {
  return !TERMINAL_STATUSES.has(status);
}

export function shouldPollRefreshedTestRun(
  initial: Pick<TestRunProgressData, "taskId" | "status">,
  refreshed: Partial<Pick<TestRunProgressData, "taskId" | "status">>,
): boolean {
  const current = mapTestRunProgressData(initial, refreshed);
  return Boolean(current.taskId) && shouldPollTestRunStatus(current.status);
}

export function selectTestRunProgressData(
  initial: TestRunProgressData,
  refreshed: Partial<TestRunProgressData>,
): TestRunProgressData {
  if (!shouldPollTestRunStatus(initial.status)) return initial;
  return refreshed.taskId === initial.taskId
    ? mapTestRunProgressData(initial, refreshed)
    : initial;
}

export function testRunStatusUrl(workerOrigin: string, taskId: string): string {
  return new URL(`/api/test-runs/${encodeURIComponent(taskId)}/status`, workerOrigin).toString();
}

export function testRunPollDelay(pollAfterSeconds?: number): number {
  return typeof pollAfterSeconds === "number" && Number.isFinite(pollAfterSeconds) && pollAfterSeconds > 0
    ? Math.max(1_000, pollAfterSeconds * 1_000)
    : 1_000;
}

export type TestRunProgress = {
  /** Where the test is on the shared 5-step scale; null once it failed or was cancelled. */
  step: FlowStep | null;
  label: string;
  detail: string;
  tone: "active" | "done" | "error";
};

/** The widget shows the same scale as the tool answers and the status page (src/mcp/flow-steps.ts). */
export function testRunProgressState(testRun: Pick<TestRunProgressData, "status" | "statusMessage">): TestRunProgress {
  if (testRun.status === "failed") {
    return { step: null, label: "Test failed", detail: "The test run did not complete.", tone: "error" };
  }
  if (testRun.status === "cancelled") {
    return { step: null, label: "Test cancelled", detail: "This test run was cancelled.", tone: "error" };
  }
  const step = flowStepFor(testRun.status, testRun.statusMessage)!;
  const done = step.index === step.total;
  return {
    step,
    label: step.label,
    detail: done ? "The recording is ready to analyze." : step.detail ? `Now: ${step.detail}` : "",
    tone: done ? "done" : "active",
  };
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export default function TestRunProgress() {
  const toolInput = useWebplusGlobal("toolInput") as Record<string, unknown>;
  const toolOutput = useWebplusGlobal("toolOutput") as Record<string, unknown>;
  const testRun = mapTestRunProgressData(toolInput, toolOutput);
  const [refreshedOutput, setRefreshedOutput] = useState<Record<string, unknown>>({});
  const taskId = testRun.taskId;
  const refreshedRun = selectTestRunProgressData(testRun, refreshedOutput);
  const progress = testRunProgressState(refreshedRun);

  useEffect(() => {
    if (!taskId || !shouldPollTestRunStatus(testRun.status)) return;

    const workerOrigin = document.querySelector<HTMLMetaElement>('meta[name="worker-origin"]')?.content;
    if (!workerOrigin) return;

    let active = true;
    let timer: number | undefined;
    const schedule = (pollAfterSeconds?: number) => {
      if (!active) return;
      timer = window.setTimeout(() => void refresh(), testRunPollDelay(pollAfterSeconds));
    };
    const refresh = async () => {
      try {
        const response = await fetch(testRunStatusUrl(workerOrigin, taskId), { cache: "no-store" });
        if (!response.ok) {
          console.error(`[test-run-progress] Status poll returned HTTP ${response.status}.`);
          schedule(testRun.pollAfterSeconds);
          return;
        }

        const result: unknown = await response.json();
        if (active && isRecord(result)) {
          setRefreshedOutput(result);
          const currentStatus = typeof result.status === "string" ? result.status : testRun.status;
          const nextPollAfter = typeof result.pollAfterSeconds === "number"
            ? result.pollAfterSeconds
            : testRun.pollAfterSeconds;
          if (shouldPollTestRunStatus(currentStatus)) schedule(nextPollAfter);
        }
      } catch (error) {
        console.error("[test-run-progress] Status poll failed.", error);
        schedule(testRun.pollAfterSeconds);
      }
    };

    void refresh();
    return () => {
      active = false;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [taskId, testRun.pollAfterSeconds, testRun.status]);

  const step = progress.step;
  const statusPageUrl = refreshedRun.statusPageUrl ?? testRun.statusPageUrl;

  return (
    <section className="border border-border bg-card p-5 text-card-foreground shadow-sm" aria-live="polite">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-xs font-medium text-muted-foreground">{step ? `Step ${step.index} of ${step.total}` : "Usability test"}</p>
          <h2 className="mt-1 text-base font-semibold tracking-tight">{progress.label}</h2>
          <p className="mt-0.5 min-h-4 text-xs text-muted-foreground">{progress.detail}</p>
        </div>
        {progress.tone === "active" && (
          <LoaderCircle className="mt-0.5 size-4 shrink-0 text-accent motion-safe:animate-spin" aria-hidden="true" />
        )}
        {refreshedRun.jamUrl && (
          <a className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 text-sm font-medium text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" href={refreshedRun.jamUrl} target="_blank" rel="noreferrer">
            Open Jam <ExternalLink className="size-4" aria-hidden="true" />
          </a>
        )}
      </div>

      {/* Five segments, one per step of the shared scale; steps 1-2 happened before the test. */}
      <div className="mt-5" role="progressbar" aria-label="Usability test progress" aria-valuemin={0} aria-valuemax={FLOW_TOTAL} aria-valuenow={step?.index ?? 0} aria-valuetext={step ? `Step ${step.index} of ${step.total}: ${step.label}` : progress.label}>
        <div className="grid grid-cols-5 gap-1">
          {FLOW_STEPS.map((id, i) => (
            <div
              key={id}
              title={FLOW_STEP_LABELS[id]}
              className={`h-1.5 ${!step ? "bg-muted" : i + 1 < step.index || progress.tone === "done" ? "bg-foreground" : i + 1 === step.index ? "bg-accent" : "bg-muted"}`}
            />
          ))}
        </div>
      </div>

      {/* One fixed footer line for every state so the widget never changes height. */}
      <div className="mt-4 flex min-h-4 items-center justify-between gap-3 text-xs text-muted-foreground">
        <p>
          {progress.tone === "active"
            ? `Usually ${FLOW_ETA.replace(/^usually /, "")}. You can come back later.`
            : refreshedRun.jamUrl
              ? "Ask me to analyze this recording."
              : ""}
        </p>
        {statusPageUrl && (
          <a className="inline-flex shrink-0 cursor-pointer items-center gap-1 font-medium text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" href={statusPageUrl} target="_blank" rel="noreferrer">
            Open live status <ExternalLink className="size-3" aria-hidden="true" />
          </a>
        )}
      </div>
    </section>
  );
}
