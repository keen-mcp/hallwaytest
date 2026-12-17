export const QA_PROGRESS_INTERVAL_MS = 30_000;

type ProgressHeartbeat = (next: () => Promise<void>) => () => void;

function startProgressHeartbeat(next: () => Promise<void>): () => void {
  const timer = setInterval(() => { void next(); }, QA_PROGRESS_INTERVAL_MS);
  return () => clearInterval(timer);
}

/**
 * Sends a progress notification every heartbeat while the result is pending. The MCP spec requires
 * progress to grow with every notification, so the value is a counter and carries no meaning; where
 * the test is goes in the message, which currentMessage reads afresh each time (the step line), so a
 * test still waiting for a tester is never reported as being tested.
 */
export async function waitForResultWithProgress<T>(
  result: Promise<T>,
  reportProgress: (progress: number, message: string) => Promise<void>,
  startHeartbeat: ProgressHeartbeat = startProgressHeartbeat,
  currentMessage: () => Promise<string> = async () => "QA testing in progress",
): Promise<T> {
  let progress = 3;
  let notifications = Promise.resolve();
  const stop = startHeartbeat(async () => {
    progress += 1;
    const nextProgress = progress;
    notifications = notifications.then(async () => {
      let message: string;
      try {
        message = await currentMessage();
      } catch {
        message = "QA testing in progress";
      }
      await reportProgress(nextProgress, message);
    });
    await notifications;
  });

  try {
    return await result;
  } finally {
    stop();
    await notifications;
  }
}
