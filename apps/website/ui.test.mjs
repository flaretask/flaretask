// Exercise the static Worker locally. Usage: start npm run site:dev in a second terminal.
import { chromium } from "playwright-core"
import { slugs } from "./theme.mjs"
import assert from "node:assert/strict"
import fs from "node:fs"
const baseURL = "http://127.0.0.1:8790"
const browser = await chromium.launch(
  fs.existsSync("C:/Program Files/Google/Chrome/Application/chrome.exe") ? { channel: "chrome" } : {},
)
const errors = []

async function readTree(flow) {
  // Read an entire diagram in one frame so counters and progress cannot race.
  const { totals, branches, phase, animate, sending } = await flow.evaluate((el) => {
    const totals = ["sent", "queued", "active", "finished", "waiting"].map((name) =>
      el.querySelector("[data-" + name + "]").textContent.trim(),
    )
    const branches = Array.from(el.querySelectorAll(".task-tree .task-branch"), (branch) => {
      const progress = branch.querySelector("progress")
      return {
        name: branch.querySelector(".task-name").textContent.trim(),
        state: branch.dataset.state,
        max: progress.max,
        value: progress.value,
        animated: Boolean(branch.querySelector(".task-packet")?.getAnimations().length),
      }
    })
    const phase = el.dataset.phase
    const animate = phase === "running" && !matchMedia("(prefers-reduced-motion: reduce)").matches
    const sending = Boolean(el.querySelector(".request-packet").getAnimations().length)
    return { totals, branches, phase, animate, sending }
  })
  for (const value of totals) assert.match(value, /^\d+$/)
  const [sent, queued, active, finished, waiting] = totals.map(Number)
  assert.equal(queued + active + finished, sent)
  assert.equal(waiting, queued)
  assert.ok(queued <= 12)
  assert.equal(sending, animate && queued < 12, "App request animation")
  const names = branches.map((branch) => branch.name)
  assert.equal(branches.length, 4)
  assert.equal(new Set(names).size, 4)
  assert.ok(names.every(Boolean))
  assert.equal(branches.filter((branch) => branch.state === "running").length, active)
  assert.equal(
    branches.reduce((sum, branch) => sum + branch.value, 0),
    finished,
  )
  for (const [index, branch] of branches.entries()) {
    const received = Math.floor((sent + branches.length - 1 - index) / branches.length)
    assert.match(branch.state, /^(idle|queued|running|done)$/)
    assert.equal(branch.max, Math.max(1, received), branch.name)
    assert.equal(branch.state === "idle", received === 0, branch.name)
    assert.equal(branch.state === "done", received > 0 && branch.value === received, branch.name)
    assert.equal(branch.animated, animate && branch.state === "running", branch.name)
  }
  return { names, sent, queued, active, finished, phase, animate }
}

async function waitCounter(flow, name, pattern, timeout = 5500) {
  await flow
    .locator("[data-" + name + "]")
    .filter({ hasText: pattern })
    .waitFor({ timeout })
}

function diagram(page) {
  const demo = page.locator("#how-it-works")
  const flow = demo.locator(".flow")
  return {
    demo,
    flow,
    managed: demo.locator('button[data-executor="managed"]'),
    selfHosted: demo.locator('button[data-executor="self-hosted"]'),
    less: flow.locator('button[data-scale="-1"]'),
    more: flow.locator('button[data-scale="1"]'),
  }
}

async function serverCount(flow) {
  const text = (await flow.locator("[data-servers]").textContent()).trim()
  assert.match(text, /^[0-4]$/)
  return Number(text)
}

async function checkServiceLinks(flow) {
  const docs = "https://developers.cloudflare.com/"
  const products = ["workers", "durable-objects", "containers", "r2", "queues", "d1"]
  const guide = flow.locator(".service-guide a:visible")
  assert.deepEqual(
    await guide.evaluateAll((nodes) => nodes.map((a) => a.href)),
    products.map((slug) => docs + slug + "/"),
  )
  for (const [selector, slug] of [
    [".managed-node", "containers"],
    [".gateway-link", "workers"],
    [".scheduler-link", "durable-objects"],
  ]) {
    const link = flow.locator("a" + selector)
    assert.equal(await link.getAttribute("href"), docs + slug + "/")
    if (await link.isVisible()) await link.click({ trial: true, timeout: 3000 })
  }
  assert.ok(
    await flow
      .locator("a.service-link")
      .evaluateAll((nodes) =>
        nodes.every(
          (a) =>
            a.target === "_blank" && a.relList.contains("noopener") && a.relList.contains("noreferrer"),
        ),
      ),
  )
}

