import { icon, loc } from "./theme.mjs"

const products = [
  ["workers", "Workers", "API requests", "接收 API 请求"],
  ["durable-objects", "Durable Objects", "Scheduling & retries", "任务调度与重试"],
  ["containers", "Containers", "Managed execution", "托管执行"],
  ["r2", "R2", "Task bundles & logs", "任务包与日志"],
  ["queues", "Queues", "Run status events", "运行状态事件"],
  ["d1", "D1", "Run history index", "运行记录索引"],
]

export const serviceLink = (slug, label, cls = "", art = "", detail = "") =>
  `<a class="service-link ${cls}" href="https://developers.cloudflare.com/${slug}/" target="_blank" rel="noopener noreferrer">${art}<span>${label}${icon("ArrowUpRight", 13)}</span>${detail ? `<small>${detail}</small>` : ""}</a>`

function serviceGuide(t) {
  return `<nav class="service-guide" aria-label="${t("Cloudflare services used by FlareTask", "FlareTask 使用的 Cloudflare 服务")}">
    ${products.map(([slug, name, en, zh]) => serviceLink(slug, name, "service-ref", "", t(en, zh))).join("")}
  </nav>`
}

// A small pixel-art set for the homepage. Each shape is drawn on an integer grid.
const pixel = (w, h, body, cls) =>
  `<svg class="${cls}" aria-hidden="true" viewBox="0 0 ${w} ${h}" shape-rendering="crispEdges">${body}</svg>`
const repeat = (n, fn) => Array.from({ length: n }, (_, i) => fn(i)).join("")

export const cloudMark = pixel(
  27,
  14,
  `
  <path fill="#ff853c" d="M0 10h2V7h3V6h3V3h2V1h3V0h5v2h2v3h3v3h2v2h2v4H0z"/>
  <path fill="#ffbd61" d="M0 10h2V7h3V6h3V3h2V1h3V0h5v2h-5v1h-2v2h-1v4H5v1H3v2H0z"/>
  <path fill="#f95827" d="M4 12h11v-1h4V8h2V6h3v3h2v1h1v4H4z"/>`,
  "cloud-mark",
)

const terminal = pixel(
  62,
  52,
  `
  <path fill="#17182b" d="M6 46h50v2h4v2H3v-2h3z"/>
  <path fill="#403e6b" d="M22 36h18v6h6v3H16v-3h6z"/>
  <path fill="#9396c9" d="M24 36h13v6H24zM18 42h26v1H18z"/>
  <path fill="#242340" d="M23 36h16v3H23z"/>
  <path fill="#555683" d="M7 3h48v2h2v30h-2v2H7v-2H5V5h2z"/>
  <path fill="#b9c0f1" d="M7 2h46v1h2v2h1v26H6V5h1z"/>
  <path fill="#f3efff" d="M8 2h45v1H8v2H6v25H5V5h1V3h2z"/>
  <path fill="#8189c4" d="M6 30h50v5H6zM53 4h2v26h-2z"/>
  <path fill="#272640" d="M10 5h41v1h2v22H9V6h1z"/>
  <path fill="#12182c" d="M11 7h40v19H11z"/>
  <path fill="#252d50" d="M11 7h23v1h-3v2h-3v2h-4v2h-4v2h-4v2h-5z"/>
  <path fill="#ff9552" d="M15 11h2v2h2v2h2v2h-2v2h-2v2h-2v-3h2v-4h-2z"/>
  <path fill="#89abff" d="M24 11h12v2H24zM27 16h5v2h-5z"/>
  <path fill="#90e5d6" d="M38 11h7v2h-7zM34 16h9v2h-9z"/>
  <path fill="#fff2d5" d="M24 21h6v2h-6z"/>
  <path fill="#383558" d="M48 32h5v2h-5zM10 32h9v1h-9z"/>
  <path fill="#80ffd4" d="M49 32h3v1h-3z"/>
  <path fill="#6d70a0" d="M12 42h38v2h2v2h2v3H8v-3h2v-2h2z"/>
  <path fill="#cdd0f6" d="M12 42h38v2h2v2h2v1H8v-1h2v-2h2z"/>
  <path fill="#676c9b" d="M13 43h36v1H13zM11 45h40v1H11z"/>
  ${repeat(9, (i) => `<path fill="#ccd4ff" d="M${14 + i * 4} 43h1v3h-1z"/>`)}
  <path fill="#efedff" d="M24 45h14v1H24z"/>`,
  "pixel-terminal",
)

