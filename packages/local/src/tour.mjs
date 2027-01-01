import { setTimeout as delay } from "node:timers/promises"
import { randomUUID } from "node:crypto"
import { createInterface } from "node:readline/promises"

export function session({ origin, key }) {
  async function request(path, data) {
    const response = await fetch(origin + "/v1/runs" + path, {
      method: data === undefined ? "GET" : "POST", redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: { authorization: "Bearer " + key, "content-type": "application/json" },
      body: data === undefined ? undefined : JSON.stringify(data),
    })
    if (!response.ok) throw new Error("Local API " + response.status + " " + (await response.text()).slice(0, 300))
    return response.json()
  }
  async function until(id, goal = "succeeded") {
    const start = Date.now()
    let run
    do {
      run = await request("/" + encodeURIComponent(id))
      if (run.status === goal) return run
      if (["failed", "cancelled", "succeeded"].includes(run.status)) {
        throw new Error([run.taskId, run.status, run.error?.code, run.error?.message].filter(Boolean).join(" "))
      }
      await delay(200)
    } while (Date.now() - start < 75_000)
    throw new Error("Timed out waiting for " + id + " (" + run.status + "). Check the Dashboard.")
  }
  async function tour(releaseId, count, interactive) {
    const trigger = (taskId, input = {}) => request("", { taskId: "tour." + taskId, input, preferredReleaseId: releaseId, releaseMode: "strict" })
    const complete = async (task, data) => (await until((await trigger(task, data)).runId)).output?.json
    console.log("1/5  " + (await complete("hello", { name: "FlareTask" })).message)
    console.log("2/5  Dispatching " + count + " thumbnail calculations. Queue concurrency limit = 4.")
    let completed = 0
    for (let start = 0; start < count; start += 100) {
      const batch = Array.from({ length: Math.min(100, count - start) }, (_, i) => i + start)
      const ids = []
      for (let i = 0; i < batch.length; i += 8) {
        const jobs = await Promise.all(batch.slice(i, i + 8).map(n => trigger("thumbnail", { width: 800 + n, height: 600 })))
        ids.push(...jobs.map(job => job.runId))
      }
      for (let i = 0; i < ids.length; i += 4) {
        const runs = await Promise.all(ids.slice(i, i + 4).map(id => until(id)))
        if (!runs.every(r => r.output.json.width === 320)) throw new Error("Unexpected thumbnail result")
        completed += runs.length
      }
      console.log("     " + completed + "/" + count + " finished")
    }
    const result = await complete("retry")
    if (result.recoveredOnAttempt !== 2) throw new Error("Retry did not recover on the second attempt")
    console.log("3/5  Recovered on attempt 2. The first failure was intentional.")
    const daily = await complete("daily", { scheduledAt: new Date().toISOString(), timezone: "UTC" })
    console.log("4/5  " + daily.report + " (manual invocation of the 09:00 UTC handler)")
    const slow = await trigger("long")
    await until(slow.runId, "running")
    await request("/" + slow.runId + "/cancel", {})
    await until(slow.runId, "cancelled")
    console.log("     Cancelled a running job.")
    const review = await trigger("review", { title: "January report" })
    const waiting = await until(review.runId, "waiting")
    console.log("5/5  Approval paused. The scheduler saved the step and released the execution slot.")
    let approve = true
    if (interactive) {
      const rl = createInterface({ input: process.stdin, output: process.stdout })
      const controller = new AbortController()
      const { signal } = controller
      const path = "/" + review.runId
      // A reviewer may use the Dashboard while the terminal is waiting.
      async function watchDecision() {
        while (!signal.aborted) {
          await delay(750, undefined, { signal })
          if ((await request(path)).status !== "waiting") return null
        }
      }
      try {
        console.log("     Decide in the Dashboard (" + review.runId + ") or answer below.")
        const answer = await Promise.race([
          rl.question("     Publish this local draft? [y/N] ", { signal }), watchDecision(),
        ])
        approve = answer === null ? null : /^y(es)?$/i.test(answer.trim())
      } finally {
        controller.abort()
        rl.close()
      }
    } else console.log("     Non-interactive tour. Sending a sample approval.")
    if (approve !== null) {
      const event = await request("/" + review.runId + "/events", {
        name: "publish", waitKey: waiting.waitingFor.key, data: approve, idempotencyKey: randomUUID(),
      })
      if (!event.accepted) approve = null
    }
    const decision = (await until(review.runId)).output.json
    if (typeof decision.approved !== "boolean" || (approve !== null && decision.approved !== approve)) throw new Error("Approval did not match the submitted decision")
    console.log("     Workflow resumed. " + JSON.stringify(decision))
  }
  return { until, tour }
}
