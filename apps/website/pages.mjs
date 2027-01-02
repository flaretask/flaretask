import { readFileSync } from "node:fs"
import { icon, loc, codeBlock, pages, article, esc, slugs, fire } from "./theme.mjs"
import { architecture, cloudMark, containerMark, serviceLink } from "./architecture.mjs"

const createProject = "npm create flaretask@latest my-jobs"
export const quickstartCommands = createProject + "\ncd my-jobs\nnpm run dev"

function installLine(zh) {
  const label = zh ? "复制创建项目的命令" : "Copy project creation command"
  return `<div class="install-line block"><button data-copy aria-label="${label}" title="${label}">
    <span aria-hidden="true">$</span><code>${createProject}</code>
    <span class="copy-icons">${icon("Copy", 16)}${icon("Check", 17)}</span>
  </button></div>`
}

// Keep copied code runnable and in sync with the three tasks deployed to the playground.
const [shared, ...definitions] = readFileSync(new URL("../../examples/playground/workers/demo.ts", import.meta.url), "utf8")
  .replaceAll("\r\n", "\n").trim().split(/\n(?=export const )/)
const demos = [
  ["ChartColumn", "report.summary"],
  ["CalendarClock", "daily.digest"],
  ["Repeat2", "catalog.sync"],
].map(([symbol, task]) => {
  const source = definitions.find((definition) => definition.includes('id: "' + task + '"'))
  if (!source || !shared.includes("const shared =")) throw new Error("Missing playground source for " + task)
  return { symbol, task, code: shared + "\n" + source }
})