async function checkZones({ flow, managed, selfHosted }, inCloud) {
  assert.equal(await flow.getAttribute("data-mode"), inCloud ? "managed" : "self-hosted")
  assert.equal(await managed.getAttribute("aria-pressed"), String(inCloud))
  assert.equal(await selfHosted.getAttribute("aria-pressed"), String(!inCloud))
  for (const selector of [
    ".source-node [data-sent]",
    ".cloud-zone .brain-node",
    ".cloud-zone .queue-node",
    "button[data-batch]",
    "button[data-reset]",
  ]) {
    assert.equal(await flow.locator(selector + ":visible").count(), 1, selector)
  }
  assert.equal(await flow.locator(".cloud-zone .source-node, .cloud-zone .task-tree").count(), 0)
  assert.equal(await flow.locator(".task-tree").count(), 1)
  assert.equal(await flow.locator(".managed-node").isVisible(), inCloud)
  assert.equal(await flow.locator(".pool-node").isVisible(), !inCloud)
  assert.equal(await flow.locator("button[data-scale]:visible").count(), inCloud ? 0 : 2)
  assert.equal(await flow.locator(".managed-node").evaluate((el) => el.inert), !inCloud)
  // Compare actual screen positions, including the mirrored lower SVG branches.
  const offsets = await flow.evaluate((el) => {
    const centerY = (selector) => {
      const box = el.querySelector(selector).getBoundingClientRect()
      return box.top + box.height / 2
    }
    const axis = centerY(".request-route")
    const origins = Array.from(
      el.querySelectorAll(".task-edge path:first-child"),
      (path) => path.getPointAtLength(0).matrixTransform(path.getScreenCTM()).y,
    )
    return [centerY(".pixel-website"), centerY(".pixel-coordinator"), ...origins].map((y) =>
      Math.abs(y - axis),
    )
  })
  assert.equal(offsets.length, 6)
  assert.ok(
    offsets.every((d) => d < 1),
    "Request arrow, icons and dispatch paths must align within 1px. Offsets " + offsets,
  )
  const source = await flow.locator(".source-node").boundingBox()
  const cloud = await flow.locator(".cloud-zone").boundingBox()
  const network = await flow.locator(".network").boundingBox()
  assert.ok(source.x + source.width <= cloud.x + 1, "App must send from the left")
  assert.ok(Math.abs(cloud.width / network.width - (inCloud ? 1 : 0.43)) < 0.02)
  const branches = flow.locator(".task-tree .task-branch:visible")
  assert.equal(await branches.count(), 4)
  const { siblings, boxes } = await branches.evaluateAll((items) => ({
    siblings: items.every((item) => item.parentElement === items[0].parentElement),
    boxes: items.map((item) => item.getBoundingClientRect().toJSON()),
  }))
  assert.ok(siblings, "Task branches must be siblings")
  const brain = await flow.locator(".brain-node").boundingBox()
  for (const [i, box] of boxes.entries()) {
    assert.ok(brain.x + brain.width <= box.left + 1, "Dispatch must flow from left to right")
    if (inCloud) {
      assert.ok(box.left >= cloud.x - 1 && box.right <= cloud.x + cloud.width + 1)
      assert.ok(box.top >= cloud.y - 1 && box.bottom <= cloud.y + cloud.height + 1)
    } else {
      assert.ok(box.left >= cloud.x + cloud.width - 1, "Self-hosted tasks must be outside Cloudflare")
    }
    if (i) {
      const prev = boxes[i - 1]
      assert.ok(
        box.top >= prev.bottom - 1 && box.left < prev.right && box.right > prev.left,
        "The four tasks must stack vertically",
      )
    }
  }
  return boxes.map((box) => box.left - network.x)
}

// Sample actual rendered widths until both the zone and the controls settle.
async function transitionWidths(flow, inCloud) {
  return flow.evaluate(async (el, managed) => {
    const zone = el.querySelector(".cloud-zone")
    const target = el.querySelector(".network").getBoundingClientRect().width * (managed ? 1 : 0.43)
    const previous = el.querySelector(managed ? ".pool-node" : ".managed-node")
    const samples = []
    const deadline = performance.now() + 2000
    do {
      await new Promise(requestAnimationFrame)
      const width = zone.getBoundingClientRect().width
      samples.push(width)
      if (Math.abs(width - target) < 1 && getComputedStyle(previous).visibility === "hidden") break
    } while (performance.now() < deadline)
    return samples
  }, inCloud)
}

