import { readFileSync } from "node:fs"
import { icon, loc, codeBlock, pages, article, esc, slugs, fire, githubIcon } from "./theme.mjs"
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
   <span>${serviceLink("workers", "Cloudflare Workers", "hero-workers", cloudMark)}${t(" schedule & run I/O tasks ($0 wait).", " 负责调度并直跑 I/O 任务（等待零计费）。")}</span>
   <span>${serviceLink("containers", "Cloudflare Containers", "hero-containers", containerMark)}${t(" run heavy & native Node.js jobs.", " 并行运行原生依赖与重计算任务。")}</span>
   <span>${fire}${t("We handle retries, workflows, and monitoring.", "我们负责重试、工作流和监控。")}</span>
 </p>
 <strong class="hero-benefit">
   <svg width="20" height="16" viewBox="0 0 10 8" fill="currentColor" shape-rendering="crispEdges" aria-hidden="true"><path d="M0 3h2v1h1v1h1V4h1V3h1V2h1V1h1V0h2v2H9v1H8v1H7v1H6v1H5v1H4v1H3V7H2V6H1V5H0z"/></svg>
   ${t("No servers to manage.", "无需管理服务器。")}
 </strong>
 ${installLine(zh)}
 <div class="actions"><a class="btn primary" href="${doc("quickstart")}">${t("Quickstart", "快速开始")} ${icon("ArrowRight", 18)}</a><a class="btn subtle" href="${l("/guide")}">${icon("BookOpenText", 16)} ${t("5-Min Guide", "5 分钟一页通")}</a><a class="btn subtle" href="#playground">${icon("Play", 16)} ${t("Try it live", "在线体验")}</a></div>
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
     t("Cloudflare Dual-Engine", "Cloudflare 双引擎"),
     t(
       "The default. I/O tasks run in Workers ($0 wait); heavy & native jobs wake Containers.",
       "默认方案：I/O 任务直跑 Workers（等待零计费），原生与重计算任务自动唤醒容器。",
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
 ${limitsSection(zh)}
 <section class="wrap bottomline">${fire}<h2>${t("Run your first task.", "运行第一个任务。")}</h2>
 <p>${t("Use Node.js 24 and npm. Open the Dashboard link in your terminal to see the result.", "推荐使用 Node.js 24 和 npm。运行后打开终端里的控制台链接，查看任务结果。")}</p>
 ${codeBlock(quickstartCommands, "sh", zh)}
 <div class="actions"><a class="btn primary" href="${doc("quickstart")}">${t("Read the quickstart", "查看快速入门")} ${icon("ArrowRight")}</a><a class="btn subtle" href="/flaretask-starter.zip" download>${icon("Download")} ${t("Download ZIP", "下载 ZIP")}</a><a class="btn subtle" href="https://github.com/flaretask/flaretask" target="_blank" rel="noopener noreferrer">${githubIcon(16)} ${t("Star on GitHub", "GitHub 源码")}</a></div></section></main>`
}
function limitRows(zh) {
  const { t } = loc(zh)
  return [
    [
      t("Dual-Engine routing (runtime: \"auto\")", "双引擎自动路由（runtime: \"auto\"）"),
      "Workers + Containers",
      t(
        "Pure I/O tasks (≤15m, fetch/API/AI) run in Workers V8 Isolates ($0 I/O wait); native addons, child processes, or >15m jobs auto-route to Containers.",
        "纯 I/O 任务（≤15 分钟，API/AI/Webhook）直跑 Workers 隔离体，等待响应零计费；原生模块、子进程或 >15 分钟任务自动走容器。",
      ),
    ],
    [
      t("Inline input / output payload", "内联入参 / 返回值上限"),
      "128 KB",
      t(
        "Payloads >128 KB auto-offload to R2 (Claim-Check); <code>runs.retrieveOutput()</code> hydrates both transparently.",
        "超过 128 KB 自动走 Claim-Check 存进 R2；调用 <code>runs.retrieveOutput()</code> 透明回读。",
      ),
    ],
    [
      t("Code + native deps bundle", "代码 + 原生依赖包上限"),
      "512 MiB",
      t(
        "Archives >16 MiB stream via R2 Multipart Upload; supports pnpm stores and cross-OS Linux native binaries.",
        "超过 16 MiB 自动切换 R2 分片直传（Multipart Upload），支持 pnpm 与跨平台原生依赖。",
      ),
    ],
    [
      t("Managed containers & sleep", "托管容器与自适应休眠"),
      t("4 slots · 10s idle", "4 台 · 10 秒休眠"),
      t(
        'Scale with <code>--cap N</code>; <code>lite</code> (1/16 vCPU) & <code>io</code> (16 concurrent jobs) cut spend, and idle VMs sleep after 10s.',
        '支持 <code>--cap N</code> 扩缩；提供 <code>lite</code>（1/16 vCPU）与 <code>io</code>（单机 16 并发）档位，队列空时 10 秒自动休眠。',
      ),
    ],
    [
      t("History & output retention", "历史记录与结果保留期"),
      t("7d hot / 30d archive", "7 天热 / 30 天归档"),
      t(
        "Full DO hot state for 7 days; Day 8–30 archived in D1 while preserving large R2 outputs.",
        "前 7 天保留完整 DO 热状态，第 8–30 天自动归档至 D1（完整保留 R2 大对象返回值）。",
      ),
    ],
    [
      t("Per-run log capacity", "单次运行日志流容量"),
      t("Up to 2,500 chunks", "最多 2,500 分片"),
      t(
        "Incremental <code>?cursor=</code> delta streaming without truncation or duplicate reads.",
        "基于 <code>?cursor=</code> 增量游标分页拉取，避免大日志截断或重复传输。",
      ),
    ],
    [
      t("Node.js compatibility", "Node.js 版本兼容"),
      "SDK ≥ 20 / CLI ≥ 22.19",
      t(
        "<code>@flaretask/sdk</code> runs on Node 20/22/24 and Edge; local CLI & dev server recommend Node 24.",
        "业务网站仅装 <code>@flaretask/sdk</code> 可跑在 Node 20/22/24/Edge；本地 CLI 推荐 Node 24。",
      ),
    ],
  ]
}

export function limitsSection(zh) {
  const { t, l } = loc(zh)
  const pillars = [
    [
      t("DELIVERY", "投递语义"),
      t("At-least-once + Idempotency", "至少一次 + 幂等去重"),
      t(
        "Failed attempts retry with exponential backoff. Pass <code>idempotencyKey</code> for exact-once deduplication across retries or double-clicks.",
        "任务失败默认指数退避自动重试；传入 <code>idempotencyKey</code> 即可防止按钮连点或回调重放产生重复任务。",
      ),
    ],
    [
      t("ISOLATION", "隔离与防脑裂"),
      t("Per-attempt isolation", "单次执行独立隔离"),
      t(
        "Each attempt runs in a fresh child process (or hardened Docker on self-hosted) with hard timeout kills and fenced completion tokens.",
        "每次尝试运行在全新子进程（自有机器支持加固 Docker），配硬超时强杀与 Fencing Token 防过期回写。",
      ),
    ],
    [
      t("COST", "成本控制"),
      t("$0 I/O wait + adaptive sleep", "I/O 等待零计费 · 10 秒休眠"),
      t(
        '<code>runtime: "auto"</code> runs I/O tasks in Cloudflare Workers (CPU-only billing, $0 wall-clock wait). Containers wake on demand and sleep after 10s when idle.',
        '开启 <code>runtime: "auto"</code> 后，I/O 任务直跑 Workers（仅按 CPU 计费，等待外部接口不花钱）；容器按需唤醒，闲置 10 秒自动休眠。',
      ),
    ],
  ]
  const boundaries = [
    t(
      "Cold start latency: Worker-routed I/O tasks start in milliseconds; waking a sleeping Container typically takes 1–2s (built for async jobs, not <50ms sync APIs).",
      "冷启动延迟：路由到 Workers 的 I/O 任务为毫秒级启动；唤醒休眠中的容器通常需要 1–2 秒（适合异步任务，不适合 <50ms 同步接口）。",
    ),
    t(
      "Maturity: verified end-to-end on live Cloudflare accounts; multi-month soak tests and automated cross-region DR drills are still underway.",
      "长期稳定性：已完成多轮真实 Cloudflare 云端端到端验证，但多月长跑压测与跨区域自动灾备演练仍在完善中。",
    ),
    t(
      "Account prerequisites: Managed mode requires Cloudflare Workers Paid, Containers, R2, and a workers.dev subdomain.",
      "账号前提：全托管模式依赖 Cloudflare Workers Paid 套餐、Containers、R2 与 workers.dev 子域。",
    ),
  ]
  return `<section id="limits" class="wrap section limits-section">
  <div class="eyebrow">${icon("ShieldCheck", 16)} ${t("Limits & guarantees", "边界与保障")}</div>
  <h2>${t("Clear engineering boundaries, upfront.", "把技术边界与限制，提前说清楚。")}</h2>
  <p class="limits-lead">${t("No hidden quotas or black-box surprises. Every resource runs inside your own Cloudflare account.", "没有黑盒隐藏配额，所有资源都运行在你自己的 Cloudflare 账号里。")}</p>
  <div class="guarantees-grid">${pillars.map(([tag, heading, desc]) => `<div class="g-card"><span class="g-tag">${tag}</span><h3>${heading}</h3><p>${desc}</p></div>`).join("")}</div>
  <div class="table"><table><thead><tr><th>${t("Dimension", "维度")}</th><th>${t("Default / Limit", "默认规格 / 上限")}</th><th>${t("Behavior & Notes", "行为说明")}</th></tr></thead><tbody>${limitRows(zh).map(([d, v, n]) => `<tr><td><strong>${d}</strong></td><td class="mono-val">${v}</td><td>${n}</td></tr>`).join("")}</tbody></table></div>
  <aside class="callout callout-warning limits-preview"><div class="callout-head">${icon("TriangleAlert", 16)}<span>${t("Developer Preview · Current boundaries to know before production", "Developer Preview · 上生产前应了解的当前边界")}</span></div><div class="callout-body"><ul>${boundaries.map((b) => `<li>${b}</li>`).join("")}</ul></div></aside>
  <div class="limits-foot"><a href="${l("/guide")}">${t("Read the 5-minute One-Page Guide", "阅读 5 分钟一页通指南")} ${icon("ArrowRight", 15)}</a></div>
</section>`
}

export function onePageGuide(zh) {
  const { t, doc } = loc(zh)
  const nav = [
    ["g-local", t("01. Run in 30 seconds", "01. 本地 30 秒跑通")],
    ["g-task", t("02. Define a typed task", "02. 定义强类型任务")],
    ["g-call", t("03. Trigger (3 ways)", "03. 3 种调用方式")],
    ["g-patterns", t("04. Queues & Workflows", "04. 队列 · 重试 · 工作流")],
    ["g-nextjs", t("05. Existing Next.js app", "05. 接入现有 Next.js")],
    ["g-deploy", t("06. Deploy to Cloudflare", "06. 一键上 Cloudflare")],
    ["g-hybrid", t("07. Self-Hosted / GPU", "07. 自有 GPU / 内网")],
    ["g-limits", t("08. Limits & Guarantees", "08. 边界与限制速查")],
  ]
  const taskCode = `import { schemaTask } from "@flaretask/sdk"
import { z } from "zod"

export const summary = schemaTask({
  id: "report.summary",
  schema: z.object({ rows: z.array(z.number().finite()).min(1) }),
  async run({ rows }, ctx) {
    ctx.logger.info("Calculating report", { count: rows.length })
    const sum = rows.reduce((a, n) => a + n, 0)
    return { count: rows.length, mean: (sum / rows.length).toFixed(2) }
  },
})`
  const tsCall = `import { tasks, runs } from "@flaretask/sdk"
import type { summary } from "./workers/report"

const { runId } = await tasks.trigger<typeof summary>(
  "report.summary",
  { rows: [12, 24, 48] },
)
const { status, output } = await runs.retrieveOutput(runId)`
  const curlCall = `curl -X POST "$TASK_PLATFORM_API_URL/v1/tasks/report.summary/trigger" \\
  -H "authorization: Bearer $TASK_PLATFORM_API_KEY" \\
  -H "content-type: application/json" \\
  -d '{"input":{"rows":[12,24,48]}}'`
  const cliCall = `npx flaretask trigger report.summary --input '{"rows":[12,24,48]}'
npx flaretask runs list --limit 5
npx flaretask logs <runId> --follow`
  const nextjsCmd = `npm install @flaretask/sdk zod
npm install --save-dev @flaretask/cli
npx flaretask dev --write-env .env.local`
  const deployCmd = `npm run deploy -- --dry-run
npm run deploy
npm run dashboard
npm run env -- --write .env.production.local
npm run remove`
  const patterns = [
    [
      t("Concurrency queues", "限流队列（Queue）"),
      t("Cap global or per-tenant concurrency so downstream APIs stay healthy.", "限制全局或单租户最大并发，保护下游数据库与 API。"),
      `queue: queue({\n  name: "pdf",\n  concurrencyLimit: 4,\n})`,
    ],
    [
      t("Exponential retries", "指数退避重试（Retry）"),
      t("Automatic backoff on throws; throw <code>AbortTaskRunError</code> to stop immediately.", "临时故障自动退避重试；抛 <code>AbortTaskRunError</code> 立即止损。"),
      `retry: {\n  maxAttempts: 4,\n  initialDelayMs: 1000,\n}`,
    ],
    [
      t("Timezone cron & circuit breaker", "时区定时与熔断保护"),
      t("Native IANA timezones, environment filters, and auto-pause after consecutive failures.", "原生 IANA 时区、按环境启用过滤，连续失败自动熔断止损。"),
      `cron: {\n  pattern: "0 9 * * *",\n  timezone: "Asia/Shanghai",\n},\ncircuitBreaker: { maxConsecutiveFailures: 5 }`,
    ],
    [
      t("Durable workflows & continueAsNew", "持久化工作流与分段续跑"),
      t("<code>ctx.step</code> checkpoints results; <code>continueAsNew</code> chains long loops with fresh history.", "<code>ctx.step</code> 存检查点；<code>continueAsNew</code> 原子续跑长循环且零内存膨胀。"),
      `if (cursor) {\n  return ctx.continueAsNew(\n    { cursor },\n    { delay: "1s" },\n  )\n}`,
    ],
  ]
  return `<main class="doc-shell guide-page" id="main">
  <button id="contents" aria-expanded="false" aria-controls="sidebar">${icon("PanelLeft")} ${t("On this page", "一页通目录")} ${icon("ChevronDown", 15)}</button>
  <aside id="sidebar" class="guide-sidebar">
    <a class="doc-home" href="${doc()}">${icon("BookOpenText", 20)} ${t("5-Min Guide", "5 分钟一页通")}<small>v0.4.0</small></a>
    <section>
      <h3>${t("Jump to section", "快速跳转")}</h3>
      ${nav.map(([id, label], i) => `<a href="#${id}"${i === 0 ? ' class="active"' : ""}>${label}</a>`).join("")}
    </section>
    <section>
      <h3>${t("Deep reference", "深度文档")}</h3>
      <a href="${doc()}">${t("All 27 docs →", "全部 27 篇文档 →")}</a>
      <a href="${doc("nextjs")}">${t("Next.js full-stack", "Next.js 完整实战")}</a>
      <a href="${doc("cli")}">${t("CLI reference", "CLI 全量命令")}</a>
    </section>
  </aside>

  <article class="guide-article">
    <div class="eyebrow">${icon("Zap", 16)} ${t("One-Page Developer Guide", "5 分钟一页通指南")}</div>
    <h1>${t("Everything in FlareTask, on one page.", "一页读完 FlareTask 全貌。")}</h1>
    <p class="guide-lead">${t("From your first local run to Cloudflare production deploy, durable workflows, self-hosted GPUs, and engineering limits—without clicking through 27 pages.", "不用在 27 篇文档间来回翻页。这一页带你从第一条命令一路看到生产部署、工作流、自有服务器扩展和工程边界。")}</p>
    <div class="guide-pills">
      <span>v0.4.0</span>
      <span>Node.js 24 (SDK ≥ 20)</span>
      <span>${t("No Docker required", "免安装 Docker")}</span>
      <span>${t("0 idle server spend", "0 闲置服务器费用")}</span>
    </div>

    <section class="guide-sec" id="g-local">
      <h2><span class="snum">01</span>${t("Run locally in 30 seconds", "本地 30 秒跑通（免账号 · 免 Docker）")}</h2>
      <p>${t("Scaffolds a clean npm project with an embedded local scheduler and browser Dashboard.", "脚手架默认安装干净的 npm 依赖包，本地内嵌完整调度器与可视化控制台。")}</p>
      ${codeBlock(quickstartCommands, "sh", zh)}
      <p class="guide-expect">${icon("Check", 15)} ${t('Prints in ~5s: <code>Succeeded  report.summary  {"count":2,"mean":"2.50"}</code> + local Dashboard link', '约 5 秒输出：<code>Succeeded  report.summary  {"count":2,"mean":"2.50"}</code> + 本地控制台链接')}</p>
    </section>

    <section class="guide-sec" id="g-task">
      <h2><span class="snum">02</span>${t("Define a schema-validated task", "写一个带参数校验的任务")}</h2>
      <p>${t("Export tasks from <code>workers/</code>. Compatible with Zod 3 & 4; saves hot-reload in ~2 seconds.", "在 <code>workers/</code> 导出任务即可自动发现；同时兼容 Zod 3/4，保存后 2 秒热重载。")}</p>
      ${codeBlock(taskCode, "ts", zh)}
    </section>

    <section class="guide-sec" id="g-call">
      <h2><span class="snum">03</span>${t("Trigger a task and retrieve output (3 ways)", "3 种方式触发任务并拿结果")}</h2>
      <p>${t("Local dev and Cloudflare share the exact same HTTP API. <code>runs.retrieveOutput()</code> handles inline and >128 KB R2 outputs automatically.", "本地与云端共用标准 HTTP 协议，<code>runs.retrieveOutput()</code> 自动透明读取小结果或 >128 KB 的 R2 大对象。")}</p>
      <div class="code-tabs" data-code-tabs>
        <div class="code-tab-bar" role="group" aria-label="${t("Trigger method", "触发方式")}">
          <button type="button" data-tab="0" aria-pressed="true">TypeScript</button>
          <button type="button" data-tab="1" aria-pressed="false">curl</button>
          <button type="button" data-tab="2" aria-pressed="false">CLI</button>
        </div>
        <div data-tab-panel="0">${codeBlock(tsCall, "ts", zh)}<p class="guide-expect">${icon("Check", 15)} ${t('Returns: <code>status = "succeeded", output = { count: 3, mean: "28.00" }</code>', '返回：<code>status = "succeeded", output = { count: 3, mean: "28.00" }</code>')}</p></div>
        <div data-tab-panel="1" hidden>${codeBlock(curlCall, "sh", zh)}<p class="guide-expect">${icon("Check", 15)} ${t('Returns: <code>{"runId":"run_s0_...","status":"queued","releaseId":"rel_..."}</code>', '返回：<code>{"runId":"run_s0_...","status":"queued","releaseId":"rel_..."}</code>')}</p></div>
        <div data-tab-panel="2" hidden>${codeBlock(cliCall, "sh", zh)}<p class="guide-expect">${icon("Check", 15)} ${t("Auto-detects your running local dev server and <code>.env.local</code>; pass <code>--json</code> for scripts.", "自动识别本地运行中的 dev 服务与 <code>.env.local</code>；脚本解析可加 <code>--json</code>。")}</p></div>
      </div>
    </section>

    <section class="guide-sec" id="g-patterns">
      <h2><span class="snum">04</span>${t("Queues, retries, cron & durable workflows", "队列并发 · 失败重试 · 定时 · 工作流")}</h2>
      <p>${t("Declarative primitives scheduled by Durable Objects—paused workflows release compute slots.", "声明式原语，全部由 Cloudflare Durable Objects 精确调度，等待期间自动释放容器槽位。")}</p>
      <div class="mini-grid">${patterns.map(([title, desc, code]) => `<div class="mini-box"><h3>${title}</h3><p>${desc}</p>${codeBlock(code, "ts", zh)}</div>`).join("")}</div>
    </section>

    <section class="guide-sec" id="g-nextjs">
      <h2><span class="snum">05</span>${t("Drop into an existing Next.js or Hono repo", "直接放进你现有的 Next.js / Hono 仓库")}</h2>
      <p>${t("Keep your app and workers in one repository. Hot-reloads on save without accidentally firing tasks.", "单仓库共享类型；保存代码热更新但不会误触发任务。")}</p>
      ${codeBlock(nextjsCmd, "sh", zh)}
      <p class="guide-expect">${icon("Check", 15)} ${t("Open a second terminal and run <code>npx flaretask runs list</code> or <code>npx flaretask logs &lt;runId&gt;</code>—no manual env export needed.", "另一个终端直接敲 <code>npx flaretask runs list</code> 或 <code>npx flaretask logs &lt;runId&gt;</code> 即可零配置查看。")}</p>
    </section>

    <section class="guide-sec" id="g-deploy">
      <h2><span class="snum">06</span>${t("Deploy Dual-Engine to your own Cloudflare", "一条命令部署双引擎到你自己的 Cloudflare")}</h2>
      <p>${t("Signs in, provisions Workers + Companion Executor + Containers + D1 + R2 + Queues, verifies <code>21 × 2 = 42</code> on the cloud, and promotes live. Set <code>runtime: \"auto\"</code> in <code>task.config.ts</code> to route I/O tasks to Workers automatically.", "自动完成授权与全套资源创建（含 I/O 伴生 Worker 与按需容器），云端跑通 <code>21 × 2 = 42</code> 算术自检后切流量。在 <code>task.config.ts</code> 配 <code>runtime: \"auto\"</code> 即可开启双引擎自动路由。")}</p>
      ${codeBlock(deployCmd, "sh", zh)}
    </section>

    <section class="guide-sec" id="g-hybrid">
      <h2><span class="snum">07</span>${t("Need GPUs or private VPC access? Attach a runner", "需要 GPU 或访问内网数据库？挂载自有执行器")}</h2>
      <p>${t("Zero inbound ports. The agent dials out over encrypted WSS to your Cloudflare control plane, with optional hardened Docker isolation.", "无需暴露公网端口，Agent 通过单条出站 WSS 连接同一个 Cloudflare 控制面，支持加固 Docker 沙箱。")}</p>
      ${codeBlock("npx @flaretask/cli agent start", "sh", zh)}
    </section>

    <section class="guide-sec" id="g-limits">
      <h2><span class="snum">08</span>${t("Limits & guarantees at a glance", "工程边界与限制速查")}</h2>
      <div class="table"><table><thead><tr><th>${t("Dimension", "维度")}</th><th>${t("Default / Limit", "默认规格 / 上限")}</th><th>${t("Behavior & Notes", "行为说明")}</th></tr></thead><tbody>${limitRows(zh).map(([d, v, n]) => `<tr><td><strong>${d}</strong></td><td class="mono-val">${v}</td><td>${n}</td></tr>`).join("")}</tbody></table></div>
      <div class="actions guide-actions">
        <a class="btn primary" href="${doc("quickstart")}">${t("Step-by-step Quickstart", "逐步上手教程")} ${icon("ArrowRight", 16)}</a>
        <a class="btn subtle" href="${doc("deploy")}">${t("Deploy to Cloudflare", "部署到 Cloudflare")}</a>
        <a class="btn subtle" href="${doc()}">${t("Browse all 27 docs", "浏览全部 27 篇文档")}</a>
        <a class="btn subtle" href="https://github.com/flaretask/flaretask" target="_blank" rel="noopener noreferrer">${githubIcon(16)} GitHub</a>
      </div>
    </section>
  </article>
</main>`
}

export function documentation(zh, slug, src) {
  const { doc, t } = loc(zh)
  const overview = slug === "overview",
    i = slugs.indexOf(slug)
  const label = (s) => pages.flatMap((p) => p[2]).find((x) => x[0] === s)?.[zh ? 2 : 1]
  const { html, toc } = article(src, zh)
  const group = pages.find((p) => p[2].some((x) => x[0] === slug))[zh ? 1 : 0]
  return `<main class="doc-shell" id="main"><button id="contents" aria-expanded="false" aria-controls="sidebar">${icon("PanelLeft")} ${t("Documentation", "文档目录")} ${icon("ChevronDown", 15)}</button>
 <aside id="sidebar"><a class="doc-home" href="${doc()}">${icon("BookOpenText", 20)} ${t("Documentation", "开发文档")}<small>v0.4</small></a>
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
  return `<main id="main" class="wrap subpage changes"><div class="eyebrow">${icon("History")} ${t("Changelog", "更新日志")}</div><h1>${t("What’s new", "最新动态")}</h1><div class="entry"><div><b><a href="https://github.com/flaretask/flaretask/releases/tag/v0.4.0">v0.4.0 ${icon("ArrowUpRight", 14)}</a></b><time datetime="2027-01-02">${t("January 2, 2027", "2027 年 1 月 2 日")}</time></div><article><h2>${t("Cloudflare Dual-Engine: $0 I/O wait on Workers + on-demand Containers", "Cloudflare 双引擎：I/O 直跑 Workers 等待零计费 + 容器按需承接重计算")}</h2>
 <p>${t('Set <code>runtime: "auto"</code> in <code>task.config.ts</code> to let FlareTask statically route pure I/O tasks (≤15m, API/AI/webhooks) into a native Companion Cloudflare Worker over private Service Bindings with $0 wall-clock I/O wait, while native addons, <code>child_process</code>, and long-running jobs automatically run in Cloudflare Containers. Also introduces Adaptive Idle Sleep (10s), the <code>lite</code> container tier, <code>ctx.continueAsNew()</code> workflow chaining, and Schedule Circuit Breakers.', '在 <code>task.config.ts</code> 开启 <code>runtime: "auto"</code> 后，FlareTask 会在构建期按任务文件依赖图自动分流：纯 I/O 任务（≤15 分钟、API/AI/Webhook）直跑原生 Cloudflare 伴生 Worker，等待外部响应零计费；原生依赖、<code>child_process</code> 或长任务自动走容器。同步新增 10 秒自适应休眠、<code>lite</code> 轻量档位、工作流 <code>ctx.continueAsNew()</code> 分段续跑与定时任务熔断器。')}</p>
 <a class="btn primary" href="${doc("concepts")}">${t("Read Dual-Engine guide", "查看双引擎原理")} ${icon("ArrowRight")}</a></article></div><div class="entry"><div><b><a href="https://github.com/flaretask/flaretask/releases/tag/v0.3.2">v0.3.2 ${icon("ArrowUpRight", 14)}</a></b><time datetime="2027-01-02">${t("January 2, 2027", "2027 年 1 月 2 日")}</time></div><article><h2>${t("Clean npm scaffolding & zero-config local CLI", "更清爽的 npm 脚手架与零配置本地 CLI")}</h2>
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