const controller = pixel(
  80,
  64,
  `
  <path fill="#382837" d="M14 56h52v2h6v2H8v-2h6z"/>
  ${repeat(10, (i) => `<path fill="#9f5639" d="M${15 + i * 5} 54h3v6h-3z"/><path fill="#ffab58" d="M${15 + i * 5} 58h3v1h-3z"/>`)}
  <path fill="#41375d" d="M12 44h56v11h-2v2H14v-2h-2z"/>
  <path fill="#78628a" d="M12 46h56v6H12z"/>
  <path fill="#c2795a" d="M20 38h40v2h3v2h3v2h3v6H11v-6h3v-2h3v-2h3z"/>
  <path fill="#2c283f" d="M21 39h38v2h3v2h3v2h2v3H13v-3h2v-2h3v-2h3z"/>
  <path fill="#ff813f" d="M21 44h38v2H21zM11 49h58v2H11zM15 53h3v2h-3zM20 53h3v2h-3zM56 53h10v1H56z"/>
  <path fill="#ffce75" d="M20 49h40v1H20zM15 53h3v1h-3z"/>
  <g class="flow-cloud">
    <path fill="#ef5524" d="M8 24h2v-4h4v-3h5v-2h6v-4h3V7h4V4h5V2h11v2h6v3h3v4h3v6h6v2h4v4h3v10h-3v4h-4v2H14v-2h-4v-4H8z"/>
    <path fill="#ff8937" d="M8 24h2v-4h4v-3h5v-2h6v-4h3V7h4V4h5V2h11v2h6v3h3v4h3v6h6v2h4v4h2v7h-4v3h-6v2H16v-2h-4v-3H8z"/>
    <path fill="#ffb446" d="M9 23h2v-4h4v-2h4v-2h6v-4h3V7h4V4h5V2h11v2h6v4h-5v3H39v3h-5v4h-4v6h-9v3H10zM52 23h3v-4h5v-2h6v3h-5v2h-6v3h-3z"/>
    <path fill="#ffe28c" d="M25 15v-4h3V7h4V4h5V2h11v2h5v2H38v2h-5v3h-3v5h-2v5h-3zM11 20h3v-3h5v-2h6v3h-5v2h-5v3h-4z"/>
    <path fill="#ffdb69" d="M30 31h11v-2h12v2h-8v2H30z"/>
  </g>
  <g class="flow-stars" fill="#ffcf79"><path d="M9 5h1v2h2v1h-2v2H9V8H7V7h2zM70 8h1v2h2v1h-2v2h-1v-2h-2v-1h2zM3 33h2v2H3zM77 29h1v1h-1zM62 3h1v1h-1z"/></g>`,
  "pixel-coordinator",
)

