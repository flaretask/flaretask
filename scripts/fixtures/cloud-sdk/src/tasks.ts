import { AbortTaskRunError, logger, queue, schedules, schemaTask, task, wait } from "@flaretask/sdk";
import { z } from "zod";

const input = z.object({ value: z.number().int().default(21) });
const hasProbeSecret = () => Boolean(process.env.SDK_PROBE_SECRET);

// The middle task runs on the agent, so this chain needs just two cloud slots.
export const leaf = schemaTask({
  id: "sdk.leaf",
  pool: "cloudflare",
  queue: queue({ name: "sdk-leaf", concurrencyLimit: 1 }),
  schema: input,
  async run({ value }, ctx) {
    return { leafId: ctx.runId, leafSecret: hasProbeSecret(), doubled: value * 2 };
  },
});

export const middle = schemaTask({
  id: "sdk.middle",
  pool: "self-hosted:cloud-pool-1",
  queue: queue({ name: "sdk-middle", concurrencyLimit: 1 }),
  schema: input,
  retry: { maxAttempts: 1 },
  async run(payload, ctx) {
    const result = await leaf.triggerAndWait(payload, { maxWaitMs: 45_000 });
    if (!result.ok) throw new Error(result.error.message);
    return { middleId: ctx.runId, middleSecret: hasProbeSecret(), ...result.output };
  },
});

export const root = schemaTask({
  id: "sdk.root",
  pool: "cloudflare",
  queue: queue({ name: "sdk-root", concurrencyLimit: 1 }),
  schema: input,
  retry: { maxAttempts: 1 },
  async run(payload, ctx) {
    const result = await middle.triggerAndWait(payload, { maxWaitMs: 65_000 });
    if (!result.ok) throw new Error(result.error.message);
    return { rootId: ctx.runId, rootSecret: hasProbeSecret(), ...result.output };
  },
});

export const serial = schemaTask({
  id: "sdk.serial",
  queue: queue({ name: "sdk-serial", concurrencyLimit: 1 }),
  schema: z.object({ waitMs: z.number().int().min(0).max(10_000).default(2_000) }),
  async run({ waitMs }) {
    const startMs = Date.now();
    await wait.for({ ms: waitMs });
    return { startMs, endMs: Date.now() };
  },
});

export const heartbeat = task({
  id: "sdk.heartbeat",
  leaseDurationSec: 15,
  retry: { maxAttempts: 1, disconnectGraceSec: 0 },
  async run(_, ctx) {
    const startMs = Date.now();
    await wait.for({ seconds: 24 });
    return { startMs, endMs: Date.now(), attemptNumber: ctx.attemptNumber };
  },
});

export const abort = task({
  id: "sdk.abort",
  retry: { maxAttempts: 3 },
  onStartAttempt: () => logger.info("sdk-probe-start"),
  onFailure: () => logger.error("sdk-probe-failure"),
  async run() {
    throw new AbortTaskRunError("sdk-probe-abort");
  },
});

export const cron = schedules.task({
  id: "sdk.cron",
  cron: { pattern: "17 3 * * *", timezone: "Asia/Shanghai" },
  async run({ scheduledAt, timezone }) {
    return { scheduledAt, timezone };
  },
});
