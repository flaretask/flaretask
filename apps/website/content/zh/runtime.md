# 日志、文件与失败重试

每个任务的 `run(input, ctx)` 都会收到上下文对象 `ctx`。靠它就能搞定四件日常最常用的事：**打印实时滚动日志、保存生成的 PDF/CSV 文件、响应取消指令，以及精细控制失败重试**。

## 1. 打印实时日志与上传生成的文件（`ctx`）

```ts
import { logger, task } from "@flaretask/sdk"

export const exportCsv = task({
  id: "report.export-csv",
  async run({ rows }: { rows: number[] }, ctx) {
    ctx.logger.info("开始生成 CSV 报表", { count: rows.length, attempt: ctx.attemptNumber })

    // 把 ctx.signal 传给 fetch() 或在耗时循环前检查，用户在控制台点「取消」时就能立即停下
    ctx.signal.throwIfAborted()

    const csv = "序号,数值\n" + rows.map((v, i) => `${i + 1},${v}`).join("\n")
    const file = await ctx.artifacts.upload("report.csv", csv, {
      contentType: "text/csv",
    })

    // 直接用全局导入的 logger 也会自动关联到当前这次任务运行！
    logger.info("CSV 文件已保存", { fileId: file.id, bytes: file.sizeBytes })
    return { fileId: file.id, sizeBytes: file.sizeBytes }
  },
})
```

### `ctx` 常用属性与方法速查

| 属性或方法 | 作用说明 |
| --- | --- |
| `ctx.logger` | `.info()`、`.warn()`、`.error()`、`.debug(消息, 附加对象?)`——运行期间每 **2.5 秒**实时推送到控制台（单次尝试最多保留 **5,000 行**） |
| `ctx.artifacts.upload(文件名, 内容, 选项?)` | 把字符串、`Buffer` 或二进制文件存入 R2，跑完后直接在控制台的**产物（Artifacts）**页点击下载 |
| `ctx.signal` | 标准 `AbortSignal`，当任务超时或你在控制台点击**取消**时自动触发 |
| `ctx.step.run(步骤名, 函数)` | 保存步骤检查点结果（超过 `128 KiB` 的大结果也会自动转存 R2），下次重试时直接跳过已成功的步骤 |
| `ctx.runId` | 本次任务的唯一运行编号，多次重试期间始终不变 |
| `ctx.attemptNumber`、`ctx.maxAttempts` | 当前是第几次尝试（从 `1` 开始，如第 `2` 次 / 共 `3` 次） |
| `ctx.idempotencyKey` | 触发时传入或系统自动生成的防重幂等键 |

## 2. 失败自动重试（以及遇到死错时如何立刻停下）

默认情况下，只要你的 `run()` 抛出了异常或网络闪断，FlareTask 会自动帮你**最多尝试 3 次**（首次运行 + 自动重试 2 次），重试前自动等待约 2 秒、4 秒（指数退避）。

但如果遇到的是**重试一百遍也没用的确定性错误**（比如用户填的邮箱根本不存在、忘配 API Key、收到 404），请抛出 **`AbortTaskRunError`**，让任务当场结束、不再白费力气重试：

```ts
import { AbortTaskRunError, task } from "@flaretask/sdk"

export const syncCustomer = task({
  id: "customer.sync",
  retry: {
    maxAttempts: 4,
    initialDelayMs: 2000,
    factor: 2,
  },
  async run({ customerId }: { customerId: string }) {
    const res = await fetch(`https://api.example.com/customers/${customerId}`)

    if (res.status === 404) {
      // 确定性错误 -> 立刻终止，跳过后续重试
      throw new AbortTaskRunError(`找不到客户 ${customerId}`, {
        code: "CUSTOMER_NOT_FOUND",
      })
    }
    if (!res.ok) {
      // 429 限流或 5xx 临时故障 -> 抛出普通 Error，交由平台自动退避重试！
      throw new Error(`上游接口繁忙 (${res.status})`)
    }

    return await res.json()
  },
})
```

### 任务级 `retry` 配置表

| 字段 | 默认值与可配范围 |
| --- | --- |
| `maxAttempts` | 默认 `3`（首次 + 重试 2 次），范围 `1–20`；设为 `1` 则关闭自动重试 |
| `backoff` | `"exponential"` *（默认，每次等待翻倍）* 或 `"fixed"` *（固定间隔）* |
| `initialDelayMs` | 第一次重试前等待毫秒数，默认 `2000`（2 秒），范围 `200–300,000` |
| `factor` | 指数退避翻倍倍数，默认 `2`，范围 `1–10` |
| `maxDelayMs` | 单次等待间隔上限，默认 `120,000`（2 分钟） |
| `randomize` | 默认 `true`（附带轻微随机抖动，避免大批量任务在同一毫秒齐刷刷重试压垮外部接口） |

## 3. 只在原地重试某一行网络请求（`retry.onThrow`）

如果一个大任务前面已经跑了半分钟，你只想对其中某一次容易抖动的 `fetch` 请求做快速原地重试（而不是从头重跑整个函数），可以用 `retry.onThrow`：

```ts
import { AbortTaskRunError, retry, wait } from "@flaretask/sdk"

export async function fetchJsonWithRetry(url: string, signal: AbortSignal) {
  await wait.for({ milliseconds: 200, signal })
  return retry.onThrow(
    async () => {
      const res = await fetch(url, { signal })
      if (res.status === 404) throw new AbortTaskRunError("资源不存在")
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return res.json()
    },
    { maxAttempts: 3, minTimeoutInMs: 500, maxTimeoutInMs: 3000, signal },
  )
}
```

> [!TIP] `wait.for` 和工作流 `ctx.sleep` 怎么选？
> `wait.for({ seconds: 3 })` 是在当前容器进程里原地暂停几秒（适合两次接口调用之间喘口气）；如果你需要暂停**几十分钟、几小时甚至几天**，请使用 [`workflow()` 工作流](./workflows)里的 `await ctx.sleep("2h")`，等待期间会彻底释放容器，不占并发也不耗运行时间！

## 4. 生命周期钩子与按 `Retry-After` 指定重试时刻

当第三方 AI 接口返回「请等 60 秒后再试」，或者你想在**最后一次重试也彻底失败时**发一条飞书/钉钉告警，可以使用生命周期钩子：

```ts
import { logger, task } from "@flaretask/sdk"

class RateLimitError extends Error {
  constructor(public retryAfterSec: number) {
    super(`触发限流，需等待 ${retryAfterSec} 秒`)
  }
}

export const importCatalog = task({
  id: "catalog.import",
  retry: { maxAttempts: 4 },
  async run(_input: Record<string, never>) {
    // 遇到限流时可抛出 RateLimitError(60)
    return { imported: true }
  },
  catchError({ error }) {
    if (error instanceof RateLimitError) {
      // 精确指定下一次重试的时间点！
      return { retryAt: new Date(Date.now() + error.retryAfterSec * 1000) }
    }
    if (error instanceof SyntaxError) {
      return { skipRetrying: true }
    }
  },
  onFailure({ ctx, error }) {
    // 只有在不可重试或最后一次尝试也失败时才会触发一次，适合发告警通知
    logger.error("商品导入最终失败", { runId: ctx.runId, reason: String(error) })
  },
})
```

- **`catchError`**：返回 `{ skipRetrying: true }` 立即放弃后续重试；返回 `{ retryAt: Date }` 按你指定的时间安排下一次尝试。
- **`onStartAttempt` / `onSuccess` / `onFailure`**：分别在每次尝试开始前、执行成功时、以及最终彻底失败时调用。