// Three independent managed slots. The two faces and stepped edges share a pixel grid.
const boxArt = `
  <path fill="#322e57" d="M0 8h3V6h4V4h4V2h4V0h4v2h4v2h4v2h4v2h3v19h-4v2h-4v2h-4v2h-4v2h-3v-2h-4v-2H7v-2H3v-2H0z"/>
  <path fill="#c0bafa" d="M0 8h3V6h4V4h4V2h4V0h4v2h4v2h4v2h4v2h3v2h-4v2h-4v2h-4v2h-4v2h-3v-2h-4v-2H7v-2H3v-2H0z"/>
  <path fill="#ebe6ff" d="M0 8h3V6h4V4h4V2h4V0h4v2h-3v2h-4v2H8v2H4v2H0z"/>
  <path fill="#948dda" d="M0 10h3v2h4v2h4v2h4v2h2v15h-2v-2h-4v-2H7v-2H3v-2H0z"/>
  <path fill="#615fab" d="M18 18h1v-2h4v-2h4v-2h4v-2h3v15h-3v2h-4v2h-4v2h-4v2h-1z"/>
  <path fill="#555595" d="M2 13h2v11H2zM6 15h2v11H6zM10 17h2v11h-2zM14 19h1v11h-1z"/>
  <path fill="#cec9ff" d="M4 13h1v11H4zM8 15h1v11H8zM12 17h1v11h-1z"/>
  <path fill="#38396c" d="M20 19h3v-2h4v-2h4v9h-4v2h-4v2h-3z"/>
  <path fill="#7779c3" d="M25 17h1v10h-1zM20 26h3v1h-3zM28 22h3v1h-3z"/>
  <path class="flow-led" fill="#73efc3" d="M21 20h2v3h-2zM28 17h2v3h-2z"/>
  <path fill="#8e88cb" d="M8 7h3v2h4v2h4v2h-4v-1h-3v-2H8zM15 4h4v2h4v2h2v2h-4V8h-4V6h-2z"/>`
export const containerMark = pixel(34, 35, boxArt, "container-mark")
const box = (x, y) => `<g class="container-slot" transform="translate(${x} ${y})">${boxArt}</g>`
const containers = pixel(
  72,
  63,
  `
  <path fill="#282443" d="M8 54h55v4h-8v3H15v-3H8z"/>
  ${box(1, 25)}${box(37, 25)}${box(19, 3)}`,
  "pixel-containers",
)

const server = pixel(
  24,
  48,
  `
  <path fill="#202035" d="M1 44h22v3H1z"/>
  <path fill="#4a4976" d="M3 4h2V2h14v2h2v2h2v37h-2v2H3v-2H1V6h2z"/>
  <path fill="#b1a8ea" d="M3 4h2V2h14v2h2v2h2v1H1V6h2z"/>
  <path fill="#7e7db8" d="M1 7h22v34H1z"/>
  <path fill="#cccafa" d="M1 7h1v34H1zM5 2h14v1H5z"/>
  <path fill="#66659d" d="M21 7h2v34h-2z"/>
  ${repeat(
    3,
    (i) => `<g transform="translate(0 ${i * 9})">
    <path fill="#25243e" d="M3 9h18v8H3z"/>
    <path fill="#393b64" d="M4 10h16v5H4z"/>
    <path fill="#161d36" d="M5 12h2v2H5zM8 12h2v2H8zM11 12h2v2h-2z"/>
    <path fill="#69e7bb" class="flow-led" d="M16 12h3v2h-3z"/></g>`,
  )}
  <path fill="#464774" d="M3 36h18v4H3z"/>
  <path fill="#c2c5ef" d="M5 37h6v1H5z"/>
  <path fill="#52e1b0" d="M17 37h2v2h-2z"/>`,
  "pixel-server",
)

