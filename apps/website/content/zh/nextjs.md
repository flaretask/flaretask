# 接入 Next.js（前后端完整示例）

这一篇带你用最少的代码跑通 Next.js App Router 全栈闭环：**前端点击按钮 → Server Action 触发后台任务 → 页面每 1.5 秒自动刷新进度且不卡顿 → 任务跑完直接展示结果**。所有代码均可直接复制运行，不依赖任何外部数据库。

## 1. 先选一种目录放你的任务代码

下面两种放法任选其一，后文的 Next.js 页面和 Server Action 代码完全通用：

### 方式 A：继续用刚才独立的 `my-jobs` 文件夹 *（最快，立刻能跑）*

如果你已经按[部署到 Cloudflare](./deploy)在 `my-jobs` 里把 `report.summary` 部署上线了：
1. 在你的 **Next.js 项目**里只需安装轻量的客户端 SDK：

```sh
npm install @flaretask/sdk
```

2. 回到 `my-jobs` 运行 `npm run env`，把打印出的 `TASK_PLATFORM_API_URL` 和 `TASK_PLATFORM_API_KEY` 粘贴进 Next.js 项目的 `.env.local`（上线 Vercel 时同样填进环境变量面板）。

### 方式 B：把 `workers/` 直接放进 Next.js 仓库里 *（单仓库 + 自动共享类型）*

如果你希望网站代码和后台任务放在同一个 Git 仓库里维护：
1. 在你的 **Next.js 项目**根目录（本地使用 Node.js 24 运行 CLI）安装 SDK、Zod 和命令行工具：

```sh
npm install @flaretask/sdk zod
npm install --save-dev @flaretask/cli
```

> [!TIP] 已在用 Zod 3、使用 pnpm，或遇到 `npm audit` 提示？
> - `@flaretask/sdk` 同时兼容 **Zod 3** 和 **Zod 4**，直接复用项目已有版本即可；显式声明 `zod` 能保证 pnpm / Yarn PnP 下 `workers/` 中的 `import { z } from "zod"` 正常解析。
> - 如果 `npm audit` 提示 Cloudflare Miniflare/Wrangler 传递依赖 `ws` 的高危告警，只需在 `package.json` 加上 `"overrides": { "ws": "8.23.4" }` 再重新 `npm install`（**不要**执行 `npm audit fix --force`，以免把 `@flaretask/cli` 降级到旧版）。

2. 在 Next.js 项目根目录新建 `workers/report.ts`：

```ts
import { schemaTask } from "@flaretask/sdk"
import { z } from "zod"

export const summary = schemaTask({
  id: "report.summary",
  schema: z.object({
    rows: z.array(z.number().finite()).min(1),
  }),
  async run({ rows }, ctx) {
    ctx.logger.info("Calculating report", { count: rows.length })
    const sum = rows.reduce((acc, n) => acc + n, 0)
    return { count: rows.length, mean: (sum / rows.length).toFixed(2) }
  },
})
```

3. 直接在 Next.js 项目里启动**本地开发服务器**，无需登录 Cloudflare 账号、无需提前发布到生产环境即可本地热重载联调：

```sh
npx flaretask dev --write-env .env.local
```

它会在本地 `http://127.0.0.1:8787` 启动完整的任务调度器与可视化控制台，自动把本地连接变量写入 `.env.local`，并在你修改保存 `workers/` 代码时毫秒级热更新版本（不会因保存文件而误触发真实任务）。在另一个终端里直接运行 `npx flaretask runs list` 或 `npx flaretask logs <runId>` 也会自动连接当前本地服务与 `.env.local`，无需手动导出环境变量。

等本地开发完成准备正式上线时，再一键部署到 Cloudflare：

```sh
npx flaretask deploy
npx flaretask env --write .env.production.local
```

*（小技巧：可以把 `"tasks:dev": "flaretask dev --write-env .env.local"`、`"tasks:deploy": "flaretask deploy"` 和 `"tasks:dashboard": "flaretask dashboard"` 加进 Next.js 的 `package.json` `scripts` 里，平时开发和上线更顺手。）*

## 2. 编写服务端 Server Actions（`app/actions.ts`）

在 Next.js 项目新建 `app/actions.ts`。一个函数负责发起后台任务并立即返回 `runId`；另一个函数使用 `runs.retrieveOutput` 根据 `runId` 查询最新状态与结果（同时兼容小体积内联结果与超过 128 KB 的 R2 大对象结果）：

