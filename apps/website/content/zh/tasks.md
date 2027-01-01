# 定义任务

在任务文件中导出一个带有固定 ID 的函数定义，FlareTask 就能按 ID 调用它。用 `task` 描述受信任的输入，用 `schemaTask` 在执行时校验来自表单、接口或 Webhook 的数据。

如果任务需要等待外部事件、审批、定时器或子任务，并在等待时释放名额，可以使用 [`workflow()`](./workflows)。它支持相同的任务选项和可选的 Zod `schema`。

## 写一个任务

将下面的代码放进 `workers/report.ts`。`run` 的第一个参数是调用方提交的数据，第二个参数是本次执行的上下文。返回值会成为这次运行的输出。

```ts
import { task } from "@flaretask/sdk"

export const countRows = task({
  id: "report.count",
  async run(input: { rows: number[] }, ctx) {
    ctx.logger.info("Counting rows", { count: input.rows.length })
    return { count: input.rows.length }
  },
})
```

TypeScript 可以检查调用方传入的 `rows`。如果数据来自项目外部，还要在运行时检查它的形状。

## 用 Zod 校验输入

在同一文件中加入下面的定义。这个示例会同步校验输入，给省略 `decimals` 的请求补上默认值。入门项目包含 Zod 4。请在已有任务项目中把 `zod` 声明为直接依赖，SDK 同时支持 Zod 3 和 4。

```ts
import { schemaTask } from "@flaretask/sdk"
import { z } from "zod"

export const summary = schemaTask({
  id: "report.summary",
  schema: z.object({
    rows: z.array(z.number().finite()).min(1),
    decimals: z.number().int().min(0).max(4).default(2),
  }),
  async run({ rows, decimals }) {
    const sum = rows.reduce((total, n) => total + n, 0)
    return { count: rows.length, mean: (sum / rows.length).toFixed(decimals) }
  },
})
```

提交 `{ rows: [2, 3] }` 会得到 `{ count: 2, mean: "2.50" }`。提交空数组仍可能先拿到运行 ID，执行器加载任务后才调用 `safeParse`。校验失败会产生 `SCHEMA_VALIDATION_ERROR`，跳过任务钩子和 `run`，也不会自动重试。需要在 HTTP 响应中立即返回表单错误时，可在提交前复用同一份 schema。

## 让调用方继承类型

在项目根目录的服务端模块中只导入任务类型，避免把执行代码和它的依赖加载进请求处理程序。调用前请按[触发任务](./trigger)配置服务端环境变量。

```ts
import { tasks, type TaskPayload, type TaskOutput } from "@flaretask/sdk"
import type { summary } from "./workers/report"

type Input = TaskPayload<typeof summary>
type Output = TaskOutput<typeof summary>

export async function summarize(input: Input): Promise<Output> {
  const result = await tasks.triggerAndWait<typeof summary>("report.summary", input)
  if (!result.ok) throw new Error(result.error.message)
  return result.output
}
```

`Input` 使用 `z.input`，允许省略 `decimals`。`run` 接收 `z.output`，其中 `decimals` 已经是数字。`Output` 由异步函数的返回值推导。泛型检查数据类型，字符串 ID 仍需与发布的定义保持一致。

## 任务选项

| 字段 | 行为 |
| --- | --- |
| `id` | 1 到 128 个字符，可用英文字母、数字、点、下划线和连字符。同一版本中必须唯一 |
| `run` | 异步处理函数。输入和输出使用可序列化为 JSON 的值 |
| `schema` | `schemaTask` 必填。使用支持同步 `safeParse` 的 Zod schema |
| `pool` | 默认 `cloudflare`，自有执行器使用 `self-hosted:<poolId>` |
| `runtime`、`machine` | 默认 `node22-slim` 和 `basic`。实际镜像和容量取决于执行环境的部署配置 |
| `requiredCaps` | 能力标签会写入发布清单。需要特定硬件时请显式选择已配置的资源池 |
| `maxDuration` | 单次尝试的时限，默认 300 秒。可写 `"10m"` 或秒数，取整后范围为 1 到 604800 秒。优先于旧字段 `timeoutSec` |
| `leaseDurationSec` | 执行租约长度，默认 60 秒，范围 15 到 600 秒。运行中的执行器会续租 |
| `queue`、`concurrency` | 设置[共享队列与按键并发](./queues) |
| `retry` 和生命周期钩子 | 设置[重试策略并处理成功或失败](./runtime) |

日期建议转为 ISO 字符串。大文件用 `ctx.artifacts.upload` 存储，只在返回值中保留文件标识和必要的元数据。

## 发现与发布

`flaretask scan` 默认查找 `workers/`，该目录不存在时会尝试 `src/trigger/`。也可以在 `task.config.ts` 中显式配置多个目录。

```ts
import { defineConfig } from "@flaretask/sdk"

export default defineConfig({ dirs: ["./workers", "./src/jobs"] })
```

只列出实际存在的目录。使用字面量 ID，直接导出任务，并将外部调用和数据库写入放进 `run`。`flaretask build` 会加载打包后的模块检查导出，顶层代码在构建时也会执行。检查清单后再用 `flaretask deploy` 发布。
