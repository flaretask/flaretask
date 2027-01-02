import * as icons from "lucide"
import MarkdownIt from "markdown-it"
import hljs from "highlight.js"

export const esc = (s) =>
  String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
export const icon = (name, n = 17) =>
  `<svg aria-hidden="true" width="${n}" height="${n}" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none">${icons[
    name
  ]
    .map(
      ([tag, a]) =>
        `<${tag} ${Object.entries(a)
          .map(([k, v]) => k + '="' + v + '"')
          .join(" ")}/>`,
    )
    .join("")}</svg>`
export const fire = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 26" width="30" height="33" aria-hidden="true" shape-rendering="crispEdges"><path fill="#ff602c" d="M10 0h3v3h3v3h2v6h2V9h2v5h2v6h-2v3h-3v2H5v-2H2v-3H0v-7h2V9h2v5h2v-4h2V7h2z"/><path fill="#ff9e38" d="M11 6h2v4h2v3h2v5h3v-3h2v5h-2v2h-3v3H7v-2H4v-4H2v-3h4v2h2v-6h2V9h1z"/><path fill="#ffdf88" d="M11 14h2v3h2v3h2v3h-2v2H9v-2H7v-4h2v-2h2z"/></svg>`
export const githubIcon = (n = 18) =>
  `<svg aria-hidden="true" width="${n}" height="${n}" viewBox="0 0 24 24" fill="currentColor"><path d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.58.11.79-.25.79-.56 0-.28-.01-1.02-.02-2-3.2.7-3.88-1.54-3.88-1.54-.52-1.33-1.28-1.68-1.28-1.68-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.71 1.26 3.37.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.68 0-1.25.45-2.28 1.18-3.08-.12-.29-.51-1.46.11-3.04 0 0 .97-.31 3.17 1.18a10.97 10.97 0 0 1 5.76 0c2.2-1.49 3.17-1.18 3.17-1.18.62 1.58.23 2.75.11 3.04.74.8 1.18 1.83 1.18 3.08 0 4.41-2.69 5.39-5.26 5.67.42.36.78 1.06.78 2.14 0 1.55-.01 2.8-.01 3.18 0 .31.21.68.8.56A11.51 11.51 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z"/></svg>`
export const pages = [
  [
    "Start here",
    "5 分钟上手",
    [
      ["overview", "Welcome", "认识 FlareTask", "BookOpen"],
      ["quickstart", "Run your first task", "在电脑上运行", "Zap"],
      ["deploy", "Deploy to Cloudflare", "部署到 Cloudflare", "Cloud"],
      ["customize", "Change the example", "修改你的任务", "Pencil"],
      ["connect", "Call from your app", "从网站调用"],
    ],
  ],
  [
    "Practical guides",
    "实战指南",
    [
      ["deploy-guide", "Deploy guide & FAQ", "部署全流程与避坑", "Cloud"],
      ["nextjs", "Next.js guide", "接入 Next.js", "Blocks"],
      ["secrets", "API keys & secrets", "调用外部 API 与密钥"],
      ["schedules", "Scheduled jobs (Cron)", "定时任务（Cron）"],
      ["dashboard", "Using the Dashboard", "使用控制台"],
      ["troubleshooting", "Troubleshooting & FAQ", "常见问题排查"],
    ],
  ],
  [
    "TypeScript SDK",
    "TypeScript SDK",
    [
      ["tasks", "Define tasks & Zod", "定义任务与参数校验"],
      ["trigger", "Trigger tasks", "触发任务"],
      ["runs", "Status & results", "查询状态与结果"],
      ["runtime", "Logs, files & retries", "日志、文件与重试"],
      ["queues", "Concurrency & delays", "并发、延迟与防重"],
      ["workflows", "Workflows & approvals", "工作流与人工审批"],
    ],
  ],
  [
    "CLI & configuration",
    "命令行与配置",
    [
      ["cli", "CLI commands", "命令行工具"],
      ["config", "Project configuration", "项目配置与打包"],
    ],
  ],
  [
    "HTTP API",
    "HTTP API",
    [
      ["http", "Authentication", "鉴权与只读令牌"],
      ["http-runs", "Runs, logs & files", "运行、日志与文件"],
      ["http-releases", "Releases & schedules", "版本、定时与密钥"],
    ],
  ],
  [
    "Architecture & advanced",
    "架构、运维与迁移",
    [
      ["concepts", "How it works", "底层工作原理", "Layers"],
      ["deployment", "Releases, CI & rollbacks", "多环境发布与回滚"],
      ["runners", "Self-hosted servers", "接入自有服务器"],
      ["protocol", "Runner protocol", "执行器通信协议"],
      ["trigger-dev", "From Trigger.dev", "从 Trigger.dev 迁移", "ArrowRight"],
    ],
  ],
]
export const slugs = pages.flatMap(([, , list]) => list.map(([s]) => s))
export const loc = (zh) => ({
  t: (a, b) => (zh ? b : a),
  home: zh ? "/zh" : "/",
  l: (p) => (zh ? "/zh" : "") + p,
  doc: (s) => (zh ? "/zh" : "") + "/docs" + (!s || s === "overview" ? "" : "/" + s),
})
const highlight = (code, lang) =>
  hljs.getLanguage(lang) ? hljs.highlight(code, { language: lang, ignoreIllegals: true }).value : esc(code)
