import { AbortTaskRunError, queue, task } from "@flaretask/sdk";

// The parent and child deliberately compete for the same queue and the same runner.
export const serial = {
  pool: "self-hosted:workflow",
  queue: queue({ name: "workflow", concurrencyLimit: 1 }),
  retry: { maxAttempts: 1 },
};

export const double = task({
  id: "workflow.double",
  ...serial,
  async run({ value }: { value: number }, ctx) {
    if (value < 0) throw new AbortTaskRunError("negative value");
    return { value: value * 2, runId: ctx.runId, releaseId: ctx.releaseId };
  },
});
