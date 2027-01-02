# 查询状态与结果

调用 `tasks.trigger(...)` 拿到 `runId` 之后，SDK 提供了两种最常用的结果获取方式：
- **`runs.retrieveOutput(runId)`**（或 **`runs.retrieve(runId)`**） —— 立即返回当前最新状态（非阻塞）；`retrieveOutput` 还会自动下载并校验超过 `128 KiB` 的 R2 大体积结果。最适合 **Next.js 页面或网站接口**每隔 1～2 秒轮询进度。
- **`runs.wait(runId)`**（或 **`tasks.triggerAndWait(...)`**）—— 通过调度器事件驱动长轮询等到任务跑完，并直接解包返回结果。最适合 **脚本、命令行工具或短耗时后台衔接**。

## 1. 查询单条任务的实时进度（`runs.retrieveOutput` 与 `runs.retrieve`）

在 Server Action 或后端路由中调用 `runs.retrieveOutput(runId)`，不管是普通 JSON 还是超过 `128 KiB` 自动存进 R2 的大体积结果，都能一步取回：

```ts
import { runs } from "@flaretask/sdk"

export async function checkRun(runId: string) {
  const { run, status, output, error } = await runs.retrieveOutput(runId)

  return {
    status,
    attempts: run.attemptCount,
    output,
    error: error?.message ?? null,
  }
}
```

*（如果只想先查状态元数据、暂不下载 R2 大结果，可先调用 `const run = await runs.retrieve(runId)`，需要时再把 `run` 传给 `runs.retrieveOutput(run)`。）*

### 运行状态对照表

绝大多数任务都会顺畅地走完 `queued` → `leased` → `running` → `succeeded`：

| 状态值 | 是否已结束 | 大白话含义 |
| --- | --- | --- |
| `scheduled` | 否 | 已设定延迟（`delay` / `runAt`），还没到计划启动时间 |
| `queued` | 否 | 排队中，等待空闲容器或并发名额 |
| `leased` | 否 | 已分配给容器实例，正在启动进程 |
| `running` | 否 | 正在容器内执行你的 `run()` 代码 |
| `retry_wait` | 否 | 上一次尝试报错，正在等待几秒钟后自动重试 |
| `waiting` | 否 | [工作流](./workflows)正在休眠等待定时器、外部事件或人工审批（期间不占容器名额） |
| `cancelling` | 否 | 已发出取消指令，正在停止进程 |
| `waiting_release` | 否 | 正在等待刚发布的新版本准备就绪 |
| **`succeeded`** | **是（成功）** | 执行成功！可以读取 `run.output` 结果了 |
| **`failed`** | **是（失败）** | 重试次数用尽（或主动抛了 `AbortTaskRunError` / 参数校验未通过），原因见 `run.error` |
| **`cancelled`** | **是（已取消）** | 已被手动取消 |

*（运行详情在调度器热存储保留 7 天，7 天后仍自动归档至 D1 索引保留长达 30 天——完整保留内联或 R2 签名 `output`、`concurrencyKey` 与 `parentRunId` 供随时查询。）*

## 2. 直接等到任务跑完拿结果（`runs.wait` 与 `triggerAndWait`）

如果你在写脚本、测试或确定很快能跑完的后台逻辑，直接用 `runs.wait` 最省心——不管是普通 JSON 还是超过 `128 KiB` 的大体积 R2 结果，SDK 都会自动帮你下载解包成 `result.output`：

```ts
import { runs, type TaskOutput } from "@flaretask/sdk"
import type { summary } from "./workers/report"

export async function waitForMean(runId: string) {
  const result = await runs.wait<TaskOutput<typeof summary>>(runId, {
    maxWaitMs: 60_000,
  })

  if (result.ok) {
    return result.output.mean
  }
  throw new Error(`${result.error.code}: ${result.error.message}`)
}
```

- 也可以把「触发 + 等待结果」合为一步：`await tasks.triggerAndWait<typeof summary>("report.summary", { rows: [2, 3] }, { maxWaitMs: 60_000 })`。
- 如果本地等待超过了 `maxWaitMs`（或传入的 `signal` 中止了等待），只会停止你本地的轮询，云端任务仍然会继续跑完，稍后仍可凭原 `runId` 查询。
- 在 [`workflow()` 工作流](./workflows)内部等待子任务时，请改用 `await ctx.run(子任务, 参数)`，这样等待期间能自动释放父任务的容器槽位！

## 3. 按条件筛选与翻页查询列表（`runs.list`）

想查某个客户的所有后台任务，或者筛出最近失败的任务列表？支持单页获取，也支持 `for await` 自动翻页：

```ts
import { runs } from "@flaretask/sdk"

// 查询某个任务最近失败的 20 条记录
const page = await runs.list({
  taskId: "email.welcome",
  status: ["failed"],
  pageSize: 20,
})
console.log(page.data.map(r => ({ id: r.id, errorCode: r.errorCode })))

// 或者按业务标签自动遍历最近 100 条记录
for await (const item of runs.list({ tag: "customer:acme", limit: 100 })) {
  console.log(item.id, item.status, item.createdAt.toISOString())
}
```

*（注：`runs.list` 读取的是后台异步检索索引，刚变更为完成状态的任务可能有 1 秒左右的列表同步延迟；核对单条任务的实时状态请用 `runs.retrieve(runId)`。）*

## 4. 取消任务或重跑（Cancel & Replay）

```ts
import { runs } from "@flaretask/sdk"

// 停止一条排队中或正在执行的任务
await runs.cancel(runId)

// 修好 Bug 重新部署后，用原来的输入参数在最新代码版本上重跑一次
const replayed = await runs.replay(runId, { releaseMode: "latest" })
console.log("新生成的运行编号:", replayed.runId)
```

- **取消（`cancel`）** 会触发任务内的 `ctx.signal` 中止信号并阻止后续重试。
- **重跑（`replay`）** 会创建一条**全新的 `runId`**。传 `{ releaseMode: "latest" }` 可使用你刚部署的最新代码版本；传 `{ input: { rows: [4, 8] } }` 还可以在重跑时直接替换输入参数。

> [!DETAILS] 进阶用法：向暂停中的工作流发送唤醒事件（`runs.sendEvent`）
> 当一个[工作流](./workflows)运行到 `ctx.waitForEvent("paid")` 暂停等待第三方回调时，你可以在 Stripe / 微信支付的 Webhook 接口里一行代码唤醒它：
>
> ```ts
> await runs.sendEvent(runId, "paid", { invoiceId: "inv_123" }, {
>   idempotencyKey: webhookEventId,
> })
> ```
>
> 如果唤醒的是人工审批 `ctx.waitForApproval`，传入布尔值 `true`（批准）或 `false`（拒绝）及对应的 `waitKey` 即可——完整示例见[工作流与人工审批](./workflows)。
