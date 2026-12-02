import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import * as widget from "../src/web/widgets/test-run-progress/TestRunProgress";

type TestRunProgressMapper = (
  toolInput: Record<string, unknown>,
  toolOutput: Record<string, unknown>,
) => {
  targetUrl?: string;
  instructions?: string;
  runId?: string;
  taskId?: string;
  status: string;
  statusMessage?: string;
  jamUrl?: string;
  pollAfterSeconds?: number;
};

type ShouldPollTestRunStatus = (status: string) => boolean;
type PollingTestRunState = (initial: { taskId?: string; status: string }, refreshed: { taskId?: string; status?: string }) => boolean;
type TestRunStatusUrl = (workerOrigin: string, taskId: string) => string;
type ProgressState = (run: { status: string; statusMessage?: string }) => {
  label: string;
  detail: string;
  stage: 0 | 1 | 2 | 3 | 4;
  progress: number;
  tone: "active" | "done" | "error";
};
type PollDelay = (pollAfterSeconds?: number) => number;
type SelectProgressData = (
  initial: { taskId?: string; status: string; jamUrl?: string },
  refreshed: { taskId?: string; status?: string; jamUrl?: string },
) => { taskId?: string; status: string; jamUrl?: string };

const mapTestRunProgressData = (widget as typeof widget & {
  mapTestRunProgressData?: TestRunProgressMapper;
}).mapTestRunProgressData;
const shouldPollTestRunStatus = (widget as typeof widget & {
  shouldPollTestRunStatus?: ShouldPollTestRunStatus;
}).shouldPollTestRunStatus;
const shouldPollRefreshedTestRun = (widget as typeof widget & {
  shouldPollRefreshedTestRun?: PollingTestRunState;
}).shouldPollRefreshedTestRun;
const testRunStatusUrl = (widget as typeof widget & {
  testRunStatusUrl?: TestRunStatusUrl;
}).testRunStatusUrl;
const testRunProgressState = (widget as typeof widget & {
  testRunProgressState?: ProgressState;
}).testRunProgressState;
const testRunPollDelay = (widget as typeof widget & {
  testRunPollDelay?: PollDelay;
}).testRunPollDelay;
const selectTestRunProgressData = (widget as typeof widget & {
  selectTestRunProgressData?: SelectProgressData;
}).selectTestRunProgressData;

describe("TestRunProgress", () => {
  test("maps dispatch input into the initial waiting state and later task result into a Jam link", () => {
    expect(mapTestRunProgressData).toBeTypeOf("function");
    expect(mapTestRunProgressData!({
      runId: "task-1",
      taskId: "task-1",
      status: "working",
      statusMessage: "Waiting for QA tester",
    }, {})).toEqual({
      runId: "task-1",
      taskId: "task-1",
      status: "working",
      statusMessage: "Waiting for QA tester",
    });
    expect(mapTestRunProgressData!({}, {
      runId: "task-1",
      taskId: "task-1",
      status: "completed",
      jamUrl: "https://jam.dev/c/capture-1",
      pollAfterSeconds: 2.5,
    })).toEqual({
      runId: "task-1",
      taskId: "task-1",
      status: "completed",
      jamUrl: "https://jam.dev/c/capture-1",
      pollAfterSeconds: 2.5,
    });
  });

  test("treats null host input and output as pending data", () => {
    expect(mapTestRunProgressData!(null as never, null as never)).toEqual({
      status: "Waiting for QA tester",
    });
  });

  test("refreshes waiting, accepted, and testing runs but stops once a run is terminal", () => {
    expect(shouldPollTestRunStatus).toBeTypeOf("function");
    expect(shouldPollTestRunStatus!("working")).toBe(true);
    expect(shouldPollTestRunStatus!("input_required")).toBe(true);
    expect(shouldPollTestRunStatus!("completed")).toBe(false);
    expect(shouldPollTestRunStatus!("failed")).toBe(false);
    expect(shouldPollTestRunStatus!("cancelled")).toBe(false);
  });

  test("polls from the created task bridge and stops after a refreshed terminal status", () => {
    expect(shouldPollRefreshedTestRun).toBeTypeOf("function");
    expect(shouldPollRefreshedTestRun!({ taskId: "task-1", status: "working" }, {})).toBe(true);
    expect(shouldPollRefreshedTestRun!(
      { taskId: "task-1", status: "working" },
      { taskId: "task-1", status: "completed" },
    )).toBe(false);
  });

  test("uses terminal MCP output instead of stale polling state", () => {
    expect(selectTestRunProgressData).toBeTypeOf("function");
    expect(selectTestRunProgressData!(
      { taskId: "task-1", status: "completed", jamUrl: "https://jam.dev/c/final" },
      { taskId: "task-1", status: "working" },
    )).toEqual({ taskId: "task-1", status: "completed", jamUrl: "https://jam.dev/c/final" });
  });

  test("does not expose a host-tool retry helper while dispatch is active", () => {
    expect(widget).not.toHaveProperty("shouldResolveActiveTestRun");
  });

  test("builds the public Worker status URL from the injected Worker origin", () => {
    expect(testRunStatusUrl).toBeTypeOf("function");
    expect(testRunStatusUrl!("https://example.workers.dev/", "task-1")).toBe(
      "https://example.workers.dev/api/test-runs/task-1/status",
    );
  });

  test("uses live task state for a four-stage progress model", () => {
    expect(testRunProgressState).toBeTypeOf("function");
    expect(testRunProgressState!({ status: "working", statusMessage: "Waiting for QA tester" })).toMatchObject({
      label: "Sent to the hub",
      stage: 0,
      progress: 8,
      tone: "active",
    });
    expect(testRunProgressState!({ status: "working", statusMessage: "QA tester accepted the task" })).toMatchObject({
      label: "Tester assigned",
      stage: 1,
      tone: "active",
    });
    expect(testRunProgressState!({ status: "working", statusMessage: "QA testing in progress" })).toMatchObject({
      label: "Testing in progress",
      stage: 2,
      tone: "active",
    });
    expect(testRunProgressState!({ status: "working", statusMessage: "Processing capture" })).toMatchObject({
      label: "Processing the recording",
      stage: 3,
      tone: "active",
    });
    expect(testRunProgressState!({ status: "completed", statusMessage: "Capture ready" })).toMatchObject({
      label: "Capture ready",
      stage: 4,
      progress: 100,
      tone: "done",
    });
    expect(testRunProgressState!({ status: "failed" })).toMatchObject({ label: "Test failed", tone: "error" });
    expect(testRunProgressState!({ status: "cancelled" })).toMatchObject({ label: "Test cancelled", tone: "error" });
  });

  test("schedules each refresh from the server poll interval", () => {
    expect(testRunPollDelay).toBeTypeOf("function");
    expect(testRunPollDelay!(2.5)).toBe(2_500);
    expect(testRunPollDelay!(undefined)).toBe(1_000);
    expect(testRunPollDelay!(0)).toBe(1_000);
  });

  test("does not import the ChatGPT host bridge for status polling", () => {
    const source = readFileSync(
      new URL("../src/web/widgets/test-run-progress/TestRunProgress.tsx", import.meta.url),
      "utf8",
    );

    expect(source).not.toContain("callServerTool");
    expect(source).not.toContain("targetUrl");
    expect(source).not.toContain("instructions");
    expect(source).not.toContain("rounded");
    expect(source).not.toContain("setInterval");
    expect(source).toContain("console.error");
    expect(source).not.toContain("Run: {refreshedRun.runId}");
    expect(source).toContain('role="progressbar"');
    expect(source).toContain("Open Jam");
  });
});