async function switchAnimated(view, inCloud) {
  const before = (await view.flow.locator(".cloud-zone").boundingBox()).width
  await (inCloud ? view.managed : view.selfHosted).click()
  const widths = await transitionWidths(view.flow, inCloud)
  const after = widths.at(-1)
  assert.ok(inCloud ? after > before : after < before)
  assert.ok(
    widths.some((w) => w > Math.min(before, after) + 1 && w < Math.max(before, after) - 1),
    "Cloudflare boundary must animate through intermediate widths",
  )
  await checkZones(view, inCloud)
}

async function checkArchitecture(page, width) {
  await page.locator('main a[href="#how-it-works"]').first().click()
  await page.waitForURL((url) => url.hash === "#how-it-works")
  const view = diagram(page)
  const { demo, flow, managed, selfHosted, less, more } = view
  assert.equal(await flow.count(), 1)
  assert.equal(await demo.locator("button[data-executor]:visible").count(), 2)
  assert.equal(await demo.locator(".queue-preview, .queue-clear, .jobs").count(), 0)
  assert.equal(await demo.locator(".deploy-line").count(), 1)
  assert.equal(await demo.locator(".flow .deploy-line").count(), 0)
  await checkServiceLinks(flow)
  const start = await checkZones(view, true)
  const idle = await readTree(flow)
  assert.equal(idle.phase, "ready")
  assert.equal(idle.sent, 0)
  await selfHosted.click()
  const outside = await checkZones(view, false)
  assert.ok(
    outside.every((x, i) => Math.abs(x - start[i]) < 1),
    "Switching must not move tasks",
  )
  assert.deepEqual(await readTree(flow), idle)
  assert.equal(await serverCount(flow), 2)

  await less.click()
  await less.click()
  if (await less.isEnabled()) await less.click()
  assert.equal(await serverCount(flow), 0)
  const run = flow.locator("button[data-batch]")
  if (width === 320) {
    await run.click()
    await waitCounter(flow, "queued", /[1-9]/)
    const pending = await readTree(flow)
    assert.ok(pending.sent > 0 && pending.queued === pending.sent)
  }
  await more.click()
  if (width === 320) {
    await run.click()
    const paused = await readTree(flow)
    assert.equal(paused.active, 1)
    assert.equal(paused.phase, "paused")
    await managed.click()
    await checkZones(view, true)
    await page.waitForTimeout(3000) // Longer than the first job and several source ticks.
    assert.deepEqual(await readTree(flow), paused)
    await selfHosted.click()
    assert.equal(await serverCount(flow), 1)
    assert.deepEqual(await readTree(flow), paused)
    await run.click()
  }
  for (let n = 2; n <= 4; n++) await more.click()
  if (await more.isEnabled()) await more.click()
  assert.equal(await serverCount(flow), 4)
  assert.ok(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
    page.url() + " overflows with four servers at " + width,
  )
  if (width === 320) {
    await waitCounter(flow, "finished", /[1-9]/)
    assert.ok((await readTree(flow)).sent > 1)
    await flow.locator("button[data-reset]").click()
    assert.equal(await serverCount(flow), 4)
  }
  await managed.click()
  await checkZones(view, true)
  assert.deepEqual(await readTree(flow), idle)
  await selfHosted.click()
  assert.equal(await serverCount(flow), 4)
}

