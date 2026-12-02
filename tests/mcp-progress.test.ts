import { describe, expect, test } from "vitest";
import { QA_PROGRESS_INTERVAL_MS, waitForResultWithProgress } from "../src/mcp/progress";

describe("waitForResultWithProgress", () => {
  test("sends a heartbeat every 30 seconds while the status is unchanged", () => {
    expect(QA_PROGRESS_INTERVAL_MS).toBe(30_000);
  });

  test("emits monotonically increasing heartbeats until the wait resolves", async () => {
    let resolveResult!: (value: string) => void;
    const result = new Promise<string>((resolve) => { resolveResult = resolve; });
    const progress: Array<{ value: number; message: string }> = [];
    let heartbeat: (() => Promise<void>) | undefined;
    let stopped = false;

    const waiting = waitForResultWithProgress(
      result,
      async (value, message) => { progress.push({ value, message }); },
      (next) => {
        heartbeat = next;
        return () => { stopped = true; };
      },
    );

    await heartbeat!();
    await heartbeat!();
    expect(progress).toEqual([
      { value: 4, message: "QA testing in progress" },
      { value: 5, message: "QA testing in progress" },
    ]);

    resolveResult("complete");
    await expect(waiting).resolves.toBe("complete");
    expect(stopped).toBe(true);
  });

  test("keeps progress values distinct when heartbeat notifications overlap", async () => {
    let resolveResult!: (value: string) => void;
    const result = new Promise<string>((resolve) => { resolveResult = resolve; });
    const progress: number[] = [];
    let heartbeat: (() => Promise<void>) | undefined;

    const waiting = waitForResultWithProgress(
      result,
      async (value) => { progress.push(value); },
      (next) => {
        heartbeat = next;
        return () => undefined;
      },
    );

    await Promise.all([heartbeat!(), heartbeat!()]);
    expect(progress).toEqual([4, 5]);
    resolveResult("complete");
    await waiting;
  });
});
