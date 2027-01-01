import { queue, schedules, task, workflow, type TaskContext, type WorkflowContext } from "@flaretask/sdk"

export const summary = task({
  id: "reports.summary",
  async run({ rows }: { accountId: string, rows: number[] }) {
    return { count: rows.length, total: rows.reduce((sum, row) => sum + row, 0) }
  },
})

export type Payment = { accountId: string, eventId: string, paymentId: string }
export const receipt = task({
  id: "payments.receipt",
  async run({ accountId, eventId, paymentId }: Payment, ctx) {
    // A receipt for a verified notification. This task never moves money.
    const file = await ctx.artifacts.upload("receipt.json", JSON.stringify({ accountId, eventId, paymentId }),
      { contentType: "application/json" })
    return { artifactId: file.id }
  },
})

export type Message = { campaignId: string, recipientId: string }
export const messageKey = ({ campaignId, recipientId }: Message) =>
  "email:" + JSON.stringify([campaignId, recipientId])

export const welcome = task({
  id: "email.welcome",
  queue: queue({ name: "outbound-email", concurrencyLimit: 4 }),
  async run(input: Message) {
    // Local outbox preview. A real mail adapter must also honor the same key on retries.
    return { deliveryKey: messageKey(input), subject: "Welcome!", sent: false }
  },
})

type Row = { id: string, updatedAt: string, quantity: number }
export async function syncDay(scheduledAt: string, source: Row[], upsert: (row: Row) => Promise<void>) {
  const end = new Date(scheduledAt)
  end.setUTCHours(0, 0, 0, 0)
  const start = end.getTime() - 86_400_000
  const rows = source.filter(row => {
    const time = Date.parse(row.updatedAt)
    return time >= start && time < end.getTime()
  })
  for (const row of rows) await upsert(row)
  return { day: new Date(start).toISOString().slice(0, 10), processed: rows.length }
}

export const daily = schedules.task({
  id: "inventory.daily",
  cron: { pattern: "5 0 * * *", timezone: "UTC" },
  queue: queue({ name: "inventory", concurrencyLimit: 1 }),
  async run({ scheduledAt }) {
    const row = { id: "sku-1", updatedAt: new Date(Date.parse(scheduledAt) - 86_400_000).toISOString(), quantity: 8 }
    const preview = new Map<string, Row>()
    const result = await syncDay(scheduledAt, [row], async item => { preview.set(item.id, item) })
    return { ...result, preview: [...preview.values()] }
  },
})

type Draft = { articleId: string, revision: number, topic: string }
type Review = Pick<TaskContext, "step" | "artifacts"> & Pick<WorkflowContext, "waitForApproval">

export async function reviewDraft(input: Draft, ctx: Review, generate: (topic: string) => Promise<string>) {
  // Show reviewers the exact checkpointed text, even if generation is nondeterministic.
  const text = await ctx.step.run("draft", () => generate(input.topic))
  const draft = await ctx.step.run("preview", () => ctx.artifacts.upload("draft.txt", text))
  const approved = await ctx.waitForApproval("publish", { timeout: "24h" })
  if (!approved) return { approved, draftId: draft.id }
  const ready = await ctx.step.run("approved-copy", () =>
    ctx.artifacts.upload("approved.json", JSON.stringify({ articleId: input.articleId, revision: input.revision, text }),
      { contentType: "application/json" }))
  return { approved, draftId: draft.id, approvedId: ready.id }
}

export const draft = workflow({
  id: "editorial.draft",
  async run(input: Draft, ctx) {
    return reviewDraft(input, ctx, async topic => "Local example draft about " + topic.trim())
  },
})
