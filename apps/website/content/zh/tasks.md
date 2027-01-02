# 定义任务与参数校验

一个 FlareTask 任务就是一个带有固定字符串 `id` 和 `async run(input, ctx)` 处理函数的导出对象。把任务文件放进 `workers/` 目录，FlareTask 就会自动扫描、打包并在云端运行它们。

- **`task()`**：适合你自己的服务端内部调用、参数已经确定的简单任务。
- **`schemaTask()`**：使用 **Zod**（同时兼容 Zod 3 和 Zod 4）在运行前自动校验数据格式，并自动补全可选字段的默认值。
- 如果任务中途需要暂停几小时、等外部 Webhook 回调或等待人工点击审批，请使用配置完全一致的 [`workflow()`](./workflows)。

## 1. 用 `task()` 写一个最简任务

在 `workers/` 下新建文件（例如 `workers/report.ts`）。`run` 接收输入参数 `input` 和上下文 `ctx`，返回任意可转为 JSON 的数据：

```ts
import { task } from "@flaretask/sdk"

export const countRows = task({
  id: "report.count",
  async run(input: { rows: number[] }, ctx) {
    ctx.logger.info("正在统计行数", { count: input.rows.length })
    return { count: input.rows.length }
  },
})
```

## 2. 用 `schemaTask()` 自动校验参数与补默认值

当输入数据来自用户表单、Webhook 或外部接口时，加上 Zod `schema` 可以在进入 `run` 之前自动完成格式校验和默认值填充（如下面的 `decimals` 默认补为 `2`）：

```ts
import { schemaTask } from "@flaretask/sdk"
import { z } from "zod"

export const summary = schemaTask({
  id: "report.summary",
  schema: z.object({
    rows: z.array(z.number().finite()).min(1),
    decimals: z.number().int().min(0).max(4).default(2),
  }),
  maxDuration: "2m",
  retry: { maxAttempts: 3 },
  async run({ rows, decimals }) {
    const sum = rows.reduce((total, n) => total + n, 0)
    return {
      count: rows.length,
      mean: (sum / rows.length).toFixed(decimals),
    }
  },
})
```

如果调用方传了空数组 `{ rows: [] }`，任务会立即以 `SCHEMA_VALIDATION_ERROR` 结束，不会白白浪费重试次数。

> [!TIP] 想在网页表单提交瞬间就提示格式错误？
> 后台任务是异步执行的，`tasks.trigger` 会先快速返回 `runId`，再由容器加载任务执行 Zod 校验。如果你想在 API 响应里当场给前端返回表单报错，可以把这份 `z.object(...)` 单独导出，在你的网站接口里先调一次 `.safeParse()`。

## 3. 让网站调用方自动继承 TypeScript 类型

如果网站代码和 `workers/` 在同一个仓库里，使用 `import type` 只导入类型——既能获得完整的参数自动补全，又不会把后台任务和它的重型依赖打包进网站接口：

```ts
import { tasks, type TaskOutput, type TaskPayload } from "@flaretask/sdk"
import type { summary } from "./workers/report"

type SummaryInput = TaskPayload<typeof summary>
type SummaryResult = TaskOutput<typeof summary>

export async function runSummaryAndWait(input: SummaryInput): Promise<SummaryResult> {
  const result = await tasks.triggerAndWait<typeof summary>("report.summary", input)
  if (!result.ok) throw new Error(result.error.message)
  return result.output
}
```

*（因为 `decimals` 在 Zod 里配了 `.default(2)`，`TaskPayload<typeof summary>` 会贴心地允许调用方省略 `decimals`，而在 `run` 函数内部它已经是确定的 `number` 类型！）*

## 4. 任务配置项一览

除 `id` 和 `run`（以及 `schemaTask` 的 `schema`）必填外，其余选项均可省略。如果你在项目根目录的 [`task.config.ts`](./config) 里配置了全局默认值，单个任务未填写的选项会自动继承全局配置。

| 配置项 | 默认值与作用 |
| --- | --- |
| `id` | **必填。** 任务唯一名称（`1–128` 个字符，支持英文字母、数字、`.`、`_`、`-`），请直接写固定的字符串字面量，如 `"email.welcome"` |
| `run(input, ctx)` | **必填。** 异步处理函数，输入与返回值均使用可序列化为 JSON 的普通对象（日期请传 ISO 字符串，大文件用 `ctx.artifacts.upload`） |
| `schema` | **`schemaTask` 必填**（`workflow` 可选）。支持同步 `.safeParse()` 的 Zod 3 或 Zod 4 Schema |
| `maxDuration` | 单次尝试超时上限。默认 `"5m"`（300 秒），支持 `"30s"`、`"10m"`、`"2h"` 等写法，最高 `"7d"` |
| `retry` | 失败自动重试策略，默认最多执行 `3` 次（首次 + 重试 2 次），详见[日志、文件与重试](./runtime) |
| `queue`、`concurrency` | 限制共享队列总并发数，或按单客户 ID 排队，详见[并发、延迟与防重](./queues) |
| `pool` | 默认 `"cloudflare"`（Cloudflare 托管执行）；设为 `"worker"` 可直接跑在 Cloudflare Worker V8 Isolate（等待网络 I/O 零计费）；填 `"self-hosted:<池名>"` 可发往[你自己的服务器](./runners) |
| `machine` | 容器内存与并发档位：`"io"` *（Worker 任务默认档位，容器回退时启用单容器 16 并发复用）*、`"lite"` *（256 MiB / 1/16 vCPU，价格为 `basic` 的 1/4）*、`"basic"` *（默认，1 GiB / 1/4 vCPU）* 或 `"standard-1"` 至 `"standard-4"` |
| `runtime` | 执行引擎：`"auto"` *（推荐——纯 I/O 任务自动跑 Cloudflare Workers，带原生依赖/重计算/`>15m` 任务自动跑 Containers）*、`"worker"` *（强制 Cloudflare Worker V8 Isolate，不兼容时构建期即报错）*、`"node24-slim"` *（Cloudflare Container）* 或 `"node22-slim"` / `"node22-media"` / `"node22-browser"` |
| `requiredCaps` | 可选硬件能力标签数组（如 `["gpu", "ffmpeg"]`），仅分发给声明了对应能力的自托管服务器 |
| `onStartAttempt`、`onSuccess`、`catchError`、`onFailure` | 任务生命周期钩子，详见[日志、文件与重试](./runtime) |

> [!NOTE] 保证任务被顺利扫描到的两个好习惯
> 1. **直接导出任务并使用固定字符串 ID**（`export const myTask = task({ id: "my.task", ... })`），默认扫描 `workers/` 目录（若不存在则找 `src/trigger/`，也可在 [`task.config.ts`](./config) 自定义）。
> 2. **把发请求、连数据库的操作放在 `run()` 函数内部**。打包构建时 CLI 会加载一次模块来核对导出列表，顶层代码不要直接读取生产密钥或发起网络连接。
