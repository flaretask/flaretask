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
for (const btn of all("[data-copy]"))
  btn.onclick = async () => {
    const code = q("code", btn.closest(".block"))
    const msg = q(".toast")
    try {
      await navigator.clipboard.writeText(code.textContent)
      msg.textContent = t("Code copied", "代码已复制")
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
    (!dialog.open && e.key === "/" && !e.ctrlKey && !e.metaKey)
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
  let example = 0,
    current = 0
  const render = (n) => {
    const id = ["report.summary", "daily.digest", "catalog.sync"][example]
    const rows =
      example === 2
        ? [
            [t("Queued", "已排队"), id, "0 ms"],
            [t("Attempt 1", "第 1 次尝试"), "Busy", "86 ms"],
            [t("Retrying", "重试中"), "attempt #2", "2.1 s"],
            [t("Succeeded", "已成功"), "", "2.3 s"],
          ]
        : [
            [example ? t("Scheduled", "定时触发") : t("Queued", "已排队"), id, "0 ms"],
            [t("Running", "运行中"), example ? "09:00 UTC" : "rows: [2, 3]", "32 ms"],
            [t("Succeeded", "已成功"), "", example ? "162 ms" : "128 ms"],
          ]
    const list = q(".timeline")
    list.replaceChildren()
    rows.forEach(([name, label, elapsed], i) => {
      const row = el("div", "")
      row.className = i < n ? (example === 2 && i === 1 ? "warn" : "done") : i === n ? "active" : "pending"
      row.append(
        el("i", i < n ? (row.className === "warn" ? "!" : "✓") : ""),
        el("b", name),
        el("code", label),
        el("small", i < n ? elapsed : ""),
      )
      list.append(row)
    })
    q(".result code").textContent =
      n < rows.length
        ? "…"
        : [
            '{ "mean": 2.5 }',
            '{ "date": "' + new Date().toISOString().slice(0, 10) + '" }',
            '{ "synced": true }',
          ][example]
    return rows.length
  }
  all("[data-demo]").forEach(
    (btn, i) =>
      (btn.onclick = () => {
        current++
        run.disabled = false
        all("[data-demo]").forEach((b, j) => b.setAttribute("aria-pressed", String(i === j)))
        all("[data-src]").forEach((p, j) => (p.hidden = i !== j))
        example = i
        render(4)
      }),
  )
  run.onclick = async () => {
    const seq = ++current
    run.disabled = true
    const n = render(0)
    for (let i = 1; i <= n; i++) {
      await new Promise((r) => setTimeout(r, example === 2 && i === 3 ? 1400 : 435))
      if (seq !== current) return
      render(i)
    }
    run.disabled = false
  }
  render(4)
}
