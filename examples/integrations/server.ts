import { TaskApiError, type TasksClient } from "@flaretask/sdk"
import { messageKey, receipt, summary, welcome, type Payment } from "./workers/recipes.js"

type Context = { req: { raw: Request } }
type Client = Pick<TasksClient, "trigger">
type Verify = (body: Uint8Array, headers: Headers) => Promise<Payment | null>
const valid = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(value)

async function accept(submit: () => Promise<{ id: string }>) {
  try {
    const run = await submit()
    return Response.json({ runId: run.id }, { status: 202 })
  } catch (error) {
    // Do not expose the API response body or credentials to the caller.
    return new Response(null, { status: error instanceof TaskApiError && error.status === 409 ? 409 : 503 })
  }
}

// Mount with app.post("/reports", reportRoute(client, authorize)).
export function reportRoute(client: Client, authorize: (request: Request) => Promise<string | null>) {
  return async ({ req: { raw } }: Context) => {
    const accountId = await authorize(raw)
    if (!valid(accountId)) return new Response(null, { status: 401 })
    const payload: unknown = await raw.json().catch(() => null)
    if (!payload || typeof payload !== "object" || !("requestId" in payload) || !("rows" in payload))
      return new Response(null, { status: 400 })
    const { requestId, rows } = payload
    if (!valid(requestId) || !Array.isArray(rows) || !rows.length || rows.length > 500 || !rows.every(Number.isFinite))
      return new Response(null, { status: 400 })
    return accept(() => client.trigger<typeof summary>(summary.id, { accountId, rows }, {
      idempotencyKey: "report:" + accountId + ":" + requestId,
    }))
  }
}

// The provider adapter authenticates the raw bytes and selects paid events before returning IDs.
export function paymentRoute(client: Client, verify: Verify) {
  return async ({ req: { raw } }: Context) => {
    const payment = await verify(new Uint8Array(await raw.arrayBuffer()), raw.headers)
    if (!payment) return new Response(null, { status: 400 })
    const { accountId, eventId, paymentId } = payment
    if (![accountId, eventId, paymentId].every(valid)) return new Response(null, { status: 400 })
    return accept(() => client.trigger<typeof receipt>(receipt.id, { accountId, eventId, paymentId }, {
      idempotencyKey: "payment:" + accountId + ":" + eventId,
    }))
  }
}

export async function enqueueWelcome(client: Client, campaignId: string, recipientIds: string[]) {
  if (!valid(campaignId) || !recipientIds.every(valid)) throw new TypeError("Expected compact opaque IDs")
  const recipients = [...new Set(recipientIds)]
  const accepted: Record<string, string> = Object.create(null)
  const failed: string[] = []
  // Bound concurrent API requests independently of the worker queue limit.
  for (let i = 0; i < recipients.length; i += 8) {
    const group = recipients.slice(i, i + 8)
    const results = await Promise.allSettled(group.map(recipientId => {
      const input = { campaignId, recipientId }
      return client.trigger<typeof welcome>(welcome.id, input, { idempotencyKey: messageKey(input) })
    }))
    results.forEach((result, j) => {
      const id = group[j]!
      if (result.status === "fulfilled") accepted[id] = result.value.id
      else failed.push(id)
    })
  }
  return { accepted, failed }
}
