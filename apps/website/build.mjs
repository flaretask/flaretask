import fs from "node:fs"
import path from "node:path"
import { article, pages, slugs, loc, fire, shell, esc } from "./theme.mjs"
import { front, documentation, examples, changes, onePageGuide, quickstartCommands } from "./pages.mjs"
import { landscape } from "./landscape.mjs"
import { buildStarter } from "./starter.mjs"

const origin = process.env.SITE_ORIGIN ? new URL(process.env.SITE_ORIGIN).origin : ""
if (origin && !origin.startsWith("https://")) throw Error("SITE_ORIGIN must be HTTPS")
const root = path.resolve("dist")
const published = new Set()
const out = (file, data) => {
  const dest = path.join(root, file)
  published.add(path.relative(root, dest))
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.writeFileSync(dest, data)
}
const read = (p) => fs.readFileSync(p, "utf8").replaceAll("\r\n", "\n")
const paths = []
const library = [
  "# FlareTask",
  "",
  "> FlareTask runs TypeScript background tasks entirely on Cloudflare by default. Self-hosted runners are optional.",
  "",
  "Use Node.js 24 and npm to run the local starter.",
  "",
  ...quickstartCommands.split("\n").map(command => "    " + command),
  "",
  "After the local result of 2.50, stop with Ctrl+C. For a guided Cloudflare deployment, see the Deploy to Cloudflare guide before running npm run deploy. Cloudflare charges may apply.",
  "",
  "For an existing project, install @flaretask/sdk and add @flaretask/cli as a development dependency.",
]

