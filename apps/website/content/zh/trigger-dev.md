# 从 Trigger.dev 迁移一个任务

先选一个可以核对输出、不会发送通知、扣款或改写生产数据的任务。验证 FlareTask 的执行结果后，再切换现有的调用方和定时计划。

## 跑通对照用例

先按[快速开始](./quickstart)用 `npm create flaretask@latest my-jobs` 创建独立的 TypeScript 项目。进入 `my-jobs` 运行 `npm run dev`，在终端给出的控制台链接中查看 `report.summary`。输入 `[2, 3]` 时，平均值应为 `"2.50"`。

列出原任务的 ID、输入校验、输出、超时、重试策略、队列、密钥、定时计划和调用方。标记会发起外部请求的步骤。把计算逻辑提取到普通 TypeScript 函数中，让两个处理函数用相同的输入做测试。

## 移植任务处理函数

下面以报表任务为例。替换入门项目中的 `workers/report.ts`，保留导出名和 ID，这样已有的 `trigger.ts` 可以直接调用。示例增加了队列和明确的重试次数。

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
    ctx.logger.info("Summarizing report", { count: rows.length })
    const mean = rows.reduce((sum, row) => sum + row, 0) / rows.length
    return { count: rows.length, mean: mean.toFixed(decimals) }
  },
})
```

保存文件后查看新运行。尝试将 `trigger.ts` 的输入改为 `rows: []`，在控制台确认出现 `SCHEMA_VALIDATION_ERROR`，然后还原输入。关闭本地会话后，可以执行 `npm run typecheck` 和 `npm run demo` 做一次性检查。

## 核对现有任务行为

| 原有行为 | FlareTask 实现及核查要点 |
| --- | --- |
| 注册任务 | 从配置的目录导出 `task`、`schemaTask` 或 `workflow`，使用字面量 ID，执行 `npm run scan` 确认能发现任务 |
| 服务端提交 | 调用 `tasks.trigger<typeof summary>("report.summary", input, options)`，把返回的 `runId` 与业务记录一起保存 |
| 批量提交 | 分组并限制同时提交的数量，每项使用独立幂等键。保存每个已接收的运行 ID，便于处理部分失败 |
| 等待子任务 | 在[工作流](./workflows)中用 `await ctx.run(child, input)` 释放并发名额。普通任务的 `triggerAndWait` 会占用执行名额，可能阻塞同一单并发队列中的子任务 |
| 等待定时器或审批 | 使用工作流的 `ctx.sleep`、`ctx.waitForEvent` 和 `ctx.waitForApproval`。在步骤之外依次等待，审批时传入原始等待键 |
| 按客户限制并发 | 设置并发上限，并在提交时显式传入 `concurrencyKey`。[队列限制](./queues)按调度分片生效 |
| 定时计划 | [定义定时任务](./schedules)并指定目标时区。把版本设为默认后核对下次触发时间 |
| 失败处理 | `maxAttempts` 包含首次尝试。核对超时、退避和取消行为是否符合原策略 |
| 查询进度 | 使用[运行详情](./runs)、`runs.wait` 或[控制台](./dashboard)。在应用层明确映射状态值 |

运行 `npm run tour` 可以观察批量提交、重试、取消和审批流程。引导中会手动调用日报任务，实际的定时计划需要单独验证。

## 迁移调用方

将任务发布到测试环境，使用对应的地址和密钥[配置服务端 SDK](./trigger)。如果使用入门项目发布，请把 `.flaretask/release.json` 中的版本编号设为 `TASK_PLATFORM_RELEASE_ID`。项目密钥只保存在服务端。

```ts
import { tasks } from "@flaretask/sdk"
import type { summary } from "./workers/report"

export async function submitReport(id: string, revision: number, rows: number[]) {
  const run = await tasks.trigger<typeof summary>(
    "report.summary",
    { rows },
    { idempotencyKey: "report:" + id + ":" + revision, idempotencyKeyTTL: "24h" },
  )
  return run.runId
}
```

输入发生变化时，使用新的修订号。两个系统独立记录幂等键和运行 ID。涉及写入时，还要在目标系统中使用两个实现共享的业务 ID 保证唯一性。

## 切换与回退

1. 比对合法输入、非法输入和重复提交的结果，测试一次主动失败和一次取消。核对已发生的外部操作。
2. 为目标执行池配置[运行时密钥](./secrets)。在隔离环境检查发布版本、队列上限和权限。
3. 先把少量新请求转给 FlareTask。记录每个请求由哪个系统负责。已有任务和审批继续在原系统完成。
4. 先停用原有定时计划，再启用新计划。确认下次执行时间，检查切换期间是否遗漏任务。
5. 需要回退时，把新请求切回原系统。再次提交前先核对未完成的工作。[版本回滚](./deployment)只影响新任务，无法撤销外部写入。
