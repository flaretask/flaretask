import { workflow, WorkflowEventTimeoutError } from "@flaretask/sdk";
import { double, serial } from "../tasks/double.js";

export const review = workflow({
  id: "workflow.review",
  ...serial,
  async run({ value }: { value: number }, ctx) {
    const firstAttempt = await ctx.step.run("record-request", async () => {
      await ctx.artifacts.upload("request.txt", ctx.attemptId);
      return ctx.attemptId;
    });
    const approval = await ctx.waitForEvent<{ reviewer: string }>("approved", { timeout: "1d" });
    const child = await ctx.run(double, { value });
    const start = await ctx.step("before-sleep", async () => Date.now());
    await ctx.sleep("1s");
    return {
      firstAttempt,
      lastAttempt: ctx.attemptId,
      reviewer: approval.reviewer,
      child,
      elapsed: Date.now() - start,
    };
  },
});

export const inbox = workflow({
  id: "workflow.inbox",
  ...serial,
  async run(_input: unknown, ctx) {
    // A deadline that has already elapsed must not offset the replay history.
    await ctx.sleepUntil(new Date(0));
    await ctx.waitForEvent("open");
    const first = await ctx.waitForEvent<string>("review");
    const second = await ctx.waitForEvent<string>("review");
    return [first, second];
  },
});

export const publication = workflow({
  id: "workflow.publication",
  ...serial,
  async run(_input: unknown, ctx) {
    const first = await ctx.waitForApproval("publish", { timeout: "24h" });
    const second = await ctx.waitForApproval("publish", { timeout: "24h" });
    return { first, second };
  },
});

export const nested = workflow({
  id: "workflow.nested",
  ...serial,
  async run(_input: unknown, ctx) {
    const reviews = await ctx.run(inbox, {});
    const note = await ctx.waitForEvent<string>("review");
    return { reviews, note };
  },
});

export const deadline = workflow({
  id: "workflow.deadline",
  ...serial,
  async run({ retryApproval }: { retryApproval?: boolean }, ctx) {
    try {
      return await ctx.waitForEvent("approval", { timeout: "1s" });
    } catch (error) {
      if (!retryApproval || !(error instanceof WorkflowEventTimeoutError)) throw error;
      return ctx.waitForApproval(error.eventName);
    }
  },
});

export const timer = workflow({
  id: "workflow.timer",
  ...serial,
  retry: { maxAttempts: 2, initialDelayMs: 200, randomize: false },
  async run({ until }: { until: number }, ctx) {
    await ctx.sleepUntil(new Date(until));
    const first = await ctx.step("first-awake", async () => ctx.attemptId);
    if (first === ctx.attemptId) throw new Error("planned failure after resume");
    return { first, last: ctx.attemptId, finished: Date.now() };
  },
});