try {
  const page = await browser.newPage({
    baseURL,
    reducedMotion: "reduce",
    permissions: ["clipboard-read", "clipboard-write"],
  })
  page.on("pageerror", (e) => errors.push(e.message))
  page.on("request", (r) => {
    if (new URL(r.url()).origin !== baseURL) errors.push(r.url())
  })
  page.on("response", (res) => {
    if (res.status() >= 400 && !res.url().endsWith("/missing-route"))
      errors.push(res.url() + " " + res.status())
  })
  page.setDefaultTimeout(5500)
  let count = 0
  for (const width of [1366, 390]) {
    await page.setViewportSize({ width, height: 830 })
    for (const prefix of ["", "/zh"]) {
      for (const route of [
        "",
        "/examples",
        "/changelog",
        ...slugs.map((s) => "/docs" + (s === "overview" ? "" : "/" + s)),
      ]) {
        const path = prefix + route || "/"
        assert.equal((await page.goto(path)).status(), 200, path)
        assert.equal(await page.locator("html").getAttribute("lang"), prefix ? "zh-CN" : "en")
        await page.evaluate(() => document.fonts.ready)
        assert.ok(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
          path + " overflows at " + width,
        )
        await page.locator("main h1").waitFor()
        if (!route) await checkArchitecture(page, width)
        count++
      }
    }
  }
  await page.goto("/")
  await page.locator(".burger").click()
  await page.locator('#menu a[href="/docs"]').click()
  await page.locator("#contents").click()
  await page.locator('#sidebar a[href="/docs/quickstart"]').click()
  await page.locator("article [data-copy]").first().click()
  assert.match(await page.evaluate(() => navigator.clipboard.readText()), /npm install\s+npm run dev/)
  await page.locator(".language").click()
  await page.waitForURL("**/zh/docs/quickstart")
  await page.locator("[data-search]").click()
  await page.locator("dialog input").fill("triggerAndWait")
  await page.locator("#matches a").first().waitFor()
  await page.keyboard.press("Enter")
  await page.waitForURL(
    (url) => url.pathname.startsWith("/zh/docs/") && !url.pathname.endsWith("/quickstart"),
  )
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto("/")
  await page.keyboard.press("Control+k")
  await page.locator("dialog input").fill("Context and retries")
  await page.keyboard.press("Escape")
  await page.locator("dialog").waitFor({ state: "hidden" })
  for (const [i, expected] of ["2.5", new Date().toISOString().slice(0, 10), "synced"].entries()) {
    await page.locator('[data-demo="' + i + '"]').click()
    await page.locator("#run").click()
    await page.locator("#run:enabled").waitFor()
    assert.ok((await page.locator(".result code").textContent()).includes(expected))
  }
  for (const [i, pool] of ["cloudflare", "self-hosted:render", "dev:local"].entries()) {
    await page.locator('[data-pool="' + i + '"]').click()
    const snippet = await page.locator(".command:visible code").textContent()
    assert.ok(snippet.includes("Promise.all") && snippet.includes(JSON.stringify(pool)))
  }
  await page.setViewportSize({ width: 320, height: 750 })
  await page.goto("/zh")
  await checkArchitecture(page, 320)
  // Drain immediately after autoplay begins, before either self-hosted slot finishes.
  await page.setViewportSize({ width: 1200, height: 810 })
  await page.emulateMedia({ reducedMotion: "no-preference" })
  await page.goto("/#how-it-works")
  const view = diagram(page)
  const { flow, managed, selfHosted, less, more } = view
  await switchAnimated(view, false)
  await waitCounter(flow, "active", /^\s*2\s*$/)
  const busy = await readTree(flow)
  assert.ok(busy.animate && busy.finished === 0)
  await less.click()
  await less.click()
  await flow.locator(".fleet .empty-rack").waitFor()
  const drained = await readTree(flow)
  assert.deepEqual(drained.names, busy.names)
  assert.deepEqual([drained.active, drained.finished], [0, 2])
  assert.ok(drained.queued > 0)
  // Only waiting jobs count towards the cap. Check that another send interval cannot exceed it.
  await waitCounter(flow, "waiting", /^\s*12\s*$/, 12_000)
  await page.waitForTimeout(1000)
  const capped = await readTree(flow)
  assert.deepEqual([capped.sent, capped.queued, capped.active, capped.finished], [14, 12, 0, 2])
  await more.click()
  assert.equal((await readTree(flow)).active, 1)
  await switchAnimated(view, true)
  const expanded = await readTree(flow)
  assert.deepEqual(expanded.names, busy.names)
  assert.ok(expanded.sent >= capped.sent && expanded.finished >= capped.finished)
  assert.equal(expanded.active, 3)

  // Interrupt both transitions. The final mode wins and running jobs survive the lower capacity.
  await selfHosted.click()
  await managed.click()
  await selfHosted.click()
  await transitionWidths(flow, false)
  await checkZones(view, false)
  assert.equal(await serverCount(flow), 1)
  const switched = await readTree(flow)
  assert.ok(
    switched.sent >= expanded.sent &&
      switched.active + switched.finished >= expanded.active + expanded.finished,
  )
  await waitCounter(flow, "finished", /^\s*(?:[5-9]|\d{2,})\s*$/)
  assert.equal((await readTree(flow)).active, 1)
  await page.emulateMedia({ reducedMotion: "reduce" })
  await flow.and(page.locator('[data-phase="paused"]')).waitFor()
  const paused = await readTree(flow)
  assert.equal(paused.animate, false)
  assert.ok(paused.active > 0)
  await page.locator(".deploy-line [data-copy]").click()
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "flaretask deploy")
  const zip = await page.request.get("/flaretask-starter.zip")
  assert.equal(zip.status(), 200)
  assert.ok((await zip.body()).equals(fs.readFileSync("dist/flaretask-starter.zip")))
  assert.equal((await page.goto("/missing-route")).status(), 404)
  assert.deepEqual(errors, [])
  console.log(
    count,
    "page/viewport checks, navigation, languages, search, copy, service links, arrow alignment, live dispatch and executor switching, three demos, execution pool examples, ZIP and 404 passed",
  )
} finally {
  await browser.close()
}
