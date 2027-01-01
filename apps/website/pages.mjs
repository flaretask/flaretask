import { icon, loc, codeBlock, pages, article, esc, slugs, fire } from "./theme.mjs"
import { architecture, cloudMark, serviceLink } from "./architecture.mjs"
const demos = [
  [
    "summary.ts",
    "Summary",
    "数据汇总",
    `import { task } from "@flaretask/sdk"

export const summary = task({
  id: "report.summary",
  async run({ rows }: { rows: number[] }) {
    const sum = rows.reduce((a, b) => a + b, 0)
    return { mean: sum / rows.length }
  },
})`,
  ],
  [
    "digest.ts",
    "Scheduled job",
    "定时报告",
    `import { schedules } from "@flaretask/sdk"

export const digest = schedules.task({
  id: "daily.digest",
  cron: { pattern: "0 9 * * *", timezone: "UTC" },
  async run({ scheduledAt }) {
    return { date: scheduledAt.slice(0, 10) }
  },
})`,
  ],
  [
    "retry.ts",
    "Retry",
    "失败重试",
    `import { task } from "@flaretask/sdk"

export const sync = task({
  id: "catalog.sync",
  retry: { maxAttempts: 3 },
  async run(_, ctx) {
    if (ctx.attemptNumber === 1) throw Error("Busy")
    return { synced: true }
  },
})`,
  ],
]
export function demo(zh, showFooter = true) {
  const { t, l } = loc(zh)
  return (
    `<div id="playground" class="play">
  <div class="playbar"><div class="tabs" aria-label="${t("Example task", "示例任务")}">${demos.map(([file], i) => `<button data-demo="${i}" aria-pressed="${i === 0}"><i>TS</i>${file}</button>`).join("")}</div>
  <button id="run">${icon("Play", 14)}${t("Simulate", "模拟运行")}</button></div>
  <div class="split">
    <div class="source">${demos.map(([, , , src], i) => `<div data-src="${i}"${i ? " hidden" : ""}>${codeBlock(src, "ts", zh)}</div>`).join("")}</div>
    <div class="trace"><div class="trace-title">${icon("Activity", 17)} ${t("Run trace", "运行轨迹")}<small>${t("Browser simulation", "浏览器模拟")}</small></div>
    <div class="timeline" aria-live="polite"></div>
    <div class="result"><span>${t("Output", "输出")}</span><code></code></div></div>
  </div>
 </div>` +
    (showFooter
      ? `<div class="play-foot"><span>${t("This simulation runs locally in your browser.", "这段模拟仅在你的浏览器中运行。")}</span><a href="${l("/examples")}">${t("Browse examples", "浏览示例")} ${icon("ArrowRight", 15)}</a></div>`
      : "")
  )
}
export function front(zh) {
  const { t, l, doc } = loc(zh)
  const feats = [
    [
      "Layers",
      t("Queues & concurrency", "队列与并发"),
      t(
        "Set a shared limit for a queue or serialize jobs for a single customer.",
        "为队列设置共享并发上限，或让同一客户的任务按顺序执行。",
      ),
      "queues",
    ],
    [
      "RefreshCcw",
      t("Retries & checkpoints", "重试与检查点"),
      t(
        "Retry a failed attempt and reuse the results of steps that already finished.",
        "失败后自动重试，复用已完成步骤的结果。",
      ),
      "workflows",
    ],
    [
      "CalendarClock",
      t("Schedules", "定时执行"),
      t(
        "Run daily reports in a local time zone, or delay one follow-up until tomorrow.",
        "按当地时间生成日报，或让单次跟进任务明天再执行。",
      ),
      "schedules",
    ],
    [
      "Workflow",
      t("Durable workflows", "持久化工作流"),
      t(
        "Pause for an approval, a webhook or a child task. Waiting frees the runner slot.",
        "等待审批、外部事件或子任务时，流程会释放执行名额。",
      ),
      "workflows",
    ],
    [
      "FileBox",
      t("Logs & artifacts", "日志与产物"),
      t(
        "Follow each run in the dashboard, inspect errors and download the files it produced.",
        "在控制台跟踪进度，查看错误，下载任务生成的文件。",
      ),
      "dashboard",
    ],
    [
      "KeyRound",
      t("Runtime secrets", "运行时密钥"),
      t(
        "Choose which execution pools receive a secret. Dev runners stay separate.",
        "为密钥指定可见的执行池，开发机不会收到托管密钥。",
      ),
      "secrets",
    ],
  ]
  return `<main id="main">
 <section class="hero"><img class="sky" fetchpriority="high" alt="" src="/dusk.png" width="640" height="288"><div class="wrap hero-in">
 <a class="version" href="${doc("concepts")}">${cloudMark}${t("Runs entirely on Cloudflare", "全程运行在 Cloudflare 上")} ${icon("ArrowUpRight", 14)}</a>
 <h1>${t("Deploy once.", "一次发布，")}<br><em>${t("Run in parallel.", "并行执行。")}</em></h1>
 <p>${t(`Run TypeScript tasks locally without an account. Deploy to Cloudflare when you're ready. ${serviceLink("workers", "Workers")} receive requests and ${serviceLink("containers", "Containers")} run your code.`, `无需账号，在本机就能跑通 TypeScript 后台任务。部署到 Cloudflare 后，由 ${serviceLink("workers", "Workers")} 接收请求，${serviceLink("containers", "Containers")} 并行执行代码。`)}</p>
 <div class="actions"><a class="btn primary" href="${doc("quickstart")}">${t("Run locally", "在本机运行")} ${icon("ArrowRight", 18)}</a><a class="btn subtle" href="#how-it-works">${icon("Play", 16)} ${t("How it works", "工作原理")}</a></div>
 </div></section>
 ${architecture(zh)}
 <div class="wrap showcase">${demo(zh)}</div>
 <section id="platform" class="wrap feature section"><div class="eyebrow">${icon("Boxes", 16)} ${t("Platform", "平台能力")}</div>
 <h2>${t("From the first trigger to the final result.", "从第一次触发，到拿到最终结果。")}</h2>
 <div class="features">${feats.map(([ic, title, desc, id]) => `<a href="${doc(id)}">${icon(ic, 25)}<h3>${title} ${icon("ArrowUpRight", 16)}</h3><p>${desc}</p></a>`).join("")}</div></section>
 <section class="wrap section pools"><div class="eyebrow">${icon("Network", 16)} ${t("Execution pools", "执行池")}</div>
 <h2>${t("Choose where each job runs.", "每个任务都能选择运行环境。")}</h2>
 <div class="poolgrid"><div class="poolopts">${[
   [
     "Cloud",
     "Cloudflare Containers",
     t(
       "The default. Run tasks on Cloudflare without managing servers.",
       "默认在 Cloudflare 上执行任务，无需自备服务器。",
     ),
   ],
   [
     "Server",
     t("Your infrastructure", "自有服务器"),
     t(
       "Connect a machine that can reach a private database or GPU.",
       "连接能访问内网数据库或 GPU 的服务器。",
     ),
   ],
   [
     "Laptop",
     t("Local development", "本地开发"),
     t("Load the latest source on your laptop for each test run.", "每次测试都在电脑上加载最新源码。"),
   ],
 ]
   .map(
     ([ic, n, d], i) =>
       `<button data-pool="${i}" aria-pressed="${!i}">${icon(ic, 23)}<span><b>${n}</b>${d}</span>${icon("ChevronRight", 17)}</button>`,
   )
   .join("")}</div>
 <div class="diagram"><h3>${icon("Network", 18)}${t("Submit two reports in parallel", "并行提交两份报表")}</h3>
 ${["cloudflare", "self-hosted:render", "dev:local"]
   .map(
     (pool, i) =>
       `<div class="command"${i ? " hidden" : ""}>${codeBlock(
         `const options = {
  poolOverride: "${pool}"
}

const batches = [[2, 3], [5, 8]]
const runs = await Promise.all(
  batches.map(rows =>
    summary.trigger({ rows }, options)
  )
)`,
         "ts",
         zh,
       )}</div>`,
   )
   .join("")}
 <a href="${doc("runners")}">${t("Read the runner guide", "查看执行器指南")} ${icon("ArrowRight", 15)}</a></div>
 </div></section>
 <section class="wrap bottomline">${fire}<h2>${t("Run your first task.", "运行第一个任务。")}</h2><div class="actions"><a class="btn primary" href="/flaretask-starter.zip" download>${icon("Download")} ${t("Download starter", "下载入门项目")}</a><a class="btn subtle" href="${doc("quickstart")}">${t("Read the quickstart", "查看快速入门")} ${icon("ArrowRight")}</a></div></section></main>`
}
export function documentation(zh, slug, src) {
  const { doc, t } = loc(zh)
  const overview = slug === "overview",
    i = slugs.indexOf(slug)
  const label = (s) => pages.flatMap((p) => p[2]).find((x) => x[0] === s)?.[zh ? 2 : 1]
  const { html, toc } = article(src, zh)
  const group = pages.find((p) => p[2].some((x) => x[0] === slug))[zh ? 1 : 0]
  return `<main class="doc-shell" id="main"><button id="contents" aria-expanded="false" aria-controls="sidebar">${icon("PanelLeft")} ${t("Documentation", "文档目录")} ${icon("ChevronDown", 15)}</button>
 <aside id="sidebar"><a class="doc-home" href="${doc()}">${icon("BookOpenText", 20)} ${t("Documentation", "开发文档")}<small>v0.2</small></a>
 ${pages.map(([en, cn, links]) => `<section><h3>${t(en, cn)}</h3>${links.map(([s]) => `<a href="${doc(s)}" ${s === slug ? 'aria-current="page"' : ""}>${label(s)}</a>`).join("")}</section>`).join("")}</aside>
 <article><div class="crumb">${esc(group)} ${icon("ChevronRight", 14)} ${esc(label(slug))}</div>${html}
 ${overview ? `<div class="doc-links">${["quickstart", "tasks", "cli", "http"].map((s, j) => `<a href="${doc(s)}">${icon(["Zap", "Code", "Terminal", "Braces"][j], 22)} ${label(s)} ${icon("ArrowUpRight", 16)}</a>`).join("")}</div>` : ""}
 <div class="pager">${i > 0 ? `<a href="${doc(slugs[i - 1])}"><small>← ${t("Previous", "上一篇")}</small>${label(slugs[i - 1])}</a>` : "<div></div>"}${i < slugs.length - 1 ? `<a href="${doc(slugs[i + 1])}"><small>${t("Next", "下一篇")} →</small>${label(slugs[i + 1])}</a>` : ""}</div></article>
 <aside class="toc"><h4>${icon("List", 16)} ${t("On this page", "本页目录")}</h4>${toc.map(([id, title]) => `<a href="#${id}">${esc(title)}</a>`).join("")}<a class="backtop" href="${loc(zh).l("/docs/" + slug + ".md")}">${icon("FileText", 14)} ${t("View Markdown", "查看 Markdown")}</a><a href="#main" class="backtop">${icon("ArrowUp", 14)} ${t("Back to top", "回到顶部")}</a></aside></main>`
}
export function examples(zh) {
  const { doc, t } = loc(zh)
  const items = [
    [
      "FileChartColumn",
      t("Report summary", "汇总报表"),
      t(
        "Validate numeric rows with Zod and return a rounded mean.",
        "用 Zod 校验数字数组，计算并返回平均值。",
      ),
      "tasks",
      "report.summary",
    ],
    [
      "CalendarClock",
      t("Daily digest", "定时摘要"),
      t("Schedule a recurring task in the time zone your team uses.", "按照团队所在时区定期生成摘要。"),
      "schedules",
      "schedules.task",
    ],
    [
      "GitBranch",
      t("Review a report", "审批报表"),
      t("Run a child task and save the report after approval.", "执行子任务，等审批通过后再保存报表。"),
      "workflows",
      "workflow",
    ],
    [
      "SquareTerminal",
      t("Next.js action", "Next.js 服务端操作"),
      t(
        "Submit a task from a server action and return a run ID.",
        "通过 Server Action 提交任务并返回运行编号。",
      ),
      "nextjs",
      "tasks.trigger",
    ],
    [
      "Timer",
      t("Delayed notifications", "延迟通知"),
      t("Filter scheduled runs by tag and cancel pending work.", "按标签筛选延迟任务，取消待处理的任务。"),
      "runs",
      "runs.list",
    ],
    [
      "Repeat2",
      t("Retry a request", "重试请求"),
      t(
        "Use short backoffs inside a task for transient service errors.",
        "在任务内通过短暂退避处理服务的临时故障。",
      ),
      "runtime",
      "retry.onThrow",
    ],
  ]
  return `<main id="main" class="wrap subpage"><div class="eyebrow">${icon("Code", 18)} ${t("Examples", "示例")}</div><h1>${t("Tasks in practice", "任务实战")}</h1><p>${t("Run a simulation in the browser, then use the guides to build your own tasks.", "在浏览器里模拟运行，再跟随指南搭建自己的任务。")}</p><div class="actions"><a class="btn subtle" href="https://github.com/flaretask/examples">${t("Try Next.js, Express or Hono", "试用 Next.js、Express 或 Hono 示例")} ${icon("ArrowUpRight", 16)}</a></div>${demo(zh, false)}<div class="samples">${items.map(([ic, title, description, id, code]) => `<a href="${doc(id)}">${icon(ic, 25)}<h3>${title} ${icon("ArrowUpRight", 17)}</h3><p>${description}</p><code>${code}</code></a>`).join("")}</div></main>`
}
export function changes(zh) {
  const { doc, t } = loc(zh)
  return `<main id="main" class="wrap subpage changes"><div class="eyebrow">${icon("History")} ${t("Changelog", "更新日志")}</div><h1>${t("What’s new", "最新动态")}</h1><div class="entry"><div><b><a href="https://github.com/flaretask/flaretask/releases">v0.2.0 ${icon("ArrowUpRight", 14)}</a></b><time datetime="2027-01-01">${t("January 1, 2027", "2027 年 1 月 1 日")}</time></div><article><h2>${t("FlareTask for TypeScript", "FlareTask 的 TypeScript 工具链")}</h2><p>${t("Define a task once and run it on Cloudflare Containers, a self-hosted server, or a development machine. This preview ships with a TypeScript starter and a dashboard for following a run from submission through completion.", "一次定义即可在云端容器、自有服务器或开发机运行任务。预览版提供 TypeScript 入门项目与可跟踪运行全过程的控制台。")}</p>
 ${[
   [
     "tasks",
     t("Typed tasks", "类型安全的任务"),
     t(
       "Check input with Zod, share types with your app and coordinate child tasks.",
       "使用 Zod 校验参数，和应用共享类型，编排子任务。",
     ),
   ],
   [
     "queues",
     t("Queues and schedules", "队列和调度"),
     t(
       "Limit concurrent runs, set a custom idempotency window and use local time zones in Cron expressions.",
       "限制并发，自定义幂等期限，按本地时区执行定时任务。",
     ),
   ],
   [
     "runners",
     t("Execution and access", "执行与权限"),
     t(
       "Managed tasks renew leases during long runs. Pool credentials control runner access and can be revoked while connected.",
       "长任务自动续租。可以为执行池设置凭据，并即时吊销在线执行器。",
     ),
   ],
   [
     "dashboard",
     t("Run dashboard", "任务控制台"),
     t(
       "Browse runs and inspect status, logs and artifacts without leaving the dashboard.",
       "在同一个控制台里查询任务、状态、日志和产物。",
     ),
   ],
 ]
   .map(
     ([id, name, text]) =>
       `<h3><a href="${doc(id)}">${name} ${icon("ArrowUpRight", 16)}</a></h3><p>${text}</p>`,
   )
   .join("")}
 <a class="btn primary" href="${doc("quickstart")}">${t("Get started", "快速开始")} ${icon("ArrowRight")}</a></article></div></main>`
}
