// Only the three examples in examples/playground are public. The website has no
// project key. This separate Worker has a service binding to one control plane.
const path = "/api/playground/runs"
const runId = /^run_s\d+_[a-z0-9]{12,32}$/
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i
const tasks = new Set(["report.summary", "daily.digest", "catalog.sync"])
const terminal = new Set(["succeeded", "failed", "cancelled"])
const statuses = new Set(["waiting_release", "scheduled", "queued", "leased", "running", "waiting", "retry_wait", "cancelling", ...terminal])
const minute = 60_000
const day = 1440 * minute
const submissionLimits = [
  { window: minute, cap: 6, personal: true },
  { window: minute, cap: 12, personal: false },
  { window: 60 * minute, cap: 30, personal: true },
  { window: day, cap: 3_000, personal: false },
]
const readTTL = 10 * minute
const maxBody = 1024
const encode = value => new TextEncoder().encode(value)
const json = (body, status = 200, headers = {}) => Response.json(body, {
  status, headers: { "cache-control": "private, no-store", "x-content-type-options": "nosniff", ...headers },
})
const fail = (status, error) => json({ error }, status)
const limited = seconds => json({ error: "RATE_LIMITED" }, 429, { "retry-after": String(seconds) })
const unavailable = () => fail(503, "PLAYGROUND_UNAVAILABLE")
const notFound = () => fail(404, "RUN_NOT_FOUND")

// Bound the actual stream too. Content-Length can be absent on a streamed POST.
async function readInput(request) {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return fail(415, "JSON_REQUIRED")
  }
  if (Number(request.headers.get("content-length")) > maxBody) return fail(413, "INPUT_TOO_LARGE")
  if (!request.body) return fail(400, "INVALID_INPUT")
  const reader = request.body.getReader()
  const buffer = new Uint8Array(maxBody)
  let size = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (size + value.byteLength > maxBody) {
        reader.cancel().catch(() => {})
        return fail(413, "INPUT_TOO_LARGE")
      }
      buffer.set(value, size)
      size += value.byteLength
    }
    const body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size)))
    const { task, rows, requestId, delaySec } = body
    const summary = task === "report.summary"
    const delayed = task === "daily.digest"
    if ((delaySec !== undefined && (!delayed || ![3, 5, 10].includes(delaySec))) ||
        !tasks.has(task) || typeof requestId !== "string" || !uuid.test(requestId) ||
        Object.keys(body).length !== (summary || delaySec !== undefined ? 3 : 2) ||
        (summary && (!Array.isArray(rows) || rows.length < 1 || rows.length > 20 ||
          !rows.every(v => Number.isFinite(v) && Math.abs(v) <= 1e6)))) return fail(400, "INVALID_INPUT")
    return { task, requestId, rows, delaySec: delayed ? (delaySec ?? 5) : undefined }
  } catch {
    return fail(400, "INVALID_INPUT")
  } finally {
    reader.releaseLock()
  }
}

async function hash(value) {
  const bytes = await crypto.subtle.digest("SHA-256", encode(value))
  return Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2, "0")).join("")
}

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url)
      const create = url.pathname === path
      const id = url.pathname.slice(path.length + 1)
      if (url.origin !== env.SITE_ORIGIN || url.search || (!create &&
          (!url.pathname.startsWith(path + "/") || !runId.test(id)))) return notFound()
      if (request.method !== (create ? "POST" : "GET")) return fail(405, "METHOD_NOT_ALLOWED")
      if (env.PUBLIC_RUNS !== "enabled" || !env.PLAYGROUND_KEY || !env.TASKS ||
          !env.PLAYGROUND || !env.RELEASE_ID) return unavailable()
      const origin = request.headers.get("origin")
      const site = request.headers.get("sec-fetch-site")
      if (((origin || create) && origin !== url.origin) || (site && site !== "same-origin")) {
        return fail(403, "SAME_ORIGIN_ONLY")
      }
      const ip = request.headers.get("cf-connecting-ip")
      if (!ip) return fail(403, "MISSING_CLIENT")
      if (env.EDGE_LIMIT && !(await env.EDGE_LIMIT.limit({ key: ip })).success) return limited(60)
      let input
      if (create) {
        const body = await readInput(request)
        if (body instanceof Response) return body
        // Keep network addresses out of durable storage, logs and task inputs.
        const client = await hash(env.PLAYGROUND_KEY + "/client/" + ip)
        input = { ...body, client }
      } else {
        const auth = request.headers.get("authorization")
        if (!/^Bearer [a-f0-9]{64}$/.test(auth ?? "")) return notFound()
        input = { id, token: auth.slice(7) }
      }
      const guard = env.PLAYGROUND.get(env.PLAYGROUND.idFromName("website"))
      return await guard.fetch("https://playground.internal/", { method: "POST", body: JSON.stringify(input) })
    } catch {
      return unavailable()
    }
  },
}