// The four leaves are peers. Each task type has three independent example runs.
const taskTypes = [
  [
    "Resize image",
    "缩放图片",
    `<path fill="#b1efd8" d="M2 3h20v18H2z"/><path fill="#486b9d" d="M4 5h16v14H4z"/>
    <path fill="#8dc9ed" d="M4 5h16v3H4zM4 8h7v4H4z"/><path fill="#fff2a9" d="M6 7h4v4H6z"/>
    <path fill="#4bc693" d="M4 16h3v-2h3v2h3v3H4z"/><path fill="#91f2c5" d="M10 17h2v-3h2v-3h3v3h2v2h1v3H10z"/>
    <path fill="#639eaa" d="M2 20h20v2H2zM21 5h2v15h-2z"/>`,
  ],
  [
    "Export report",
    "导出报表",
    `<path fill="#9394dc" d="M5 2h11v2h2v2h2v2h1v15H5z"/><path fill="#e2dbff" d="M4 1h11v2h2v2h2v2h1v14H4z"/>
    <path fill="#afabfb" d="M14 1h2v2h2v2h2v3h-6zM6 5h6v2H6zM6 9h4v1H6z"/>
    <path fill="#835fd1" d="M7 14h2v4H7zM11 10h2v8h-2zM15 12h2v6h-2z"/>`,
  ],
  [
    "Send email",
    "发送邮件",
    `<path fill="#c38444" d="M1 5h22v15H1z"/><path fill="#ffb64f" d="M1 6h21v12H1z"/>
    <path fill="#ffda87" d="M1 17h3v-2h3v-2h3v-2h4v2h3v2h3v2h3v1H1z"/>
    <path fill="#d68037" d="M1 6h22v3h-3v2h-3v2h-3v2h-4v-2H7v-2H4V9H1z"/>
    <path fill="#fff0b8" d="M1 5h22v2h-3v2h-3v2h-3v2h-4v-2H7V9H4V7H1z"/>`,
  ],
  [
    "Encode video",
    "视频转码",
    `<path fill="#8e5588" d="M1 3h22v19H1z"/><path fill="#ef99bd" d="M1 2h22v18H1z"/>
    <path fill="#522f60" d="M5 4h14v14H5zM2 4h2v2H2zM2 8h2v2H2zM2 12h2v2H2zM2 16h2v2H2zM20 4h2v2h-2zM20 8h2v2h-2zM20 12h2v2h-2zM20 16h2v2h-2z"/>
    <path fill="#ffe1dc" d="M10 7h2v1h2v2h2v2h-2v2h-2v1h-2z"/>`,
  ],
]
// Bound the simulated backlog even if every self-hosted runner is disconnected.
const queueLimit = 12

// The application is a caller, separate from the optional execution servers.
const website = pixel(
  60,
  50,
  `
  <path fill="#1c1d35" d="M2 44h56v4H2z"/>
  <path fill="#585686" d="M4 3h47v2h3v33h-3v3H4v-3H1V6h3z"/>
  <path fill="#b4bcf8" d="M4 2h45v2h3v33H2V5h2z"/>
  <path fill="#eff1ff" d="M4 2h45v1H4v2H3v29H1V5h3z"/>
  <path fill="#242846" d="M5 11h44v23H5z"/>
  <path fill="#363d64" d="M5 11h44v5H5zM5 16h10v18H5z"/>
  <path fill="#696eb1" d="M7 6h3v3H7zM12 6h3v3h-3zM17 6h3v3h-3z"/>
  <path fill="#787db8" d="M8 19h4v2H8zM8 23h4v2H8zM8 27h4v2H8z"/>
  <path fill="#f1e7ff" d="M25 6h20v3H25z"/>
  <path fill="#78d9ea" d="M19 19h8v2h-8zM22 23h11v2H22zM19 27h5v2h-5z"/>
  <path fill="#ffa463" d="M29 19h7v2h-7zM26 27h5v2h-5z"/>
  <path fill="#7376b2" d="M38 20h19v2h2v23h-2v2H38v-2h-2V22h2z"/>
  <path fill="#e0dfff" d="M37 20h18v2H38v22h-2V22h1z"/>
  <path fill="#303450" d="M39 23h17v5H39zM39 30h17v5H39zM39 37h17v5H39z"/>
  <path fill="#9b9cd5" d="M41 25h6v1h-6zM41 32h6v1h-6zM41 39h6v1h-6z"/>
  <path fill="#69f2bf" class="source-led" d="M51 24h3v3h-3zM51 31h3v3h-3zM51 38h3v3h-3z"/>
`,
  "pixel-website",
)

// The SVG follows the changing cloud width. The scheduler and task tree stay anchored.
function cloudBoundary() {
  const outline =
    "M92 368C36 368 3 330 3 275V168Q3 110 53 90C54 45 109 16 154 43C197 -8 299 -10 359 25C411 -3 474 16 487 51C526 50 549 90 549 130V284C549 334 510 368 465 368Z"
  return `<svg class="cloud-boundary" aria-hidden="true" viewBox="0 0 552 372" preserveAspectRatio="none">
    <defs>
      <linearGradient id="cloud-sky" x1="0" y1="0" x2="0" y2="1">
        <stop stop-color="#ff8d44" stop-opacity=".18"/>
        <stop offset=".55" stop-color="#ed7740" stop-opacity=".07"/>
        <stop offset="1" stop-color="#f68a50" stop-opacity=".045"/>
      </linearGradient>
    </defs>
    <path d="${outline}" fill="url(#cloud-sky)" stroke="currentColor" vector-effect="non-scaling-stroke" stroke-width="1.5"/>
  </svg>`
}