// Only publish generated HTML, explicit assets, and a sanitized SDK starter.
for (const name of ["geist", "geist-mono"]) {
  const folder = "../../node_modules/@fontsource-variable/" + name + "/"
  out("/" + name + ".woff2", fs.readFileSync(folder + "files/" + name + "-latin-wght-normal.woff2"))
  out("/" + name + "-license.txt", read(folder + "LICENSE"))
}
for (const file of ["site.css", "site.js", "flow.css", "flow.js"]) out(file, read(file))
out("lucide-license.txt", read("../../node_modules/lucide/LICENSE"))
out("flame.svg", fire)
published.add("dusk.png")
published.add("flaretask-starter.zip")
landscape(path.join(root, "dusk.png"))
await buildStarter(path.join(root, "flaretask-starter.zip"))
for (const zh of [false, true]) {
  const { doc, l, home, t } = loc(zh)
  const index = []
  library.push("", t("## Documentation", "## 中文文档"), "")
  function save(route, title, desc, body, kind) {
    const url = route === "/" ? home : l(route)
    const html = shell({ zh, path: route, title, desc, body, kind, origin })
    out((url === "/" ? "/index" : url) + ".html", html)
    paths.push(url)
  }
  save(
    "/",
    t("FlareTask — Background tasks for TypeScript", "FlareTask — TypeScript 后台任务平台"),
    t(
      "FlareTask runs TypeScript background tasks entirely on Cloudflare by default. Workers dispatch tasks to Containers in parallel. No servers to manage.",
      "FlareTask 默认全程运行在 Cloudflare 上。Workers 调度 TypeScript 后台任务，Containers 并行执行，无需自备服务器。",
    ),
    front(zh),
    "home",
  )
  save(
    "/guide",
    t("5-Minute One-Page Guide", "5 分钟一页通") + " · FlareTask",
    t("Everything in FlareTask on one page: local dev, typed tasks, queues, workflows, Cloudflare deploy, self-hosted runners and limits.", "一页读完 FlareTask 全貌：本地开发、强类型任务、队列工作流、Cloudflare 部署、自有服务器与工程边界。"),
    onePageGuide(zh),
    "guide",
  )
  save(
    "/examples",
    t("Examples", "示例") + " · FlareTask",
    t("Run live tasks on Cloudflare, inspect logs and explore task recipes.", "在 Cloudflare 上运行任务，查看日志和实用示例。"),
    examples(zh),
    "examples",
  )
  save(
    "/changelog",
    t("Changelog", "更新日志") + " · FlareTask",
    t("What’s new in FlareTask.", "查看 FlareTask 最新变化。"),
    changes(zh),
    "changelog",
  )
  for (const slug of slugs) {
    const src = read("content/" + t("en", "zh") + "/" + slug + ".md")
    const [title, desc] = src.split(/\n\s*\n/).map((p) =>
      p
        .replace(/^# /, "")
        .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
        .replaceAll("`", "")
        .trim(),
    )
    const rawPath = l("/docs/" + slug + ".md")
    out(rawPath, src.replace(/\]\(\.\/([a-z-]+)\)/g, "](./$1.md)"))
    library.push("- [" + title + "](" + origin + rawPath + ")")
    save(
      "/docs" + (slug === "overview" ? "" : "/" + slug),
      title + " · FlareTask Docs",
      desc,
      documentation(zh, slug, src),
      "docs",
    )
    const parts = src.split(/^## /m),
      toc = article(src, zh).toc
    for (let i = 0; i < parts.length; i++) {
      const [, heading] = toc[i - 1] || []
      const text = parts[i]
        // Keep first-run commands searchable without indexing whole code examples.
        .replace(/```[^\n]*\n([\s\S]*?)```/g, (_, code) =>
          " " + code.split("\n").filter(line => /^npm (create|install|run) /.test(line)).join(" ") + " ")
        .replace(/\[!(?:TIP|NOTE|WARNING|DETAILS)\]\s*/g, "")
        .replace(/[#`*|]/g, "")
        .replace(/\s+/g, " ")
        .trim()
      index.push({
        title,
        heading: heading || "",
        text,
        url: doc(slug) + (i ? "#" + toc[i - 1][0] : ""),
      })
    }
  }
  out("search-" + t("en", "zh") + ".json", JSON.stringify(index))
}
out("llms.txt", library.join("\n") + "\n")
out(
  "zh/404.html",
  shell({
    zh: true,
    path: "/404",
    title: "找不到此页面 · FlareTask",
    desc: "页面不存在",
    origin,
    kind: "missing",
    body:
      '<main id="main" class="wrap bottomline">' +
      fire +
      '<h1>404 · 页面不存在</h1><div class="actions"><a href="/zh" class="btn primary">返回首页</a><a href="/zh/docs" class="btn subtle">查看文档</a></div></main>',
  }),
)
out(
  "404.html",
  shell({
    zh: false,
    path: "/404",
    title: "Page not found · FlareTask",
    desc: "Page not found",
    origin,
    kind: "missing",
    body: `<main id="main" class="wrap bottomline">${fire}<h1>404 · Page not found</h1><div class="actions"><a href="/" class="btn primary">Go home</a><a href="/docs" class="btn subtle">Read the docs</a></div></main>`,
  }),
)
// Protect HTML (including 404s) from injected scripts. Let the edge compress text assets.
const assetHeaders = ["css", "js", "json", "md", "svg", "txt", "xml"]
  .map((ext) => `/*.${ext}\n  ! Cache-Control\n  Cache-Control: public, max-age=0, must-revalidate`)
  .join("\n")
out(
  "_headers",
  `/*
  Cache-Control: public, max-age=0, must-revalidate, no-transform
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: camera=(), microphone=(), geolocation=()
  Content-Security-Policy: default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'
/flaretask-starter.zip
  Content-Disposition: attachment; filename="flaretask-starter.zip"
${assetHeaders}
`,
)
if (origin)
  out(
    "sitemap.xml",
    `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${paths.map((url) => "<url><loc>" + esc(origin + url) + "</loc></url>").join("")}</urlset>`,
  )
else if (fs.existsSync(path.join(root, "sitemap.xml"))) fs.unlinkSync(path.join(root, "sitemap.xml"))
out("robots.txt", "User-agent: *\nAllow: /\n" + (origin ? "Sitemap: " + origin + "/sitemap.xml\n" : ""))
for (const rel of fs.readdirSync(root, { recursive: true })) {
  const info = fs.lstatSync(path.join(root, rel))
  if (info.isSymbolicLink() || (!info.isDirectory() && !published.has(rel)))
    throw Error("Unexpected file in website output. Inspect dist/" + rel + " before publishing.")
}
console.log(
  "FlareTask · " + paths.length + " pages, " + slugs.length + " guides per language, English default",
)
