export type DispatchInput = {
  targetUrl?: string;
  instructions: string;
  projectId: string;
  testerId: string;
  mobile?: { platform: "ios" | "android"; appKey: string };
};

export async function dispatchTaskWithRun(
  operations: {
    createTask(): Promise<{ taskId: string }>;
    deleteTask(taskId: string): Promise<void>;
    createRun(input: DispatchInput & { taskId: string }): Promise<unknown>;
  },
  input: DispatchInput,
) {
  const task = await operations.createTask();
  try {
    await operations.createRun({ ...input, taskId: task.taskId });
    return task;
  } catch (error) {
    await operations.deleteTask(task.taskId);
    throw error;
  }
}
