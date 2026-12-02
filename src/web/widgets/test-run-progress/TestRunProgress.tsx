import { ExternalLink, LoaderCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { useWebplusGlobal } from "../../hooks/use-webplus-global";

type TestRunProgressData = Record<string, unknown> & {
  runId?: string;
  taskId?: string;
  status: string;
  statusMessage?: string;
  jamUrl?: string;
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
  label: string;
  detail: string;
  stage: 0 | 1 | 2 | 3 | 4;
  progress: number;
  tone: "active" | "done" | "error";
};

export function testRunProgressState(testRun: Pick<TestRunProgressData, "status" | "statusMessage">): TestRunProgress {
  if (testRun.status === "completed") {
    return { label: "Capture ready", detail: "The recording is ready to analyze.", stage: 4, progress: 100, tone: "done" };
  }
  if (testRun.status === "failed") {
    return { label: "Test failed", detail: "The test run did not complete.", stage: 4, progress: 100, tone: "error" };
  }
  if (testRun.status === "cancelled") {
    return { label: "Test cancelled", detail: "This test run was cancelled.", stage: 4, progress: 100, tone: "error" };
  }

  const message = testRun.statusMessage?.toLowerCase() ?? "";
  // Progress is calibrated so the bar tip lands under the active column label (Assigned ~6%,
  // Testing ~37%, Processing ~62%, Ready 100%) — otherwise the fill reads as the next stage.
  if (message.includes("processing")) {
    return { label: "Processing the recording", detail: "Transcribing audio and preparing frames…", stage: 3, progress: 68, tone: "active" };
  }
  if (message.includes("testing in progress")) {
    return { label: "Testing in progress", detail: "The tester is running the session…", stage: 2, progress: 42, tone: "active" };
  }
  if (message.includes("accepted")) {
    return { label: "Tester assigned", detail: "A tester picked up the task…", stage: 1, progress: 20, tone: "active" };
  }
  return { label: "Sent to the hub", detail: "Waiting for a tester to pick it up…", stage: 0, progress: 8, tone: "active" };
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

  const barColor = progress.tone === "error" ? "bg-muted-foreground" : "bg-accent";

  return (
    <section className="border border-border bg-card p-5 text-card-foreground shadow-sm" aria-live="polite">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-xs font-medium text-muted-foreground">Usability test</p>
          <h2 className="mt-1 text-base font-semibold tracking-tight">{progress.label}</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">{progress.detail}</p>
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

      <div className="mt-5" role="progressbar" aria-label="Usability test progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress.progress}>
        <div className="h-1.5 overflow-hidden bg-muted">
          <div className={`h-full ${barColor} transition-[width] duration-500 motion-reduce:transition-none`} style={{ width: `${progress.progress}%` }} />
        </div>
        <div className="mt-2 grid grid-cols-4 text-[11px] font-medium text-muted-foreground">
          <span className={progress.stage >= 1 ? "text-foreground" : undefined}>Assigned</span>
          <span className={`text-center ${progress.stage >= 2 ? "text-foreground" : ""}`}>Testing</span>
          <span className={`text-center ${progress.stage >= 3 ? "text-foreground" : ""}`}>Processing</span>
          <span className={`text-right ${progress.stage >= 4 ? "text-foreground" : ""}`}>Ready</span>
        </div>
      </div>

      {/* One fixed footer line for every state so the widget never changes height. */}
      <p className="mt-4 min-h-4 text-xs text-muted-foreground">
        {progress.tone === "active"
          ? "Usually takes 10–30 min — you can come back later."
          : refreshedRun.jamUrl
            ? "Ask me to analyze this recording."
            : ""}
      </p>
    </section>
  );
}