```ts
"use server"

import { runs, tasks } from "@flaretask/sdk"

export async function startReportAction() {
  const handle = await tasks.trigger("report.summary", {
    rows: [12, 24, 48],
  })
  return { runId: handle.runId }
}

export async function getReportStatusAction(runId: string) {
  const { status, output, error } = await runs.retrieveOutput<{
    count: number
    mean: string
  }>(runId)

  return {
    status,
    output,
    error: error?.message ?? null,
  }
}
```

> [!TIP] 想要完整的 TypeScript 参数自动补全？
> 如果你选了方式 B（任务在同一个仓库里），只需在文件顶部加一行 `import type { summary } from "../workers/report"`（`import type` 只在编译期做类型检查，绝不会把后台任务代码打包进 Next.js 接口），然后写成 `tasks.trigger<typeof summary>("report.summary", { rows: [12, 24, 48] })` 即可获得完整的输入类型校验！

## 3. 编写前端按钮与进度组件（`app/report-demo.tsx`）

新建一个前端组件：点击按钮启动任务，随后每隔 1.5 秒自动轮询一次进度，完成后立即展示平均值：

```tsx
"use client"

import { useEffect, useState } from "react"
import { getReportStatusAction, startReportAction } from "./actions"

export function ReportDemo() {
  const [runId, setRunId] = useState<string | null>(null)
  const [status, setStatus] = useState<string>("idle")
  const [mean, setMean] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  async function handleStart() {
    setStatus("starting")
    setMean(null)
    setError(null)
    const res = await startReportAction()
    setRunId(res.runId)
    setStatus("queued")
  }

  useEffect(() => {
    if (!runId || ["succeeded", "failed", "cancelled"].includes(status)) return

    const timer = setInterval(async () => {
      const next = await getReportStatusAction(runId)
      setStatus(next.status)
      if (next.output) setMean(next.output.mean)
      if (next.error) setError(next.error)
    }, 1500)

    return () => clearInterval(timer)
  }, [runId, status])

  const busy = ["starting", "queued", "leased", "running", "retry_wait"].includes(status)

  return (
    <div style={{ padding: 24, border: "1px solid #333", borderRadius: 12 }}>
      <button onClick={handleStart} disabled={busy}>
        {busy ? "Cloudflare 正在后台计算…" : "生成报表"}
      </button>
      {runId && <p>运行编号：<code>{runId}</code>（当前状态：{status}）</p>}
      {mean && <p>计算完成！平均值：<strong>{mean}</strong></p>}
      {error && <p>执行出错：{error}</p>}
    </div>
  )
}
```

把 `<ReportDemo />` 放进你的 `app/page.tsx`，启动 Next.js 的 `npm run dev` 并点击**生成报表**，你就能亲眼看到状态从 `queued` → `running` → `succeeded`（平均值 **28.00**）流畅走完！

## 4. Next.js 开发的 3 条必知避坑守则

1. **绝不要给 `TASK_PLATFORM_API_KEY` 加 `NEXT_PUBLIC_` 前缀。** 它必须只留在服务端环境变量中。
2. **不要在 `workers/` 任务文件里导入 `next/headers`、`next/cookies` 或 `next/cache`。** 后台任务是在 Cloudflare 容器里异步执行的，那时用户的浏览器请求早已结束。请在 Server Action 里先读出当前登录用户的 `userId` 等普通数据，再作为参数传给 `tasks.trigger(...)`。
3. **正式上线时把 `runId` 存进你的业务数据库。** 把 `runId` 关联保存在你的订单或报表记录上，这样用户刷新网页也不会丢进度，同时查进度时还能顺便校验「当前登录用户确实拥有这条记录」。

> [!DETAILS] 进阶实战：正式上线时如何加上权限校验与防连点重复提交？
> 接入 Prisma、Drizzle 或 Supabase 后，建议在 Server Action 里从数据库读取当前用户有权访问的数据，并加上 `idempotencyKey`（幂等键），防止用户手快连点两次按钮生成两份重复任务：
>
> ```ts
> "use server"
>
> import { runs, tasks } from "@flaretask/sdk"
> import type { summary } from "../workers/report"
>
> export async function triggerUserReport(userId: string, reportId: string, rows: number[]) {
>   const handle = await tasks.trigger<typeof summary>(
>     "report.summary",
>     { rows },
>     {
>       idempotencyKey: `report:${userId}:${reportId}`,
>       idempotencyKeyTTL: "24h",
>     },
>   )
>   // 在这里把 handle.runId 存入你自己的数据库（与 userId、reportId 绑定）
>   return { runId: handle.runId }
> }
>
> export async function getUserReportStatus(ownedRunId: string) {
>   // 先从你自己的数据库确认当前登录用户拥有这个 ownedRunId，再查询详情
>   const { status, output } = await runs.retrieveOutput(ownedRunId)
>   return { status, output }
> }
> ```