function outputFor(task, ref) {
  if (ref?.kind !== "inline" || !ref.json) return null
  const { count, mean, date, items, total, synced, attempts } = ref.json
  if (task === "report.summary" && Number.isInteger(count) && typeof mean === "string" &&
      /^-?\d{1,7}\.\d{2}$/.test(mean)) return { count, mean }
  if (task === "daily.digest" && typeof date === "string" && /^\d{4}-\d\d-\d\d$/.test(date) &&
      Number.isInteger(items) && Number.isFinite(total)) return { date, items, total }
  if (task === "catalog.sync" && Number.isInteger(synced) && Number.isInteger(attempts)) return { synced, attempts }
  return null
}

const logMessage = /^(?:Averaged \d{1,2} rows|Prepared digest for \d{4}-\d\d-\d\d UTC|Attempt 1 failed with Busy|Synced 3 items on retry)$/

// A single SQLite-backed object serializes admission across all edge locations.
// Every admission is reserved synchronously before the first outbound request.
export class Playground {
  constructor(ctx, env) {
    this.ctx = ctx
    this.env = env
    this.sql = ctx.storage.sql
    this.sql.exec(`CREATE TABLE IF NOT EXISTS tickets(
      request_key TEXT PRIMARY KEY, created INTEGER NOT NULL, client TEXT NOT NULL,
      fingerprint TEXT NOT NULL, task TEXT NOT NULL, run TEXT UNIQUE,
      token TEXT, access TEXT, initial TEXT, reads INTEGER DEFAULT 0, last_read INTEGER DEFAULT 0
    )`)
    this.sql.exec("CREATE INDEX IF NOT EXISTS tickets_created ON tickets(created)")
    this.sql.exec("CREATE INDEX IF NOT EXISTS tickets_client_created ON tickets(client, created)")
  }

  async fetch(request) {
    try {
      const message = await request.json()
      return await (message.id ? this.inspect(message) : this.submit(message))
    } catch {
      return fail(502, "TASK_SERVICE_ERROR")
    }
  }

  async alarm() {
    const now = Date.now()
    this.sql.exec("DELETE FROM tickets WHERE created <= ?", now - day)
    this.sql.exec("UPDATE tickets SET token = NULL, access = NULL WHERE created <= ? AND token IS NOT NULL", now - readTTL)
    const next = this.sql.exec("SELECT MIN(created + CASE WHEN token IS NULL THEN ? ELSE ? END) AS due FROM tickets", day, readTTL).one().due
    if (next !== null) await this.ctx.storage.setAlarm(Math.max(now + minute, next))
  }

  async api(route, key, payload) {
    const response = await this.env.TASKS.fetch("https://tasks.internal/v1/runs" + route, {
      method: payload ? "POST" : "GET", redirect: "error",
      headers: { "authorization": "Bearer " + key, "content-type": "application/json" },
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(12000),
    })
    if (!response.ok) throw new Error("Upstream rejected request")
    return response.json()
  }