export function codeBlock(code, lang = "ts", zh = false) {
  const label = zh ? "复制代码" : "Copy code"
  return `<div class="block"><div class="code-title"><span>${esc(lang || "text")}</span><button data-copy title="${label}" aria-label="${label}">${icon("Copy", 15)}</button></div><pre><code class="hljs">${highlight(code.trimEnd(), lang)}</code></pre></div>`
}
// Let a new user copy one command at a time. npm can ask an interactive
// question, which otherwise consumes the next line of a multi-line paste.
function commandList(commands, zh) {
  const all = zh ? "复制全部命令" : "Copy all commands"
  const rows = commands.map((line, i) => {
    const label = zh ? "复制第 " + (i + 1) + " 行命令" : "Copy command " + (i + 1)
    return `<span class="command-row"><span>${highlight(line, "sh")}</span><button data-copy data-line title="${label}" aria-label="${label}">${icon("Copy", 15)}</button></span>`
  })
  return `<div class="block command-list"><div class="code-title"><span>${zh ? "逐行执行" : "Run one line at a time"}</span><button data-copy title="${all}" aria-label="${all}">${icon("Copy", 15)}</button></div><pre><code class="hljs">${rows.join("\n")}</code></pre></div>`
}
export function article(src, zh) {
  const md = new MarkdownIt({ html: false, linkify: false })
  const toc = [],
    used = new Set()
  md.renderer.rules.fence = (tokens, i) => {
    const lang = tokens[i].info.trim().split(/\s+/)[0]
    const lines = tokens[i].content.trimEnd().split("\n")
    if (lang === "sh" && lines.length > 1 && lines.every(line => /^(?:npm |cd )/.test(line) && !line.endsWith("\\"))) {
      return commandList(lines, zh)
    }
    return codeBlock(tokens[i].content, lang, zh)
  }
  md.renderer.rules.table_open = () => '<div class="table"><table>'
  md.renderer.rules.table_close = () => "</table></div>"
  const calloutTypes = {
    TIP: ["tip", "Lightbulb", zh ? "小贴士" : "Tip"],
    NOTE: ["note", "Info", zh ? "说明" : "Note"],
    WARNING: ["warning", "TriangleAlert", zh ? "注意" : "Important"],
  }
  const tokens = md.parse(src, {})
  const stack = []
  for (let i = 0; i < tokens.length; i++) {
    const o = tokens[i]
    if (o.type === "blockquote_open") {
      const inline = tokens[i + 2]
      const match = tokens[i + 1]?.type === "paragraph_open" && inline?.type === "inline"
        ? inline.content.match(/^\[!(TIP|NOTE|WARNING|DETAILS)\](?:[ \t]+([^\n]+))?(?:\n([\s\S]*))?$/)
        : null
      if (match) {
        const [, kind, customTitle, rest] = match
        if (kind === "DETAILS") {
          const summary = esc((customTitle || (zh ? "展开了解底层细节" : "Under the hood")).trim())
          stack.push({ kind: "details", summary })
        } else {
          const [cls, ic, defaultLabel] = calloutTypes[kind]
          const title = esc((customTitle || defaultLabel).trim())
          stack.push({ kind: "callout", cls, ic, title })
        }
        if (rest && rest.trim()) {
          inline.content = rest.trimStart()
          if (inline.children?.length) {
            const firstText = inline.children[0]
            firstText.content = firstText.content.replace(/^\[!(?:TIP|NOTE|WARNING|DETAILS)\][^\n]*\n?/, "")
            if (!firstText.content && inline.children[1]?.type === "softbreak") {
              inline.children.splice(0, 2)
            }
          }
        } else {
          // Remove the empty marker paragraph (paragraph_open, inline, paragraph_close).
          tokens.splice(i + 1, 3)
        }
        continue
      }
      stack.push(null)
    } else if (o.type === "blockquote_close") {
      o.meta = stack.pop() || null
    }
  }
  // Pair blockquote_open with its matching meta by scanning forward.
  const openStack = []
  for (const o of tokens) {
    if (o.type === "blockquote_open") openStack.push(o)
    else if (o.type === "blockquote_close") {
      const open = openStack.pop()
      if (open && o.meta) open.meta = o.meta
    }
  }
  md.renderer.rules.blockquote_open = (toks, idx) => {
    const m = toks[idx].meta
    if (!m) return "<blockquote>"
    if (m.kind === "details") {
      return `<details class="doc-details"><summary>${icon("ChevronRight", 16)}<span>${m.summary}</span></summary><div class="details-body">`
    }
    return `<aside class="callout callout-${m.cls}"><div class="callout-head">${icon(m.ic, 16)}<span>${m.title}</span></div><div class="callout-body">`
  }
  md.renderer.rules.blockquote_close = (toks, idx) => {
    const m = toks[idx].meta
    if (!m) return "</blockquote>"
    return m.kind === "details" ? "</div></details>" : "</div></aside>"
  }
  for (const [i, o] of tokens.entries()) {
    if (o.type === "heading_open" && o.tag !== "h1") {
      const title = tokens[i + 1].content.replaceAll("`", "")
      let id = title
        .toLowerCase()
        .replace(/[^\p{L}\d]+/gu, "-")
        .replace(/^-|-$/g, "")
      while (used.has(id)) id += "-2"
      used.add(id)
      o.attrSet("id", id)
      if (o.tag === "h2") toc.push([id, title])
    }
    for (const a of o.children || []) {
      const href = a.attrGet("href")
      if (href?.startsWith("./")) a.attrSet("href", loc(zh).doc(href.slice(2)))
      if (href?.startsWith("https://developers.cloudflare.com/")) {
        a.attrSet("target", "_blank")
        a.attrSet("rel", "noopener noreferrer")
      }
    }
  }
  return { html: md.renderer.render(tokens, md.options, {}), toc }
}
export function shell({ zh, path, title, desc, body, kind, origin }) {
  const { l, t, home, doc } = loc(zh)
  const alt = zh ? path : "/zh" + (path === "/" ? "" : path)
  const url = path === "/" ? home : l(path)
  const links = [
    [home + "#platform", t("Platform", "平台能力"), "home"],
    [l("/guide"), t("5-Min Guide", "一页通"), "guide"],
    [doc(), t("Docs", "文档"), "docs"],
    [l("/examples"), t("Examples", "示例"), "examples"],
    [l("/changelog"), t("Changelog", "更新日志"), "changelog"],
  ]
  const repoUrl = "https://github.com/flaretask/flaretask"
  const logo = `<a class="brand" href="${home}">${fire}FlareTask</a>`
  const nav = links
    .map(
      ([href, name, key]) =>
        `<a href="${href}"${kind === key && key !== "home" ? ' aria-current="page"' : ""}>${name}</a>`,
    )
    .join("")
  const start = t("Get started", "快速开始")
  const search = t("Search docs", "搜索文档")
  const canonical = origin
    ? `<link rel="canonical" href="${origin + url}"><meta property="og:url" content="${origin + url}"><meta property="og:image" content="${origin}/dusk.png">`
    : ""
  return `<!doctype html><html lang="${zh ? "zh-CN" : "en"}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><meta name="description" content="${esc(desc)}"><meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}"><meta name="theme-color" content="#0b0c17">
${canonical}<link rel="alternate" hreflang="en" href="${origin + path}"><link rel="alternate" hreflang="zh-Hans" href="${origin + "/zh" + (path === "/" ? "" : path)}">
<link rel="icon" href="/flame.svg"><link rel="preload" as="font" href="/geist.woff2" type="font/woff2" crossorigin><link rel="stylesheet" href="/site.css"><script defer src="/site.js"></script>${kind === "home" ? '<link rel="stylesheet" href="/flow.css"><script defer src="/flow.js"></script>' : ""}
</head><body class="${kind}">
<a class="skip" href="#main">${t("Skip to content", "跳到正文")}</a>
<header class="top"><div class="wrap row">${logo}<nav>${nav}</nav>
<div class="tools"><button data-search aria-label="${search}" title="${search} (Ctrl K)">${icon("Search", 17)}<span>${search}</span><kbd>⌘ K</kbd></button>
<a class="language" href="${alt}" lang="${zh ? "en" : "zh-CN"}" aria-label="${zh ? "English" : "简体中文"}" title="${zh ? "English" : "简体中文"}">${icon("Globe", 17)}<span>${zh ? "中文" : "EN"}</span>${icon("ArrowLeftRight", 12)}</a>
<a class="github-icon" href="${repoUrl}" target="_blank" rel="noopener noreferrer" aria-label="GitHub" title="GitHub">${githubIcon(19)}</a>
<a class="btn top-cta" href="${doc("quickstart")}">${start} ${icon("ArrowUpRight", 16)}</a><button class="burger" aria-label="Menu" aria-controls="menu" aria-expanded="false">${icon("Menu", 23)}</button></div></div>
<div id="menu" hidden>${nav}<a href="${repoUrl}" target="_blank" rel="noopener noreferrer">GitHub ↗</a><a href="${doc("quickstart")}">${start} →</a></div></header>
${body}
<footer><div class="wrap"><div class="footlinks"><div>${logo}<p>${t("Background tasks for TypeScript.", "为 TypeScript 开发者打造的后台任务平台。")}</p><div class="foot-social"><a class="foot-github" href="${repoUrl}" target="_blank" rel="noopener noreferrer">${githubIcon(16)}<span>flaretask/flaretask</span>${icon("ArrowUpRight", 13)}</a><a class="foot-github" href="mailto:hi@flaretask.dev">${icon("Mail", 15)}<span>hi@flaretask.dev</span></a></div></div>
${[
  [
    t("Product", "产品"),
    [home + "#how-it-works", t("How it works", "工作原理")],
    [home + "#limits", t("Limits & guarantees", "边界与保障")],
    ...links.filter((_, i) => i !== 2),
    [repoUrl, "GitHub"],
  ],
  [
    t("Developers", "开发者"),
    [doc("quickstart"), start],
    [doc("deploy"), t("Deploy to Cloudflare", "部署到 Cloudflare")],
    [doc("tasks"), "TypeScript SDK"],
    [doc("trigger-dev"), t("Migrate from Trigger.dev", "从 Trigger.dev 迁移")],
    [doc("http"), "HTTP API"],
    ["https://github.com/flaretask/examples", t("Framework examples", "框架示例")],
  ],
  [
    t("Resources", "资源"),
    [doc("cli"), "CLI"],
    ["https://github.com/flaretask/flaretask/discussions", t("Discussions", "社区讨论")],
    ["https://github.com/flaretask/flaretask/releases", t("Releases", "版本下载")],
    [doc("troubleshooting"), t("Troubleshooting", "排查问题")],
    ["https://www.npmjs.com/package/create-flaretask", t("Starter on npm", "npm 入门项目")],
    ["/flaretask-starter.zip", t("Download ZIP", "下载 ZIP")],
    ["mailto:hi@flaretask.dev", "hi@flaretask.dev"],
  ],
]
  .map(
    ([name, ...items]) =>
      `<div><strong>${name}</strong>${items.map(([u, n]) => `<a href="${u}">${n}</a>`).join("")}</div>`,
  )
  .join("")}
</div><div class="copyright"><span>© 2027 FlareTask</span><a class="site-host" href="https://developers.cloudflare.com/workers/static-assets/" target="_blank" rel="noopener noreferrer">${t("Site hosted on", "官网托管于")} Workers Static Assets ${icon("ArrowUpRight", 13)}</a><div class="copyright-right"><a class="copyright-github" href="${repoUrl}" target="_blank" rel="noopener noreferrer" aria-label="GitHub" title="GitHub">${githubIcon(16)}<span>GitHub</span></a><a href="${alt}">${icon("Languages")} ${zh ? "English" : "简体中文"}</a></div></div></div></footer>
<dialog aria-label="${search}"><form method="dialog">${icon("Search", 21)}<input type="search" autocomplete="off" spellcheck="false" placeholder="${search}…" aria-label="${search}"><button value="close" aria-label="${t("Close", "关闭")}"><kbd>Esc</kbd></button></form><div id="matches"></div><div class="hints">↑ ↓ ${t("Navigate", "选择")} &nbsp; ↵ ${t("Open", "打开")}</div></dialog>
<div role="status" class="toast"></div>
</body></html>`
}
