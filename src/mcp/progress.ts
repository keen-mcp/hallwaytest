export const QA_PROGRESS_INTERVAL_MS = 30_000;

type ProgressHeartbeat = (next: () => Promise<void>) => () => void;

function startProgressHeartbeat(next: () => Promise<void>): () => void {
  const timer = setInterval(() => { void next(); }, QA_PROGRESS_INTERVAL_MS);
  return () => clearInterval(timer);
}

export async function waitForResultWithProgress<T>(
  result: Promise<T>,
  reportProgress: (progress: number, message: string) => Promise<void>,
  startHeartbeat: ProgressHeartbeat = startProgressHeartbeat,
): Promise<T> {
  let progress = 3;
  let notifications = Promise.resolve();
  const stop = startHeartbeat(async () => {
    progress += 1;
    const nextProgress = progress;
    notifications = notifications.then(() => reportProgress(nextProgress, "QA testing in progress"));
    await notifications;
  });

  try {
    return await result;
  } finally {
    stop();
    await notifications;
  }
}
