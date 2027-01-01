import assert from "node:assert/strict"
import { generateKeyPairSync, sign, verify } from "node:crypto"
import { test } from "node:test"
import { createTasksClient, type TaskContext } from "@flaretask/sdk"
import { enqueueWelcome, paymentRoute, reportRoute } from "./server.js"
import { daily, draft, reviewDraft, syncDay, welcome } from "./workers/recipes.js"

// Exercise the actual SDK request/response code against an in-memory endpoint.
function fixture() {
  const requests: Array<{ taskId: string, idempotencyKey: string, input: Record<string, unknown> }> = []
  const runs = new Map<string, string>()
  let failOnce = true
  const client = createTasksClient({
    apiKey: "local-placeholder", apiUrl: "https://test.invalid",
    async fetchImpl(url, init) {
      assert.equal(url, "https://test.invalid/v1/runs")
      const request = JSON.parse(String(init?.body))
      requests.push(request)
      if (request.input.recipientId === "retry" && failOnce) {
        failOnce = false
        return new Response(null, { status: 503 })
      }
      const previous = runs.get(request.idempotencyKey)
      const runId = previous ?? "run_s0_" + String(runs.size + 1).padStart(12, "0")
      runs.set(request.idempotencyKey, runId)
      return Response.json({ runId, status: "queued", releaseId: "local", deduplicated: !!previous }, { status: 202 })
    },
  })
  return { client, requests, runs }
}

const post = (body: string, headers?: HeadersInit) => ({
  req: { raw: new Request("https://test.invalid", { method: "POST", body, headers }) },
})

test("the report route checks access and input before submitting under the authorized account", async () => {
  const { client, requests } = fixture()
  const submit = reportRoute(client, async () => "a1")
  assert.equal((await reportRoute(client, async () => null)(post("{}"))).status, 401)
  assert.equal((await submit(post("bad JSON"))).status, 400)
  const response = await submit(post(JSON.stringify({ accountId: "other", requestId: "r1", rows: [4, 5] })))
  assert.equal(response.status, 202)
  assert.equal(requests.length, 1)
  assert.deepEqual(requests[0]?.input, { accountId: "a1", rows: [4, 5] })
  assert.equal(requests[0]?.idempotencyKey, "report:a1:r1")
})

test("only a provider-verified payment can enqueue and a redelivery uses the same key", async () => {
  const { client, requests, runs } = fixture()
  // A fictional provider signs the raw body with an ephemeral key for this test.
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  const signed = ' { "event": "paid", "accountId": "a1", "eventId": "ev1", "paymentId": "p1" } '
  const headers = { "x-test-signature": sign(null, Buffer.from(signed), privateKey).toString("base64") }
  const route = paymentRoute(client, async (bytes, headers) => {
    const signature = headers.get("x-test-signature")
    if (!signature || !verify(null, bytes, publicKey, Buffer.from(signature, "base64"))) return null
    const data = JSON.parse(new TextDecoder().decode(bytes))
    return data.event === "paid" ? data : null
  })
  assert.equal((await route(post(signed))).status, 400)
  assert.equal((await route(post(signed.trim(), headers))).status, 400)
  assert.equal(requests.length, 0)
  const original = await route(post(signed, headers))
  assert.equal(original.status, 202)
  assert.deepEqual(await (await route(post(signed, headers))).json(), await original.json())
  assert.equal(requests[0]?.taskId, "payments.receipt")
  assert.deepEqual(requests[0]?.input, { accountId: "a1", eventId: "ev1", paymentId: "p1" })
  assert.equal(runs.size, 1)
})

test("a partial batch retry preserves the accepted runs", async () => {
  const { client, requests, runs } = fixture()
  const batch = await enqueueWelcome(client, "campaign1", ["a", "retry", "a", "b"])
  assert.deepEqual(batch.failed, ["retry"])
  assert.equal(requests.length, 3)
  const again = await enqueueWelcome(client, "campaign1", ["a", ...batch.failed])
  assert.equal(again.accepted.a, batch.accepted.a)
  assert.deepEqual(again.failed, [])
  assert.equal(runs.size, 3)
  assert.equal(welcome.queue?.concurrencyLimit, 4)
})

test("the scheduled sync uses the previous UTC day and an idempotent upsert", async () => {
  const rows = ["2026-12-31T00:00:00Z", "2027-01-01T00:00:00Z"].map((updatedAt, i) =>
    ({ updatedAt, id: String(i), quantity: 12 }))
  const saved = new Map()
  for (let i = 0; i < 2; i++) {
    const result = await syncDay("2027-01-01T00:05:00Z", rows, async row => { saved.set(row.id, row) })
    assert.deepEqual(result, { day: "2026-12-31", processed: 1 })
  }
  assert.deepEqual([...saved.values()], [rows[0]])
  assert.equal(daily.schedule.timezone, "UTC")
})

test("the AI draft is reviewable before the decision and only approvals produce a final copy", async () => {
  assert.equal(draft.workflow, true)
  for (const approve of [false, true]) {
    const files = new Map<string, string>()
    const step: TaskContext["step"] = { run: (_key, fn) => fn() }
    const result = await reviewDraft({ articleId: "a1", topic: "Queues", revision: 3 }, {
      step,
      artifacts: { async upload(name, data) {
        files.set(name, String(data))
        return { id: name, r2Key: name, contentType: "text/plain", sizeBytes: String(data).length, sha256: "fake" }
      } },
      async waitForApproval(name) {
        assert.equal(name, "publish")
        assert.equal(files.get("draft.txt"), "Draft: Queues")
        assert.equal(files.has("approved.json"), false)
        return approve
      },
    }, async topic => "Draft: " + topic)
    assert.equal(result.approved, approve)
    assert.equal(files.has("approved.json"), approve)
    if (approve) assert.equal(JSON.parse(files.get("approved.json")!).text, files.get("draft.txt"))
  }
})