// All paths start at the same scheduler. The bottom two branches mirror the top two.
function taskEdge(index) {
  const height = index === 0 || index === 3 ? 90 : 30
  const path = `M0 ${height} H54 Q62 ${height} 62 ${height - 8} V8 Q62 0 70 0 H100`
  return `<svg aria-hidden="true" class="task-edge" viewBox="0 0 100 ${height}" preserveAspectRatio="none" fill="none">
    <path d="${path}" vector-effect="non-scaling-stroke" stroke="currentColor" stroke-width="1.6"/>
    <path d="${path}" class="task-packet" pathLength="100" stroke-linecap="round" stroke-dasharray=".01 99.99" stroke-width="6"/>
  </svg>`
}

const taskTree = (
  t,
) => `<div class="task-tree" role="list" aria-label="${t("Independent tasks", "独立任务")}">
  ${taskTypes
    .map(([en, zh, art], i) => {
      const name = t(en, zh)
      return `<div class="task-branch" role="listitem" data-state="idle">
      ${taskEdge(i)}
      <div class="task-card">
        ${pixel(24, 24, art, "task-icon")}
        <div class="task-name">${name}</div>
        <span class="task-state">${t("Ready", "待命")}</span>
        <div class="task-count" hidden><b>0</b>/<span>0</span></div>
        <progress aria-label="${name}" value="0" max="1"></progress>
      </div>
    </div>`
    })
    .join("")}
</div>`

function executionPool(t) {
  const ctl = (step, ic, label) =>
    `<button type="button" data-scale="${step}" aria-label="${label}" title="${label}">${icon(ic, 16)}</button>`
  return `<div class="server-zone">
    ${serviceLink("containers", "Containers", "managed-node", containers)}
    <div class="pool-node" inert>
      <div class="zone-label">
        <div class="fleet">
          ${repeat(4, (i) => `<div class="machine"${i > 1 ? " hidden" : ""}>${server}</div>`)}
          <div class="empty-rack" hidden>${server}</div>
        </div>
        ${t("Your servers", "自有服务器")}
      </div>
      <div class="scale" role="group" aria-label="${t("Simulated servers", "模拟服务器")}">
        ${ctl(-1, "Minus", t("Remove a server", "减少一台服务器"))}
        <span aria-live="polite" aria-atomic="true"><b data-servers>2</b><span data-unit>${t(" online", " 台在线")}</span></span>
        ${ctl(1, "Plus", t("Add a server", "增加一台服务器"))}
      </div>
    </div>
    ${taskTree(t)}
  </div>`
}

