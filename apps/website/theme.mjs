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
export const pages = [
  [
    "Start here",
    "开始使用",
    [
      ["overview", "Introduction", "介绍", "BookOpen"],
      ["quickstart", "Quickstart", "快速开始", "Zap"],
      ["concepts", "How it works", "工作原理", "Layers"],
      ["nextjs", "Next.js integration", "接入 Next.js", "Blocks"],
      ["trigger-dev", "From Trigger.dev", "从 Trigger.dev 迁移", "ArrowRight"],
    ],
  ],
  [
    "TypeScript SDK",
    "TypeScript SDK",
    [
      ["tasks", "Define tasks", "定义任务"],
      ["trigger", "Trigger tasks", "触发任务"],
      ["runs", "Manage runs", "管理运行记录"],
      ["workflows", "Workflows & steps", "编排与检查点"],
      ["queues", "Queues & delays", "队列与延迟"],
      ["schedules", "Schedules", "定时任务"],
      ["runtime", "Context & retries", "上下文与重试"],
    ],
  ],
  [
    "Build & operate",
    "构建与运维",
    [
      ["cli", "CLI reference", "命令行参考"],
      ["config", "Configuration", "项目配置"],
      ["deployment", "Deployments", "发布与回滚"],
      ["runners", "Runners", "执行器"],
      ["secrets", "Secrets", "密钥管理"],
      ["dashboard", "Dashboard", "控制台"],
      ["troubleshooting", "Troubleshooting", "排查问题"],
    ],
  ],
  [
    "HTTP API",
    "HTTP API",
    [
      ["http", "Authentication", "鉴权"],
      ["http-runs", "Runs & artifacts", "运行与产物"],
      ["http-releases", "Release management", "版本与管理"],
      ["protocol", "Runner protocol", "执行器协议"],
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
export function article(src, zh) {
  const md = new MarkdownIt({ html: false, linkify: false })
  const toc = [],
    used = new Set()
  md.renderer.rules.fence = (tokens, i) =>
    codeBlock(tokens[i].content, tokens[i].info.trim().split(/\s+/)[0], zh)
  md.renderer.rules.table_open = () => '<div class="table"><table>'
  md.renderer.rules.table_close = () => "</table></div>"
  const tokens = md.parse(src, {})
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
    [doc(), t("Docs", "文档"), "docs"],
    [l("/examples"), t("Examples", "示例"), "examples"],
    [l("/changelog"), t("Changelog", "更新日志"), "changelog"],
    ["https://github.com/flaretask/flaretask", "GitHub", "github"],
  ]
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
<a class="btn top-cta" href="${doc("quickstart")}">${start} ${icon("ArrowUpRight", 16)}</a><button class="burger" aria-label="Menu" aria-controls="menu" aria-expanded="false">${icon("Menu", 23)}</button></div></div>
<div id="menu" hidden>${nav}<a href="${doc("quickstart")}">${start} →</a></div></header>
${body}
<footer><div class="wrap"><div class="footlinks"><div>${logo}<p>${t("Background tasks for TypeScript.", "为 TypeScript 开发者打造的后台任务平台。")}</p></div>
${[
  [
    t("Product", "产品"),
    [home + "#how-it-works", t("How it works", "工作原理")],
    ...links.filter((_, i) => i !== 1),
  ],
  [
    t("Developers", "开发者"),
    [doc("quickstart"), start],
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
  ],
]
  .map(
    ([name, ...items]) =>
      `<div><strong>${name}</strong>${items.map(([u, n]) => `<a href="${u}">${n}</a>`).join("")}</div>`,
  )
  .join("")}
</div><div class="copyright"><span>© 2027 FlareTask</span><a class="site-host" href="https://developers.cloudflare.com/workers/static-assets/" target="_blank" rel="noopener noreferrer">${t("Site hosted on", "官网托管于")} Workers Static Assets ${icon("ArrowUpRight", 13)}</a><a href="${alt}">${icon("Languages")} ${zh ? "English" : "简体中文"}</a></div></div></footer>
<dialog aria-label="${search}"><form method="dialog">${icon("Search", 21)}<input type="search" autocomplete="off" spellcheck="false" placeholder="${search}…" aria-label="${search}"><button value="close" aria-label="${t("Close", "关闭")}"><kbd>Esc</kbd></button></form><div id="matches"></div><div class="hints">↑ ↓ ${t("Navigate", "选择")} &nbsp; ↵ ${t("Open", "打开")}</div></dialog>
<div role="status" class="toast"></div>
</body></html>`
}
