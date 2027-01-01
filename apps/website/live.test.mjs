// Opt-in post-deploy smoke test. Three real tasks, no request interception or fixtures.
import assert from "node:assert/strict"
import { randomInt } from "node:crypto"
import { existsSync } from "node:fs"
import { chromium } from "playwright-core"

if (process.argv[2] !== "--live") throw Error("Use --live to consume three runs on flaretask.dev.")
const executablePath = [process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"]
  .find(file => file && existsSync(file))
const browser = await chromium.launch({ executablePath })
const origin = "https://flaretask.dev"
const endpoint = origin + "/api/playground/runs"
try {
  const page = await browser.newPage({ viewport: { width: 1366, height: 880 } })
  let posts = 0
  const ids = new Set()
  page.on("request", request => {
    if (request.url() === endpoint && request.method() === "POST") posts++
  })
  const run = async (task, check) => {
    await page.locator('[data-task="' + task + '"]').click()
    const submitted = page.waitForResponse(r => r.url() === endpoint && r.request().method() === "POST")
    const finished = page.waitForResponse(async r => r.url().startsWith(endpoint + "/") &&
      r.ok() && ["succeeded", "failed", "cancelled"].includes((await r.json()).status), { timeout: 155_000 })
    // Attach a rejection handler even if a failed submit stops the test early.
    finished.catch(() => {})
    await page.locator("#run").click()
    const response = await submitted
    assert.equal(response.status(), 202, task + " submission failed. Check the shared quota.")
    const ticket = await response.json()
    const id = ticket.runId
    assert.match(id, /^run_s\d+_[a-z0-9]{12,32}$/)
    assert.ok(!ids.has(id))
    ids.add(id)
    const read = await finished
    assert.equal(read.url(), endpoint + "/" + id)
    const result = await read.json()
    assert.equal(result.runId, id)
    assert.equal(result.status, "succeeded")
    assert.ok(result.finishedAtMs >= result.createdAtMs)
    assert.ok(result.logs.length > 0)
    await page.locator('[data-status="succeeded"]').waitFor()
    assert.equal(await page.locator("[data-run-id]").textContent(), id)
    assert.deepEqual(JSON.parse(await page.locator("[data-output]").textContent()), result.output)
    assert.equal(await page.locator("[data-logs]").textContent(), result.logs.join("\n"))
    assert.equal(Number(await page.locator("[data-attempts]").textContent()), result.attemptCount)
    assert.ok(!(await page.content()).includes(ticket.token))
    check(result, ticket)
    console.log(task, id, result.status, result.attemptCount, "attempt(s)", result.finishedAtMs - result.createdAtMs, "ms")
  }

  await page.goto(origin)
  await page.locator('main a[href="#playground"]').first().click()
  assert.equal(posts, 0)
  const numbers = [randomInt(1, 100), randomInt(101, 200), randomInt(-100, -1)]
  await page.locator("#task-rows").fill(numbers.join(", "))
  await run("report.summary", result => {
    assert.deepEqual(result.output, { count: 3, mean: (numbers.reduce((a, b) => a + b) / 3).toFixed(2) })
  })
  await page.locator('[data-task="daily.digest"]').click()
  await page.locator('.task-delay label').filter({ hasText: /^3s$/ }).click()
  await run("daily.digest", (result, ticket) => {
    assert.equal(ticket.status, "scheduled")
    assert.ok(result.scheduledForMs >= result.createdAtMs + 2700)
    assert.ok(result.finishedAtMs >= result.scheduledForMs)
    assert.equal(result.output.total, 42)
  })

  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(origin + "/zh/examples#playground")
  await run("catalog.sync", result => {
    assert.equal(result.attemptCount, 2)
    assert.equal(result.output.synced, 3)
    assert.ok(result.logs.some(line => line.includes("Busy")))
  })
  assert.equal(posts, 3)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
} finally {
  await browser.close()
}
