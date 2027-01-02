const q = (s, el = document) => el.querySelector(s),
  all = (s, el = document) => [...el.querySelectorAll(s)]
const zh = document.documentElement.lang.startsWith("zh"),
  t = (en, cn) => (zh ? cn : en)
const el = (tag, text) => {
  const node = document.createElement(tag)
  node.textContent = text
  return node
}
const lang = q(".language"),
  burger = q(".burger"),
  contents = q("#contents"),
  menu = q("#menu")
function updateLang() {
  lang.hash = ""
  if (location.hash && !document.body.classList.contains("docs")) lang.hash = location.hash
  else if (location.hash) {
    const heading = all(".toc a:not(.backtop)").findIndex((a) => a.hash === location.hash)
    if (heading >= 0) lang.hash = "section-" + heading
  }
}
if (location.hash.startsWith("#section-")) {
  const heading = all(".toc a:not(.backtop)")[Number(location.hash.slice(9))]
  if (heading) location.replace(heading.hash)
}
updateLang()
addEventListener("hashchange", updateLang)
function toggle(button, panel) {
  if (!button) return
  const close = () => {
    button.setAttribute("aria-expanded", "false")
    panel.classList.remove("expanded")
    if (panel === menu) panel.hidden = true
  }
  button.onclick = () => {
    if (button.getAttribute("aria-expanded") === "true") return close()
    button.setAttribute("aria-expanded", "true")
    panel.classList.add("expanded")
    panel.hidden = false
  }
  document.addEventListener("click", (e) => {
    if (!button.contains(e.target) && (!panel.contains(e.target) || e.target.closest("a"))) close()
  })
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") close()
  })
}
toggle(burger, menu)
toggle(contents, q("#sidebar"))
if (contents) {
  const links = all(".toc a:not(.backtop)"),
    current = q("#sidebar [aria-current]")
  const headings = all("article h2")
  if (current) q("#sidebar").scrollTop = Math.max(0, current.offsetTop - innerHeight * 0.45)
  function scroll() {
    const pos = Math.max(0, headings.filter((n) => n.getBoundingClientRect().top < 160).length - 1)
    links.forEach((a, i) => a.classList.toggle("active", i === pos))
  }
  addEventListener("scroll", scroll, { passive: true })
  scroll()
}
let timeout
for (const btn of all("[data-copy], [data-copy-id]"))
  btn.onclick = async () => {
    const copyId = btn.hasAttribute("data-copy-id")
    const code = copyId ? q("[data-run-id]")
      : btn.hasAttribute("data-line") ? btn.previousElementSibling
      : q("code", btn.closest(".block"))
    const msg = q(".toast")
    try {
      await navigator.clipboard.writeText(code.textContent)
      if (btn.closest(".install-line")) {
        btn.classList.add("copied")
        setTimeout(() => btn.classList.remove("copied"), 1900)
        msg.textContent = t("Command copied", "命令已复制")
      } else if (btn.hasAttribute("data-line")) {
        msg.textContent = t("Command copied", "命令已复制")
      } else {
        msg.textContent = copyId ? t("Run ID copied", "已复制运行 ID") : t("Code copied", "代码已复制")
      }
    } catch {
      const r = document.createRange()
      r.selectNodeContents(code)
      getSelection().removeAllRanges()
      getSelection().addRange(r)
      msg.textContent = t("Text selected. Press Ctrl or ⌘ + C.", "已选中代码，按 Ctrl 或 ⌘ + C 复制。")
    }
    msg.classList.add("show")
    clearTimeout(timeout)
    timeout = setTimeout(() => msg.classList.remove("show"), 1900)
  }
const dialog = q("dialog"),
  input = q("input", dialog),
  results = q("#matches")
let index,
  selected = 0