function deployment(t) {
  return `<div class="flow" data-phase="ready" data-mode="managed">
    <div class="flow-head">
      <div class="flow-copy">
        <h2 id="architecture-heading">${t("Dispatch diagram", "任务调度示意图")}</h2>
        <div class="flow-description">
          <p class="managed-copy">${t("Cloudflare schedules and runs every task. No servers required.", "默认由 Cloudflare 调度并执行所有任务，无需自备服务器。")}</p>
          <p class="hosted-copy">${t("Cloudflare schedules every task. Your servers run the code.", "Cloudflare 统一调度任务，由自有服务器执行代码。")}</p>
        </div>
      </div>
      <div class="destinations" role="group" aria-label="${t("Execution mode in this demo", "演示执行方式")}">
        <button type="button" data-executor="managed" aria-pressed="true">${icon("Cloud", 17)}Cloudflare</button>
        <button type="button" data-executor="self-hosted" aria-pressed="false">${icon("Server", 16)}${t("Self-hosted", "自托管")}</button>
      </div>
    </div>
    <div class="dispatch-scene">
      <div class="source-node">
        ${website}
        <strong>${t("Your app", "你的应用")}</strong>
        <small>${t("Website, API, or Worker", "网站、API 或 Worker")}</small>
        <span>${t("Sent", "已发")} <b data-sent>0</b></span>
      </div>
    <div class="network">
      <div class="request-route" aria-hidden="true"><i class="request-packet"></i></div>
      ${serviceLink("workers", "Workers", "gateway-link")}
      <div class="cloud-zone">
        ${cloudBoundary()}
        <div class="zone-label">${cloudMark}Cloudflare</div>
        <div class="brain-node">
          ${controller}
          <strong>${t("Scheduler", "调度器")}</strong>
          ${serviceLink("durable-objects", "Durable Objects", "scheduler-link")}
          <div class="queue-node">
            <div>${t("Task queue", "任务队列")} <b data-waiting>0</b></div>
            <div class="queue-meter" aria-hidden="true">${repeat(queueLimit, () => "<i></i>")}</div>
          </div>
        </div>
      </div>
      ${executionPool(t)}
    </div>
    </div>
    <div class="simulation">
      <div class="demo-actions"><button class="run-batch" data-batch type="button" aria-describedby="architecture-heading">
        ${icon("Play", 14)}${icon("Pause", 14)}<span>${t("Play diagram", "播放示意图")}</span>
      </button>
      <button class="reset-demo" data-reset type="button" disabled aria-describedby="architecture-heading" aria-label="${t("Reset demo", "重置演示")}" title="${t("Reset demo", "重置演示")}">${icon("RotateCcw", 15)}</button></div>
      <div class="counts" role="group" aria-label="${t("Task status", "任务状态")}">
        <span><b data-queued>0</b> ${t("queued", "排队")}</span>
        <span><b data-active>0</b> <span data-active-label>${t("running", "运行")}</span></span>
        <span><b data-finished>0</b> ${t("done", "完成")}</span>
      </div>
    </div>
    <p class="flow-status" role="status">${t("Your app sends tasks continuously. Three containers run them in parallel in this demo.", "演示中，应用持续发送任务，三个 Cloudflare 容器并行执行。")}</p>
    <ol class="plain-steps managed-steps" aria-label="${t("Four steps on Cloudflare", "Cloudflare 全托管四步流程")}">
      <li><span class="step-num">1</span><div><strong>${t("Your app triggers a task", "你的应用发起任务")}</strong><p>${t("Next.js or any backend sends one HTTP request and gets a runId back immediately—never blocking the user.", "Next.js 或任意后端发一条 HTTP 请求，立刻拿到 runId 返回，页面绝不卡顿。")}</p></div></li>
      <li><span class="step-num">2</span><div><strong>${t("Cloudflare queues & schedules", "Cloudflare 负责排队与调度")}</strong><p>${t("A Worker verifies your key while Durable Objects enforce queue concurrency limits, cron schedules, and retries.", "Worker 校验密钥，Durable Object 严格管住队列并发上限、Cron 定时与重试计划。")}</p></div></li>
      <li><span class="step-num">3</span><div><strong>${t("Containers wake and run in parallel", "容器按需唤醒并行执行")}</strong><p>${t("Cloudflare Containers boot Node.js 24 slots to run real npm packages, then sleep after 60s idle at zero compute cost.", "Cloudflare Containers 拉起 Node.js 24 实例并行跑真实 npm 代码，闲置 60 秒自动休眠不花钱。")}</p></div></li>
      <li><span class="step-num">4</span><div><strong>${t("Logs & large outputs land in R2", "日志与大结果自动落盘")}</strong><p>${t("Streams, artifacts, and >128 KB outputs persist to R2 automatically while D1 indexes history for the Dashboard.", "运行日志与超过 128 KB 的返回值自动存进 R2，D1 保存查询索引供控制台随时回看。")}</p></div></li>
    </ol>
    <ol class="plain-steps hosted-steps" aria-label="${t("Four steps with self-hosted runners", "自有服务器混合模式四步流程")}">
      <li><span class="step-num">1</span><div><strong>${t("Your app triggers with a target pool", "应用照常发任务，指定执行池")}</strong><p>${t("The SDK call stays identical—simply tag GPU or private-network jobs with a self-hosted pool.", "业务代码调用方式完全不变，只需给需要 GPU 或内网访问的任务标上自托管执行池。")}</p></div></li>
      <li><span class="step-num">2</span><div><strong>${t("Your agent dials out over WSS", "自有机器主动外连，不用开端口")}</strong><p>${t("Run flaretask agent start on your host. It opens one outbound encrypted WebSocket—zero inbound firewall ports.", "你的服务器运行 flaretask agent start，通过单条加密 WSS 主动连上 Cloudflare，无需暴露公网 IP。")}</p></div></li>
      <li><span class="step-num">3</span><div><strong>${t("Verified bundle runs in isolation", "校验拉包，在隔离环境运行")}</strong><p>${t("The agent pulls the SHA-256 verified bundle from R2 and runs it in an isolated process or Docker sandbox next to your DB or GPU.", "Agent 从 R2 拉取带 SHA-256 校验的任务包，在隔离进程或 Docker 容器中直连你的内网库与显卡。")}</p></div></li>
      <li><span class="step-num">4</span><div><strong>${t("Unified retries, logs & approvals", "重试、日志、审批仍统一托管")}</strong><p>${t("Timeouts, DLQ webhooks, workflow approvals, and the browser Dashboard all work identically from one control plane.", "超时强杀、死信告警 Webhook、工作流审批暂停与 Dashboard 监控全部复用同一个控制面。")}</p></div></li>
    </ol>
    ${serviceGuide(t)}
  </div>`
}

