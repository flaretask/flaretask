// node scripts/capture-dashboard.mjs
// Two real console views, side by side so the open drawer doesn't dim the run list.
// Every request is fulfilled in memory. No API key, server or network is needed.
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { chromium } from "playwright-core"
import { tsImport } from "tsx/esm/api"

const { renderConsoleHtml } = await tsImport("../apps/control-plane/src/lib/console-html.ts", import.meta.url)
const executablePath = [
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome", "/usr/bin/chromium", chromium.executablePath(),
].find(file => file && existsSync(file))
if (!executablePath) throw new Error("Point CHROME_PATH at a local Chrome or Chromium executable.")

const assets = new URL("../docs/assets/", import.meta.url)
const scratch = new URL("../.local-data/launch-prep/dashboard/", import.meta.url)
await Promise.all([mkdir(assets, { recursive: true }), mkdir(scratch, { recursive: true })])
process.env.TMP = process.env.TEMP = process.env.TMPDIR = fileURLToPath(scratch)

const origin = "http://127.0.0.1:43210"
const current = Date.parse("2026-06-18T09:42:36Z")
const projectId = "studio"
const environment = "staging"
const runs = [
  ["report.publish",     "waiting",    "c8h2p6gs8nk0",   5, "reports"],
  ["website.screenshot", "running",    "5zn26mvq7tbs",  12, "screenshots", "self-hosted:screenshots"],
  ["report.summary",     "succeeded",  "n6j0sk5tzx47",  22, "reports"],
  ["digest.weekly",      "scheduled",  "w52nyku0rg6p",  34, "email"],
  ["invoice.generate",   "succeeded",  "m35qtt9v83rz",  61, "billing"],
  ["catalog.sync",       "failed",     "e8ngm27f3zpy", 176, "imports"],
  ["image.optimize",     "succeeded",  "q3s6ax17n2ve", 203, "media", "self-hosted:web"],
].map(([task_id, status, id, seconds, queue_name, pool = "cloudflare"]) => ({
  task_id, status, pool, queue_name, run_id: "run_s0_" + id,
  project_id: projectId, environment, release_id: "rel_4gf7kx3m2n",
  created_at_ms: current - seconds * 1000,
  attempt_count: status === "failed" ? 3 : status === "scheduled" ? 0 : 1,
  error_code: status === "failed" ? "IMPORT_TIMEOUT" : null,
}))
const selected = runs[0]
const details = {
  projectId, environment, runId: selected.run_id, taskId: selected.task_id,
  releaseId: selected.release_id, status: selected.status, pool: selected.pool,
  queueName: selected.queue_name, attemptCount: 1, maxAttempts: 3,
  createdAtMs: selected.created_at_ms, updatedAtMs: current - 4000,
  workflow: true, waitingFor: { kind: "event", name: "publish", key: "0:event", approval: true },
  waitDeadlineMs: current + 3600000, tags: ["weekly", "editorial"],
  diagnostics: { attempts: [{ number: 1, status: "suspended", startedAtMs: selected.created_at_ms }] },
}

const left = 1020, right = 570, height = 1048
const browser = await chromium.launch({
  headless: true, chromiumSandbox: true, executablePath,
  args: ["--disable-background-networking", "--disable-sync", "--no-first-run"],
})
try {
  const page = await browser.newPage({
    viewport: { width: left + right, height }, deviceScaleFactor: 2,
    offline: true, locale: "en-US", timezoneId: "UTC", reducedMotion: "reduce", serviceWorkers: "block",
  })
  const errors = []
  page.setDefaultTimeout(5000)
  page.on("pageerror", error => errors.push(error.message))
  await page.clock.setFixedTime(new Date(current))
  await page.route("**/*", route => {
    const request = route.request()
    const url = new URL(request.url())
    if (request.method() === "GET" && url.origin === origin) {
      if (url.pathname === "/console") return route.fulfill({ contentType: "text/html", body: renderConsoleHtml() })
      if (url.pathname === "/v1/runs") return route.fulfill({ json: { projectId, environment, runs, nextCursor: null } })
      if (url.pathname === "/v1/runs/" + selected.run_id) return route.fulfill({ json: details })
    }
    errors.push("Unexpected request from the console")
    return route.abort()
  })
  await page.setContent(`<!doctype html><style>
    body{margin:0;display:flex}iframe{height:100vh;border:0}
    </style><iframe width="${left}" src="${origin}/console"></iframe>
    <iframe width="${right}" src="${origin}/console?runId=${selected.run_id}"></iframe>`)
  const panels = [0, 1].map(i => page.frameLocator("iframe").nth(i))
  for (const panel of panels) {
    await panel.locator("#apiKey").fill("offline-screenshot")
    await panel.locator("#connect").click()
    await panel.locator("#runsBody").waitFor()
  }
  const [list, drawer] = panels
  await drawer.locator(".review").waitFor()
  await list.locator(".run").first().hover()
  assert.equal(await list.locator("#runsBody .run").count(), runs.length)
  assert.equal(await drawer.locator("#summary h3").textContent(), selected.task_id)
  for (const panel of panels) {
    assert.equal(await panel.locator("html").getAttribute("lang"), "en")
    assert.doesNotMatch(await panel.locator("body").innerText(), /offline-screenshot|Bearer |https?:\/\/|[a-z]:\\/i)
  }
  assert.deepEqual(errors, [])
  await page.screenshot({ path: fileURLToPath(new URL("dashboard.png", assets)), animations: "disabled" })
} finally {
  await browser.close()
}