const select = (i) => {
  const rows = all("a", results)
  if (!rows.length) return
  selected = (i + rows.length) % rows.length
  rows.forEach((a, k) => a.classList.toggle("active", k === selected))
  rows[selected].scrollIntoView({ block: "nearest" })
}
function matches() {
  if (!index) return
  const tokens = input.value.trim().toLowerCase().split(/\s+/).filter(Boolean)
  results.replaceChildren()
  const found = index
    .map((item) => {
      const fields = [item.title, item.heading, item.text].map((s) => s.toLowerCase())
      let score = 0
      for (const k of tokens) {
        const i = fields.findIndex((v) => v.includes(k))
        if (i < 0) return
        score += [15, 10, 1][i] + (fields[i] === k ? 18 : 0)
      }
      if (!tokens.length && item.heading) return
      if (item.heading) score -= 3
      return { ...item, score }
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score)
    .slice(0, 10)
  for (const item of found) {
    const a = el("a", "")
    a.href = item.url
    a.append(
      el("strong", item.heading || item.title),
      el("small", item.heading ? item.title : item.text.slice(item.title.length, 130)),
    )
    a.onclick = () => dialog.close()
    results.append(a)
  }
  if (!found.length)
    results.append(
      el("p", t("No matching pages. Try “queue” or “retry”.", "没有找到结果，可尝试“队列”或“重试”。")),
    )
  select(0)
}
async function showSearch() {
  if (dialog.open) return
  dialog.showModal()
  input.value = ""
  input.focus()
  if (!index) {
    results.textContent = t("Loading…", "载入中…")
    try {
      index = await fetch("/search-" + t("en", "zh") + ".json").then((r) => r.json())
    } catch {
      results.textContent = t("Search unavailable. Close and try again.", "搜索暂不可用，请稍后重试。")
      return
    }
  }
  matches()
}
q("[data-search]").onclick = showSearch
dialog.addEventListener("click", (e) => {
  if (e.target === dialog) dialog.close()
})
input.oninput = matches
document.addEventListener("keydown", (e) => {
  if (
    (e.key === "k" && (e.metaKey || e.ctrlKey)) ||
    (!dialog.open && !e.target.matches?.("input, textarea") && e.key === "/" && !e.ctrlKey && !e.metaKey)
  ) {
    e.preventDefault()
    showSearch()
  }
  if (!dialog.open || e.isComposing) return
  if (e.key === "Escape") {
    e.preventDefault()
    dialog.close()
    return
  }
  if (["ArrowDown", "ArrowUp"].includes(e.key)) {
    e.preventDefault()
    select(selected + (e.key === "ArrowDown" ? 1 : -1))
  }
  if (e.key === "Enter" && e.target === input) {
    e.preventDefault()
    q("a.active", results)?.click()
  }
})
all("[data-pool]").forEach(
  (btn, i) =>
    (btn.onclick = () => {
      all("[data-pool]").forEach((b, j) => b.setAttribute("aria-pressed", String(j === i)))
      all(".diagram .command").forEach((example, j) => (example.hidden = i !== j))
    }),
)
const run = q("#run")
if (run) {
  const endpoint = "/api/playground/runs"
  const rows = q("#task-rows"), check = q("[data-check]")
  const jobs = all("[data-demo]").map(button => ({ button, task: button.dataset.task }))
  let active = jobs[0]
  const labels = {
    ready: t("Ready", "就绪"), submitting: t("Submitting", "正在提交"),
    queued: t("Queued", "排队中"), scheduled: t("Scheduled", "已调度"),
    waiting_release: t("Waiting for release", "等待发布"), waiting: t("Waiting", "等待中"),
    leased: t("Starting", "启动中"), running: t("Running", "运行中"),
    retry_wait: t("Waiting to retry", "等待重试"), cancelling: t("Cancelling", "正在取消"),
    succeeded: t("Succeeded", "成功"), failed: t("Failed", "失败"),
    cancelled: t("Cancelled", "已取消"), timed_out: t("Timed out", "执行超时"),
    unavailable: t("Submission unconfirmed", "未确认提交结果"),
  }
  const terminal = new Set(["succeeded", "failed", "cancelled", "timed_out"])
  const invalidRows = t("Enter 1–20 numbers from −1,000,000 to 1,000,000, separated by commas.",
    "请输入 1–20 个数字，用逗号隔开，每项范围为 −1,000,000 到 1,000,000。")
  const stopped = t("Automatic checks stopped after 150 seconds. Check this run again without submitting a new one.",
    "已停止自动查询。你可以重新查询此次运行，无需提交新任务。")
  const pending = t("Waiting for the runner. A cold start can take a little longer.", "正在等待执行器，容器冷启动可能需要稍等片刻。")

  const delay = q(".task-delay")
  function displayTime(selector, timestamp) {
    const cell = q(selector)
    const valid = Number.isSafeInteger(timestamp) && timestamp > 0 && timestamp < 8.64e15
    cell.parentElement.hidden = !valid
    cell.textContent = valid ? new Date(timestamp).toISOString().slice(11, 23) : ""
  }

  function render(job) {
    if (job !== active) return
    const data = job.data
    const status = data?.status ?? (job.busy ? "submitting" : job.unconfirmed ? "unavailable" : "ready")
    const done = terminal.has(status)
    const notice = job.issue || (status === "scheduled" ? t("Waiting for the scheduled time.", "等待计划执行时间。")
      : (status === "queued" || status === "leased") ? pending
      : done && status !== "succeeded" ? t("This run did not complete successfully.", "此次任务未成功完成。") : "")
    const feedback = q("[data-notice]")
    feedback.textContent = notice
    feedback.hidden = !notice
    feedback.classList.toggle("problem", Boolean(job.issue) || (done && status !== "succeeded"))
    q(".trace-title span").textContent = job.button.dataset.title
    delay.hidden = job !== jobs[1]
    delay.disabled = Boolean(job.busy)
    rows.hidden = job !== jobs[0]
    rows.readOnly = Boolean(job.busy)
    rows.setAttribute("aria-invalid", String(job.issue === invalidRows))
    run.disabled = Boolean(job.busy)
    q("span", run).textContent = job === jobs[1] ? t("Schedule", "定时运行")
      : data && !job.busy ? t("Run again", "再次运行") : t("Run task", "运行任务")
    check.hidden = !job.token || Boolean(job.busy)
    const badge = q("[data-status]")
    badge.dataset.status = status
    badge.textContent = labels[status]
    q("[data-run-id]").textContent = data?.runId ?? "—"
    q("[data-copy-id]").hidden = !data
    q("[data-attempts]").textContent = data?.attemptCount ?? "—"
    displayTime("[data-scheduled-utc]", job === jobs[1] && data?.scheduledForMs)
    displayTime("[data-finished-utc]", job === jobs[1] && done && data?.finishedAtMs)
    q("[data-elapsed]").textContent = done && Number.isSafeInteger(data.finishedAtMs) && data.finishedAtMs >= data.createdAtMs
      ? (data.finishedAtMs - data.createdAtMs).toLocaleString(t("en-US", "zh-CN")) + " ms" : "—"
    q("[data-output]").textContent = data?.output === undefined ? "—" : JSON.stringify(data.output, null, 2)
    q("[data-logs]").textContent = data?.logs?.join("\n") || (done ? t("No logs returned.", "没有返回日志。") : "—")
  }

  function httpMessage(response) {
    if (response.status === 429) {
      const seconds = Number(response.headers.get("Retry-After"))
      return Number.isSafeInteger(seconds) && seconds > 0
        ? t("Rate limit reached. Try again in " + seconds + " seconds.", "请求过于频繁，请在 " + seconds + " 秒后重试。")
        : t("Rate limit reached. Try again later.", "请求过于频繁，请稍后再试。")
    }
    if ([400, 413, 415].includes(response.status)) return t("The request was rejected. Check your input.", "请求未通过校验，请检查输入。")
    if ([401, 403].includes(response.status)) return t("Access denied or expired.", "无法访问或授权已过期。")
    if (response.status === 404) return t("This run is no longer available.", "找不到本次运行记录。")
    return t("Playground unavailable. Please try again later.", "在线运行服务暂不可用，请稍后再试。")
  }

  async function request(job, init, deadline) {
    const url = job.data ? endpoint + "/" + encodeURIComponent(job.data.runId) : endpoint
    try {
      const response = await fetch(url, { ...init, redirect: "error", cache: "no-store",
        signal: AbortSignal.timeout(Math.min(20_000, Math.max(1, deadline - Date.now()))) })
      if (!response.ok) {
        job.issue = httpMessage(response)
        return
      }
      const body = await response.json()
      if (!/^run_s\d+_[a-z0-9]{12,32}$/.test(body.runId) || !Object.hasOwn(labels, body.status) ||
          ["ready", "submitting", "unavailable"].includes(body.status)) throw new Error()
      if (job.data) {
        if (body.runId !== job.data.runId || !Number.isSafeInteger(body.attemptCount) || body.attemptCount < 0 ||
            !Number.isSafeInteger(body.createdAtMs) ||
            (body.logs != null && (!Array.isArray(body.logs) || !body.logs.every(line => typeof line === "string")))) throw new Error()
        job.data = { ...body, scheduledForMs: body.scheduledForMs ?? job.data.scheduledForMs }
      } else {
        if (typeof body.token !== "string" || !body.token) throw new Error()
        // Keep the per-run credential in memory only, separate from all displayed fields.
        job.token = body.token
        job.data = { runId: body.runId, status: body.status, scheduledForMs: body.scheduledForMs }
      }
      return true
    } catch {
      job.issue = Date.now() >= deadline ? stopped : job.data
        ? t("Couldn't check this run. Check again to keep the same run ID.", "查询未成功，请重新查询同一次运行。")
        : t("No confirmation received. This task may already be running.", "未收到确认，任务可能已经开始执行。")
    }
  }

  async function follow(job, payload) {
    if (job.busy) return
    const deadline = Date.now() + 150_000
    job.busy = true
    job.issue = ""
    if (payload) {
      job.data = job.token = undefined
      job.unconfirmed = false
    }
    render(job)
    try {
      if (payload) {
        const submitted = await request(job, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
        }, deadline)
        if (!submitted) {
          job.unconfirmed = true
          return
        }
        job.nextCheck = Date.now() + 1500
        render(job)
      }
      let interval = 1500
      for (;;) {
        const wait = Math.min(job.nextCheck, deadline) - Date.now()
        if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait))
        if (Date.now() >= deadline) {
          job.issue = stopped
          return
        }
        const ok = await request(job, { headers: { Authorization: "Bearer " + job.token } }, deadline)
        interval = Math.min(4000, interval + 500)
        job.nextCheck = Date.now() + interval
        if (!ok || terminal.has(job.data.status)) return
        render(job)
      }
    } finally {
      job.busy = false
      render(job)
    }
  }

  jobs.forEach((job, i) => {
    job.button.onclick = () => {
      active = job
      jobs.forEach(other => other.button.setAttribute("aria-pressed", String(other === job)))
      all("[data-src], [data-help]").forEach(p => p.hidden = (p.dataset.src ?? p.dataset.help) !== String(i))
      render(job)
    }
  })
  q(".task-input").onsubmit = event => {
    event.preventDefault()
    if (active.busy) return
    const payload = { task: active.task, requestId: crypto.randomUUID() }
    if (active === jobs[0]) {
      const values = rows.value.split(/[,，]/).map(s => s.trim())
      if (values.length > 20 || values.some(s => !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(s) || Math.abs(Number(s)) > 1e6)) {
        active.issue = invalidRows
        rows.focus()
        return render(active)
      }
      payload.rows = values.map(Number)
    } else if (active === jobs[1]) {
      payload.delaySec = Number(q("input:checked", delay).value)
    }
    follow(active, payload)
  }
  rows.oninput = () => {
    if (active.issue === invalidRows) {
      active.issue = ""
      render(active)
    }
  }
  check.onclick = () => follow(active)
  render(active)
}

for (const group of all("[data-code-tabs]")) {
  const buttons = all("[data-tab]", group)
  const panels = all("[data-tab-panel]", group)
  buttons.forEach((btn) => {
    btn.onclick = () => {
      const idx = btn.dataset.tab
      buttons.forEach((b) => b.setAttribute("aria-pressed", String(b === btn)))
      panels.forEach((p) => { p.hidden = p.dataset.tabPanel !== idx })
    }
  })
}

if (document.body.classList.contains("guide")) {
  const links = all(".guide-sidebar a[href^='#']")
  const sections = links.map((a) => q(a.getAttribute("href"))).filter(Boolean)
  const syncGuideNav = () => {
    const pos = Math.max(0, sections.filter((s) => s.getBoundingClientRect().top < 170).length - 1)
    links.forEach((a, i) => a.classList.toggle("active", i === pos))
  }
  addEventListener("scroll", syncGuideNav, { passive: true })
  syncGuideNav()
}
