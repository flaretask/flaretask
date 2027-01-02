# 从 Trigger.dev 迁移到 FlareTask

FlareTask 的 SDK 设计保持了 TypeScript 开发者最直觉的写法（`task`、`schemaTask`、`queue`、`schedules.task`、`tasks.trigger`、`runs.retrieve`）。把一个现有的 Trigger.dev v3 任务迁移到你自己的 Cloudflare 账号上，通常只需要改一行包名和少量长休眠写法。

## 1. 核心概念与写法对照表

| Trigger.dev v3 常见写法 | FlareTask 对应写法 | 迁移时留意这一处差异 |
| --- | --- | --- |
| `task({ id, run })` | `@flaretask/sdk` 的 `task({ id, run })` | 结构一致；上下文 `ctx` 作为第二个参数 `run(payload, ctx)` 传入 |
| `schemaTask({ id, schema, run })` | `schemaTask({ id, schema, run })` | 同时兼容 Zod 3 和 Zod 4 |
| `queue({ name, concurrencyLimit })` | `queue({ name, concurrencyLimit })` | 完全一致；单客户并发限流直接配在任务的 `concurrency: { key, limit }` 上 |
| `schedules.task({ id, cron, run })` | `schedules.task({ id, cron: { pattern, timezone }, run })` | 执行 `flaretask deploy` 时自动按代码同步启用或停用计划 |
| `tasks.trigger<typeof myTask>(id, payload)` | `tasks.trigger<typeof myTask>(id, payload, options)` | 返回 `{ id, runId, releaseId, deduplicated }` |
| `myTask.triggerAndWait(payload)` | 在 [`workflow()`](./workflows) 中用 **`await ctx.run(子任务, payload)`** *（普通 `task` 仍支持 `triggerAndWait`）* | `workflow()` + `ctx.run` 在等待子任务期间会自动释放父容器名额！ |
| `wait.for({ hours: 24 })` / Waitpoints | 在 `workflow()` 中用 **`await ctx.sleep("24h")`**、**`ctx.waitForEvent`**、**`ctx.waitForApproval`** | 等待状态持久保存在 Durable Objects 中，休眠期间零容器开销 |
| `AbortTaskRunError` / `retry.onThrow` | `@flaretask/sdk` 同名导出 | 导入即可原样使用 |
| Trigger.dev 云端环境变量 | [FlareTask 运行时密钥](./secrets)（`npm run dashboard` → **Secrets** 或 `flaretask secrets sync`） | AES-256-GCM 加密保存在你自己的 Cloudflare D1 数据库中 |

## 2. 任务代码迁移示例

建议先挑一个没有扣费或群发副作用的计算/同步任务做对照验证。只需把导入包名替换为 `@flaretask/sdk`：

```ts
import { queue, schemaTask } from "@flaretask/sdk"
import { z } from "zod"

const reports = queue({ name: "reports", concurrencyLimit: 4 })

export const summary = schemaTask({
  id: "report.summary",
  schema: z.object({
    rows: z.array(z.number().finite()).min(1),
    decimals: z.number().int().min(0).max(4).default(2),
  }),
  queue: reports,
  maxDuration: "30s",
  retry: { maxAttempts: 3, initialDelayMs: 1000 },
  async run({ rows, decimals }, ctx) {
    ctx.logger.info("正在汇总报表", { count: rows.length })
    const mean = rows.reduce((sum, row) => sum + row, 0) / rows.length
    return { count: rows.length, mean: mean.toFixed(decimals) }
  },
})
```

先在本地运行 `npm run dev` 验证输入输出（也可以运行 `npm run tour` 在本机观察并发、重试、取消和审批的完整表现），确认无误后执行 `npm run deploy` 一键发到你的 Cloudflare 账号。

## 3. 迁移网站调用方代码

在业务后端安装 `@flaretask/sdk`（兼容 Node.js 20、22、24），配置 `npm run env` 输出的 `TASK_PLATFORM_API_URL` 与 `TASK_PLATFORM_API_KEY`，把触发处的导入换成 `@flaretask/sdk` 即可：

```ts
import { tasks } from "@flaretask/sdk"
import type { summary } from "./workers/report"

export async function submitReport(reportId: string, revision: number, rows: number[]) {
  const run = await tasks.trigger<typeof summary>(
    "report.summary",
    { rows },
    {
      idempotencyKey: `report:${reportId}:v${revision}`,
      idempotencyKeyTTL: "24h",
    },
  )
  return run.runId
}
```

## 4. 平稳上线切换四步清单

1. **提前配齐运行时密钥**：在 `npm run dashboard` 的 **Secrets** 页面（或通过 `npx flaretask secrets sync --env-file .env.tasks --pools cloudflare`）把任务需要的第三方 API Key 和数据库连接串同步好。
2. **把长时休眠改为 `workflow()`**：如果原任务里有跨小时睡眠或多级子任务等待，将 `task({ ... })` 改为 [`workflow({ ... })`](./workflows)，把 `wait.for` / `triggerAndWait` 换成 `ctx.sleep` / `ctx.run`，省掉休眠期的容器占用。
3. **新老请求平滑交接**：让已经在 Trigger.dev 队列中的存量在途任务在原平台自然跑完，只把网站新产生的请求切往 FlareTask。
4. **单次切换定时任务（Cron）**：先停用 Trigger.dev 上的旧定时开关，再部署启用 FlareTask 上的 `schedules.task`，并在 `npm run dashboard` 的 **Schedules** 页面确认下一次自动触发时间。
