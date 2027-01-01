# 执行上下文与重试

每次执行尝试都有自己的 `ctx`。用它记录日志、响应取消、保存步骤结果和上传文件，再根据错误类型决定重试一个操作还是整次任务。

## 读取上下文

| 成员 | 含义 |
| --- | --- |
| `runId` | 本次运行的稳定标识，重试时保持不变 |
| `attemptId`、`attemptNumber` | 本次尝试的唯一标识和从 1 开始的序号 |
| `maxAttempts` | 本次运行允许的尝试总数，含第一次 |
| `releaseId` | 运行绑定的发布版本 |
| `idempotencyKey` | 触发时提供或由平台生成的幂等键，重试时保持不变 |
| `parentRunId` | 类型为可选字符串，当前执行器可能省略。需确认时查询运行详情 |
| `signal` | `AbortSignal`，可传给支持取消的 I/O 操作 |
| `logger` | `debug`、`info`、`warn`、`error`，均接受消息和可选的元数据对象 |
| `step.run(key, fn)` | 保存步骤结果，在同一次运行的重试中[复用检查点](./workflows) |
| `artifacts.upload(name, data, options?)` | 上传字符串、`Buffer` 或 `Uint8Array`。可用 `contentType` 指定媒体类型 |

```ts
import { logger, task } from "@flaretask/sdk"

export const saveRows = task({
  id: "report.save",
  async run({ rows }: { rows: number[] }, ctx) {
    ctx.signal.throwIfAborted()
    const file = await ctx.artifacts.upload("rows.json", JSON.stringify(rows), {
      contentType: "application/json",
    })
    logger.info("Saved rows", { count: rows.length, bytes: file.sizeBytes })
    return { fileId: file.id, sha256: file.sha256 }
  },
})
```

文件元数据包括 `id`、`r2Key`、`sha256`、`sizeBytes` 和 `contentType`。同次尝试内使用不同的文件名，优先使用英文字母、数字、点、下划线与连字符。控制面会将其他字符换成下划线。

全局 `logger` 在任务内会自动关联运行和尝试，任务外则写入控制台。当前托管执行器和自有执行器在尝试结束时批量上报，最多取前 500 条。日志只记录排查所需的字段，避免打印密钥、签名 URL 或完整请求。

## 等待与局部重试

```ts
import { AbortTaskRunError, retry, wait } from "@flaretask/sdk"

export async function readStatus(url: URL, signal: AbortSignal) {
  await wait.for({ milliseconds: 250, signal })
  return retry.onThrow(async () => {
    const response = await fetch(url, { signal })
    if (response.status === 404) throw new AbortTaskRunError("Missing report")
    if (!response.ok) throw new Error("Status " + response.status)
    return response.json()
  }, { maxAttempts: 3, minTimeoutInMs: 500, maxTimeoutInMs: 3000, signal })
}
```

`wait.for` 会把 `ms` 或 `milliseconds`、`seconds`、`minutes`、`hours`、`days` 指定的时间相加。`wait.until({ date })` 接收 `Date` 或 ISO 字符串。两者都支持 `signal`，未提供时沿用当前尝试的取消信号。等待期间仍占用执行槽和运行时间。指定未来的启动时间可用[延迟触发](./queues)。若要在运行途中释放执行槽，可在[工作流](./workflows)内用 `ctx.sleep` 或 `ctx.sleepUntil`。

`retry.onThrow(fn, options)` 在同一进程内重试，传给 `fn` 的序号从 1 开始。默认共尝试 3 次，初始间隔 1000 毫秒，系数 2，最高 30000 毫秒。默认 `randomize: true` 会在计算所得间隔的 50% 到 100% 之间随机取值。可以设置 `shouldRetry(error, attempt)` 缩小重试范围。返回 `false` 会把错误向外抛出，外层任务仍会应用自身策略。

## 处理生命周期事件

```ts
import { AbortTaskRunError, logger, task } from "@flaretask/sdk"

export const validateReport = task<{ rows: number[] }, { count: number }>({
  id: "report.validate",
  retry: { maxAttempts: 3, initialDelayMs: 2000, randomize: false },
  onStartAttempt({ ctx }) {
    logger.info("Starting", { attempt: ctx.attemptNumber })
  },
  async run(input: { rows: number[] }) {
    if (!input.rows.length) {
      throw new AbortTaskRunError("No rows", { code: "EMPTY_REPORT" })
    }
    if (input.rows.some(n => n < 0)) throw new RangeError("Negative value")
    return { count: input.rows.length }
  },
  onSuccess({ output }) {
    logger.info("Validated", output)
  },
  catchError({ error }) {
    if (error instanceof RangeError) return { skipRetrying: true }
  },
  onFailure({ ctx }) {
    logger.error("Validation failed", { runId: ctx.runId })
  },
})
```

输入校验通过后，按 `onStartAttempt`、`run`、`onSuccess` 的顺序执行。钩子接收 `payload` 和 `ctx`，成功钩子还收到 `output`，错误钩子还收到 `error`。`onSuccess` 自身抛错可能引发整次重试。

工作流暂停时跳过 `onSuccess`、`onFailure` 和 `catchError`。每次恢复后会再次调用 `onStartAttempt` 和 `run`，`attemptId` 会更新，`attemptNumber` 保持不变。开始钩子应允许重复执行。暂停期间不消耗执行器时间。

普通异常会进入 `catchError`。返回 `{ skipRetrying: true }` 可以阻止后续尝试。当前执行器不应用 `retryAt`。`AbortTaskRunError` 直接结束局部重试和任务重试，跳过 `catchError`，默认错误码为 `ABORT_TASK_RUN`，运行终态为 `failed`。

可处理的异常在不可重试或最后一次尝试失败时触发 `onFailure`。输入校验失败、进程崩溃或被强制终止时，不应依赖此钩子完成清理。

## 配置整次任务的重试

| `retry` 字段 | 默认值与约束 |
| --- | --- |
| `maxAttempts` | 默认 3，范围 1 到 20。设为 1 可关闭整次自动重试 |
| `backoff` | 默认 `exponential`，可选 `fixed` |
| `factor` | 指数退避系数，默认 2，范围 1 到 10 |
| `initialDelayMs` | 默认 2000，范围 200 到 300000。别名 `minTimeoutInMs` |
| `maxDelayMs` | 默认 120000，范围 500 到 3600000。别名 `maxTimeoutInMs` |
| `randomize` | 默认 `true`，在基础间隔上增加随机延迟，最多为该间隔的 25% 或 1500 毫秒中的较小值 |
| `disconnectGraceSec` | 租约到期后的宽限期，默认 30 秒，范围 0 到 1800 秒 |

例如关闭随机延迟后，默认三次尝试之间依次等待 2 秒和 4 秒。任务重试会创建新的尝试，从 `run` 开头重新执行。若内部操作和整次任务都尝试三次，同一外部调用最多可能发出九次。请按接口的副作用和超时预算选择一层或两层重试。
