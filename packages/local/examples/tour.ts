import { queue, schedules, task, workflow } from "@flaretask/sdk"

export const hello = task({
  id: "tour.hello",
  async run({ name }: { name: string }, ctx) {
    ctx.logger.info("Hello from a task", { name })
    return { message: "Hello, " + name + "!" }
  },
})

// Each run is independent. Watch at most four jobs from this queue execute together.
export const thumbnail = task({
  id: "tour.thumbnail",
  queue: queue({ name: "thumbnails", concurrencyLimit: 4 }),
  async run({ width, height }: { width: number, height: number }, ctx) {
    ctx.logger.info("Calculating thumbnail dimensions", { width, height })
    await new Promise(resolve => setTimeout(resolve, 350))
    return { width: 320, height: Math.round(320 * height / width) }
  },
})

export const retry = task({
  id: "tour.retry",
  retry: { maxAttempts: 2, initialDelayMs: 500, randomize: false },
  async run(_, ctx) {
    if (ctx.attemptNumber === 1) throw new Error("Simulated transient failure")
    return { recoveredOnAttempt: ctx.attemptNumber }
  },
})

export const review = workflow({
  id: "tour.review",
  async run({ title }: { title: string }, ctx) {
    const draft = await ctx.step("prepare", () => title.trim())
    const approved = await ctx.waitForApproval("publish", { timeout: "10m" })
    return { draft, approved }
  },
})

export const longJob = task({
  id: "tour.long",
  async run(_, ctx) {
    ctx.logger.info("Waiting for cancellation")
    await new Promise(resolve => setTimeout(resolve, 60_000))
    return { finished: true }
  },
})

// Schedules take effect on the default release. The tour invokes this handler directly.
export const daily = schedules.task({
  id: "tour.daily",
  cron: { pattern: "0 9 * * *", timezone: "UTC" },
  async run({ scheduledAt, timezone }) {
    return { report: "Daily summary", scheduledAt, timezone }
  },
})