export function demo(zh, showFooter = true) {
  const { t, l } = loc(zh)
  const copy = t("Copy run ID", "复制运行 ID")
  const tabs = [t("Summary", "汇总"), t("Schedule", "定时"), t("Retry", "重试")]
  const titles = [
    t("Calculate an average", "计算平均值"),
    t("Schedule a report", "定时生成报表"),
    t("Retry a failed sync", "同步失败后自动重试"),
  ]
  return `<section id="playground" class="play" aria-label="${t("Live playground", "在线运行任务")}">
  <div class="playbar">
    <div class="tabs" role="group" aria-label="${t("Example task", "示例任务")}">${demos.map(({ symbol, task }, i) => `<button type="button" data-demo="${i}" data-task="${task}" data-title="${titles[i]}" aria-pressed="${i === 0}">${icon(symbol, 15)}${tabs[i]}</button>`).join("")}</div>
    <span class="play-host">${icon("Cloud", 16)} Cloudflare Containers</span>
  </div>
  <div class="split">
    <div class="source">${demos.map(({ code }, i) => `<div data-src="${i}"${i ? " hidden" : ""}>${codeBlock(code, "ts", zh)}</div>`).join("")}</div>
    <div class="trace">
      <form class="task-input" autocomplete="off">
        <p class="trace-title">${icon("Zap", 16)} <span>${titles[0]}</span></p>
        <p class="task-help" data-help="0"><label for="task-rows">${t("Enter 1–20 numbers separated by commas.", "输入 1–20 个数字，用逗号隔开。")}</label></p>
        <p class="task-help" data-help="1" hidden>${t("Choose a delay. The scheduled time and completion time are shown in UTC.", "选择延迟时长，计划和完成时间均以 UTC 显示。")}</p>
        <p class="task-help" data-help="2" hidden>${t("The first attempt throws “Busy”. FlareTask retries once after a second.", "第一次尝试会抛出 Busy 错误，FlareTask 会在 1 秒后重试一次。")}</p>
        <div class="task-actions">
          <input id="task-rows" type="text" spellcheck="false" maxlength="500" value="2, 3" aria-describedby="task-notice">
          <fieldset class="task-delay" aria-label="${t("Delay before execution", "延迟执行时间")}" hidden>
            ${[3, 5, 10].map(seconds => `<label><input type="radio" name="delay" value="${seconds}"${seconds === 5 ? " checked" : ""}><span>${seconds}${t("s", " 秒")}</span></label>`).join("")}
          </fieldset>
          <button id="run" type="submit" disabled>${icon("Play", 14)} <span>${t("Run task", "运行任务")}</span></button>
        </div>
        <p id="task-notice">${t("This runs on Cloudflare. Use sample numbers only, never private data.", "任务会在共享环境中实际执行，请勿输入隐私数据。")}</p>
      </form>
      <div class="run-summary">
        <strong data-status="ready" role="status">${t("Ready", "就绪")}</strong>
        <button type="button" data-check hidden>${icon("RefreshCw", 14)} ${t("Check again", "重新查询")}</button>
      </div>
      <p data-notice role="status" hidden></p>
      <dl class="run-meta">
        <div><dt>${t("Run ID", "运行 ID")}</dt><dd><code data-run-id>—</code><button type="button" data-copy-id aria-label="${copy}" title="${copy}" hidden>${icon("Copy", 14)}</button></dd></div>
        <div><dt>${t("Attempts", "尝试次数")}</dt><dd data-attempts>—</dd></div>
        <div hidden><dt>${t("Scheduled · UTC", "计划时间 · UTC")}</dt><dd data-scheduled-utc></dd></div>
        <div hidden><dt>${t("Finished · UTC", "完成时间 · UTC")}</dt><dd data-finished-utc></dd></div>
        <div><dt>${t("Elapsed incl. queue", "总耗时（含排队）")}</dt><dd data-elapsed>—</dd></div>
      </dl>
      <div class="result"><span>${icon("Braces", 14)} ${t("Output", "返回值")}</span><pre><code data-output>—</code></pre></div>
      <div class="run-logs"><span>${icon("Terminal", 14)} ${t("Logs", "运行日志")}</span><pre data-logs>—</pre></div>
    </div>
  </div>
 </section>` + (showFooter
    ? `<div class="play-foot"><span>${t("A cold start can take a little longer.", "首次启动容器可能需要稍等片刻。")}</span><a href="${l("/examples")}">${t("Browse examples", "浏览示例")} ${icon("ArrowRight", 15)}</a></div>`
    : "")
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
 <a class="version" href="#how-it-works">${cloudMark}${t("Open-source background jobs for TypeScript", "开源 TypeScript 后台任务平台")} ${icon("ArrowDown", 14)}</a>
 <h1>${t("You write the tasks.", "你来写任务，")}<br><em>${t("Cloudflare runs them.", "Cloudflare 来运行。")}</em></h1>
 <p>
   <span>${serviceLink("workers", "Cloudflare Workers", "hero-workers", cloudMark)}${t(" schedule them.", " 负责任务调度。")}</span>
   <span>${serviceLink("containers", "Cloudflare Containers", "hero-containers", containerMark)}${t(" run them in parallel.", " 并行执行任务。")}</span>
   <span>${fire}${t("We handle retries, workflows, and monitoring.", "我们负责重试、工作流和监控。")}</span>
 </p>
 <strong class="hero-benefit">
   <svg width="20" height="16" viewBox="0 0 10 8" fill="currentColor" shape-rendering="crispEdges" aria-hidden="true"><path d="M0 3h2v1h1v1h1V4h1V3h1V2h1V1h1V0h2v2H9v1H8v1H7v1H6v1H5v1H4v1H3V7H2V6H1V5H0z"/></svg>
   ${t("No servers to manage.", "无需管理服务器。")}
 </strong>
 ${installLine(zh)}
 <div class="actions"><a class="btn primary" href="${doc("quickstart")}">${t("Quickstart", "快速开始")} ${icon("ArrowRight", 18)}</a><a class="btn subtle" href="#playground">${icon("Play", 16)} ${t("Try it live", "在线体验")}</a></div>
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
 <section class="wrap bottomline">${fire}<h2>${t("Run your first task.", "运行第一个任务。")}</h2>
 <p>${t("Use Node.js 24 and npm. Open the Dashboard link in your terminal to see the result.", "推荐使用 Node.js 24 和 npm。运行后打开终端里的控制台链接，查看任务结果。")}</p>
 ${codeBlock(quickstartCommands, "sh", zh)}
 <div class="actions"><a class="btn primary" href="${doc("quickstart")}">${t("Read the quickstart", "查看快速入门")} ${icon("ArrowRight")}</a><a class="btn subtle" href="/flaretask-starter.zip" download>${icon("Download")} ${t("Download ZIP", "下载 ZIP")}</a></div></section></main>`
}
export function documentation(zh, slug, src) {
  const { doc, t } = loc(zh)
  const overview = slug === "overview",
    i = slugs.indexOf(slug)
  const label = (s) => pages.flatMap((p) => p[2]).find((x) => x[0] === s)?.[zh ? 2 : 1]
  const { html, toc } = article(src, zh)
  const group = pages.find((p) => p[2].some((x) => x[0] === slug))[zh ? 1 : 0]
  return `<main class="doc-shell" id="main"><button id="contents" aria-expanded="false" aria-controls="sidebar">${icon("PanelLeft")} ${t("Documentation", "文档目录")} ${icon("ChevronDown", 15)}</button>
 <aside id="sidebar"><a class="doc-home" href="${doc()}">${icon("BookOpenText", 20)} ${t("Documentation", "开发文档")}<small>v0.3</small></a>
 ${pages.map(([en, cn, links]) => `<section><h3>${t(en, cn)}</h3>${links.map(([s]) => `<a href="${doc(s)}" ${s === slug ? 'aria-current="page"' : ""}>${label(s)}</a>`).join("")}</section>`).join("")}</aside>
 <article><div class="crumb">${esc(group)} ${icon("ChevronRight", 14)} ${esc(label(slug))}</div>${html}
 ${overview ? `<div class="doc-links">${["quickstart", "deploy", "customize", "connect"].map((s, j) => `<a href="${doc(s)}">${icon(["Zap", "Cloud", "Pencil", "Code"][j], 22)} ${label(s)} ${icon("ArrowUpRight", 16)}</a>`).join("")}</div>` : ""}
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
  return `<main id="main" class="wrap subpage"><div class="eyebrow">${icon("Code", 18)} ${t("Examples", "示例")}</div><h1>${t("Tasks in practice", "任务实战")}</h1><p>${t("Run these tasks on Cloudflare and inspect the results. Then try the examples in your own app.", "在 Cloudflare 上运行真实任务，查看结果和日志，再把示例接入你的应用。")}</p><div class="actions"><a class="btn subtle" href="https://github.com/flaretask/examples">${t("Try Next.js, Express or Hono", "试用 Next.js、Express 或 Hono 示例")} ${icon("ArrowUpRight", 16)}</a></div>${demo(zh, false)}<div class="samples">${items.map(([ic, title, description, id, code]) => `<a href="${doc(id)}">${icon(ic, 25)}<h3>${title} ${icon("ArrowUpRight", 17)}</h3><p>${description}</p><code>${code}</code></a>`).join("")}</div></main>`
}
export function changes(zh) {
  const { doc, t } = loc(zh)
  return `<main id="main" class="wrap subpage changes"><div class="eyebrow">${icon("History")} ${t("Changelog", "更新日志")}</div><h1>${t("What’s new", "最新动态")}</h1><div class="entry"><div><b><a href="https://github.com/flaretask/flaretask/releases/tag/v0.3.2">v0.3.2 ${icon("ArrowUpRight", 14)}</a></b><time datetime="2027-01-02">${t("January 2, 2027", "2027 年 1 月 2 日")}</time></div><article><h2>${t("Clean npm scaffolding & zero-config local CLI", "更清爽的 npm 脚手架与零配置本地 CLI")}</h2>
 <p>${t("<code>npm create flaretask@latest</code> now installs <code>@flaretask/*</code> cleanly from npm by default without copying vendored <code>packages/</code> directories. CLI commands like <code>runs list</code> and <code>logs</code> automatically discover running local dev servers and <code>.env.local</code> files, and unwrap structured JSON logs for terminal readability.", "<code>npm create flaretask@latest</code> 现已默认直接从 npm 安装干净的 <code>@flaretask/*</code> 依赖，不再向用户仓库复制编译后的 <code>packages/</code> 目录。<code>runs list</code>、<code>logs</code> 等 CLI 命令支持自动发现运行中的本地开发服务与 <code>.env.local</code>，并自动解包结构化日志以便终端阅读。")}</p>
 <a class="btn primary" href="${doc("quickstart")}">${t("Quickstart", "快速入门")} ${icon("ArrowRight")}</a></article></div><div class="entry"><div><b><a href="https://github.com/flaretask/flaretask/releases/tag/v0.3.1">v0.3.1 ${icon("ArrowUpRight", 14)}</a></b><time datetime="2027-01-02">${t("January 2, 2027", "2027 年 1 月 2 日")}</time></div><article><h2>${t("Guided Cloudflare deployment without Docker", "无需 Docker 的一键引导部署")}</h2>
 <p>${t("Deploy from a starter project with <code>npm run deploy</code>. FlareTask signs in with Cloudflare, provisions isolated resources with parallel container capacity, verifies a live run, and adds <code>dashboard</code>, <code>env</code> and <code>remove</code> commands. The client SDK now installs cleanly on Node.js 20+ servers.", "在入门项目中直接运行 <code>npm run deploy</code> 即可完成 Cloudflare 授权、并行容器资源创建与云端实测验证，并新增 <code>dashboard</code>、<code>env</code> 和 <code>remove</code> 命令。客户端 SDK 现已兼容 Node.js 20+ 业务服务端。")}</p>
 <a class="btn primary" href="${doc("deploy")}">${t("Deploy to Cloudflare", "部署到 Cloudflare")} ${icon("ArrowRight")}</a></article></div><div class="entry"><div><b><a href="https://github.com/flaretask/flaretask/releases/tag/v0.2.0">v0.2.0 ${icon("ArrowUpRight", 14)}</a></b><time datetime="2027-01-01">${t("January 1, 2027", "2027 年 1 月 1 日")}</time></div><article><h2>${t("FlareTask is on npm", "FlareTask 已发布到 npm")}</h2>
 <p>${t('Start a TypeScript project with <a href="https://www.npmjs.com/package/create-flaretask">create-flaretask</a>. The starter includes a local scheduler, a task runner and a Dashboard. For existing projects, install the <a href="https://www.npmjs.com/package/@flaretask/sdk">SDK</a> and <a href="https://www.npmjs.com/package/@flaretask/cli">CLI</a> from npm.', '使用 <a href="https://www.npmjs.com/package/create-flaretask">create-flaretask</a> 创建 TypeScript 项目，内含本地调度器、执行器和控制台。已有项目可从 npm 安装 <a href="https://www.npmjs.com/package/@flaretask/sdk">SDK</a> 和 <a href="https://www.npmjs.com/package/@flaretask/cli">CLI</a>。')}</p>
 ${codeBlock(quickstartCommands, "sh", zh)}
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