export function architecture(zh) {
  const { t, doc } = loc(zh)
  return `<section class="wrap architecture" id="how-it-works" aria-labelledby="architecture-heading">
    ${deployment(t)}
    <dl class="spec-strip" aria-label="${t("FlareTask architecture summary", "FlareTask 技术栈摘要")}">
      <div><dt>${t("Runtime", "执行运行时")}</dt><dd>Node.js 24 · npm</dd></div>
      <div><dt>${t("Control plane", "控制面")}</dt><dd>Workers + SQLite DO</dd></div>
      <div><dt>${t("Storage", "持久化存储")}</dt><dd>R2 + D1 + Queues</dd></div>
      <div><dt>${t("Connect", "接入方式")}</dt><dd>TS SDK / HTTP / CLI</dd></div>
      <div><dt>${t("Runs on", "执行环境")}</dt><dd>${t("Cloudflare / Self-Hosted", "Cloudflare / 自托管")}</dd></div>
    </dl>
    <div class="ops" id="publish-tasks">
      <div><h2>${t("One command to deploy.", "一条命令发布任务。")}</h2>
      <div class="publish-cli">${terminal}<div class="deploy-line block"><span aria-hidden="true">$</span><code>npm run deploy</code>
          <button data-copy aria-label="${t("Copy deploy command", "复制发布命令")}" title="${t("Copy deploy command", "复制发布命令")}">${icon("Copy", 14)}</button></div></div></div>
      <div><p>${t("Run this in your starter folder. Sign in to Cloudflare and confirm the account and tasks. FlareTask sets up the resources, runs a test and publishes your tasks. Use the same command for updates. Cloudflare charges may apply.", "在入门项目文件夹里执行这条命令。登录 Cloudflare，确认账号和任务清单后，FlareTask 会准备资源、执行测试并发布任务。以后更新任务也用这条命令。Cloudflare 可能收取费用。")}</p>
      <div class="ops-links">
      <a href="${doc("deploy")}">${t("Deploy tasks", "发布任务")} ${icon("ArrowRight", 15)}</a>
      <a href="${doc("runners")}">${t("Compare execution pools", "了解执行池")} ${icon("ArrowRight", 15)}</a>
      </div></div>
    </div>
  </section>`
}