  async submit({ task, rows, client, requestId, delaySec }) {
    const key = await hash(client + "/" + requestId)
    const fingerprint = await hash(key + JSON.stringify([task, rows, delaySec]))
    const now = Date.now()
    const previous = this.sql.exec("SELECT * FROM tickets WHERE request_key = ?", key).toArray()[0]
    if (previous) {
      if (previous.fingerprint !== fingerprint || !previous.run || now - previous.created >= readTTL) {
        return fail(409, "REQUEST_ALREADY_USED")
      }
      return json({ runId: previous.run, token: previous.token, status: previous.initial }, 202)
    }
    for (const { window, cap, personal } of submissionLimits) {
      // The cap-th newest reservation determines when a slot opens. Stop there
      // so short windows don't scan a full day of tickets on every submission.
      const cutoff = now - window
      const matches = personal
        ? this.sql.exec("SELECT created FROM tickets WHERE client = ? AND created > ? ORDER BY created DESC LIMIT 1 OFFSET ?", client, cutoff, cap - 1)
        : this.sql.exec("SELECT created FROM tickets WHERE created > ? ORDER BY created DESC LIMIT 1 OFFSET ?", cutoff, cap - 1)
      const [blocking] = matches.toArray()
      if (blocking) return limited(Math.ceil((blocking.created - cutoff) / 1000))
    }
    this.sql.exec("INSERT INTO tickets(request_key,created,client,fingerprint,task) VALUES(?,?,?,?,?)",
      key, now, client, fingerprint, task)
    const due = await this.ctx.storage.getAlarm()
    if (due === null || due > now + readTTL) await this.ctx.storage.setAlarm(now + readTTL)
    const input = task === "report.summary" ? { rows } : task === "daily.digest" ? { scheduledAt: new Date(now + delaySec * 1000).toISOString() } : {}
    const result = await this.api("", this.env.PLAYGROUND_KEY, {
      taskId: task, input, delaySec, preferredReleaseId: this.env.RELEASE_ID, releaseMode: "strict",
      idempotencyKey: "website-" + key, idempotencyKeyTtlSec: 86400, issuePublicReadToken: { ttlSec: 900 },
    })
    if (!runId.test(result.runId) || result.releaseId !== this.env.RELEASE_ID ||
        !statuses.has(result.status) || !result.publicAccessToken) throw new Error("Unexpected run")
    const token = (crypto.randomUUID() + crypto.randomUUID()).replaceAll("-", "")
    this.sql.exec("UPDATE tickets SET run=?, token=?, access=?, initial=? WHERE request_key=?",
      result.runId, token, result.publicAccessToken, result.status, key)
    return json({ runId: result.runId, status: result.status, token }, 202)
  }

  async inspect({ id, token }) {
    const now = Date.now()
    const row = this.sql.exec("SELECT * FROM tickets WHERE run=? AND token=? AND created>?", id, token, now - readTTL).toArray()[0]
    if (!row) return notFound()
    if (row.reads >= 100 || now - row.last_read < 1000) return limited(1)
    this.sql.exec("UPDATE tickets SET reads=reads+1, last_read=? WHERE run=?", now, id)
    const run = await this.api("/" + id, row.access)
    if (run.runId !== id || run.taskId !== row.task || run.releaseId !== this.env.RELEASE_ID ||
        !statuses.has(run.status) || !Number.isInteger(run.attemptCount) || !Number.isSafeInteger(run.createdAtMs)) {
      throw new Error("Unexpected run")
    }
    const result = { runId: id, status: run.status, attemptCount: run.attemptCount, createdAtMs: run.createdAtMs, logs: [] }
    if (Number.isSafeInteger(run.scheduledForMs)) result.scheduledForMs = run.scheduledForMs
    if (terminal.has(run.status)) {
      if (Number.isSafeInteger(run.updatedAtMs)) result.finishedAtMs = run.updatedAtMs
      if (run.status === "succeeded") {
        result.output = outputFor(row.task, run.output)
        if (!result.output) throw new Error("Unexpected output")
      } else result.error = "TASK_" + run.status.toUpperCase()
      // A missing log chunk must never turn a successful run into a failure.
      try {
        const logs = await this.api("/" + id + "/logs", row.access)
        if (logs.runId === id && Array.isArray(logs.entries)) {
          result.logs = logs.entries.filter(e => typeof e?.message === "string" && logMessage.test(e.message))
            .sort((a, b) => a.ts - b.ts).slice(0, 4).map(e => e.message)
        }
      } catch { /* The read-only result is still available. */ }
    }
    return json(result)
  }
}
