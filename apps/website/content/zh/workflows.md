# 工作流与人工审批

普通的 `task()` 适合一口气从头跑到尾的任务。但如果你要做一个多步业务流程——比如**「生成内容 → 等运营人员在后台点批准（可能隔了十几个小时） → 再正式发布」**，或者**「下单 → 等支付成功的 Webhook 回调 → 发货」**，就该用 **`workflow()` 工作流**了！

工作流最大的优势是：**每当进入暂停等待状态，FlareTask 会把当前进度安全保存在 Cloudflare Durable Objects 里，并立刻释放容器名额**——就算休眠等待 24 小时，期间也不会占用任何容器 CPU 和内存！本地、云端容器和自有服务器均开箱即用，无需额外配置绑定。

## 1. 写一个带子任务与人工审批的工作流

在 `workers/report.ts` 旁边新建 `workers/publish.ts`。这个工作流先调用子任务算出报表，然后暂停最多 24 小时等待人工点击审批，只有审批通过才生成最终文件：

```ts
import { workflow, WorkflowEventTimeoutError } from "@flaretask/sdk"
import { summary } from "./report"

export const publishReport = workflow({
  id: "report.publish",
  async run(input: { rows: number[] }, ctx) {
    // 1. 调用子任务（等待子任务期间会自动释放父工作流的容器槽位！）
    const report = await ctx.run(summary, input)

    // 2. 暂停最多 24 小时等待人工审批（批准返回 true，拒绝返回 false）
    try {
      const approved = await ctx.waitForApproval("publish", { timeout: "24h" })
      if (!approved) return { published: false, reason: "rejected" }
    } catch (error) {
      if (error instanceof WorkflowEventTimeoutError) {
        return { published: false, reason: "expired" }
      }
      throw error
    }

    // 3. 把写文件、发请求等操作包在 ctx.step() 里，保证恢复重放时不会重复执行
    const fileId = await ctx.step("save-report", async () => {
      const file = await ctx.artifacts.upload(
        "report.json",
        JSON.stringify(report),
        { contentType: "application/json" },
      )
      return file.id
    })

    return { published: true, fileId }
  },
})
```

### 在控制台里点一下「批准」试试

1. 在本地 `npm run dev` 或云端 `npm run deploy` 后，用 `{ "rows": [2, 3] }` 触发一次 `report.publish`。
2. 打开[网页控制台](./dashboard)点进这条记录：子任务一跑完，工作流就会进入 **`waiting`（等待审批）** 状态，页面上直接出现 **批准（Approve）** 和 **拒绝（Reject）** 两个按钮！
3. 点击 **批准**，工作流立刻唤醒并继续跑完第 3 步，生成 `report.json` 文件。

## 2. 工作流支持的全部操作（`ctx`）

| 方法 | 作用说明 |
| --- | --- |
| `await ctx.step("步骤名", fn)` | 执行一次 `fn` 并持久化保存返回的 JSON 结果；后续唤醒重放时直接跳过执行、复用已存结果（别名 `ctx.step.run`） |
| `await ctx.sleep("30m")` | 休眠指定时长（如 `"30s"`、`"2h"`、`"3d"` 或秒数），期间释放容器 |
| `await ctx.sleepUntil(date)` | 休眠直到指定的 `Date` 时间点再唤醒 |
| `await ctx.waitForEvent<T>("paid", { timeout: "2d" })` | 休眠等待外部系统（如支付回调接口）通过 `runs.sendEvent` 发来 JSON 事件 |
| `await ctx.waitForApproval("publish", { timeout: "24h" })` | 休眠等待人工审批（批准得 `true`，拒绝得 `false`） |
| `await ctx.run(子任务, 参数)` | 启动同一版本中的子任务，等待期间释放父工作流容器，完成后直接返回带类型的子任务结果（失败抛 `WorkflowChildError`） |
| `return ctx.continueAsNew(nextInput, { delay? })` | 干净结束当前运行并原子续起一条全新的接力运行（支持可选 `delay`），把数小时乃至数十小时的大循环拆成轻片段、告别状态膨胀 |

### 用 `ctx.continueAsNew` 在云端稳跑超长批处理（无需常驻 VPS）

如果你要全站扫描 10,000 条记录，不要在单次容器里硬跑 20 小时——每次只处理 100 条，用 **`ctx.continueAsNew()`** 接力交棒即可：

```ts
import { workflow } from "@flaretask/sdk"

export const syncCatalog = workflow({
  id: "catalog.sync-all",
  async run(input: { cursor: string | null; processed: number }, ctx) {
    const page = await ctx.step("fetch-page", () => fetchNextBatch(input.cursor, 100))
    if (page.items.length === 0) {
      return { done: true, total: input.processed }
    }
    await ctx.step("process-page", () => syncItems(page.items))

    // 干净结束本段运行，自动接力启动下一批 100 条（状态重置，不膨胀）
    return ctx.continueAsNew(
      { cursor: page.nextCursor, processed: input.processed + page.items.length },
      { delay: "5s" },
    )
  },
})
```

每一段都在几秒到几分钟内干净结束（Worker 和 Container 双端均支持），天然具备幂等防重（`continue:<runId>`），不再害怕长跑中断重头再来。

## 3. 从你自己的网站接口发送审批结果或 Webhook 事件

如果你想在自己的后台管理页面做审批按钮，或者在收到 Stripe / 微信支付回调时唤醒工作流，在服务端调用 `runs.sendEvent` 即可：

```ts
import { runs, tasks } from "@flaretask/sdk"
import type { publishReport } from "./workers/publish"

// 1. 启动工作流并保存返回的 runId
export async function startPublishFlow(rows: number[]) {
  const handle = await tasks.trigger<typeof publishReport>("report.publish", { rows })
  return handle.runId
}

// 2. 在支付成功 Webhook 里唤醒正在 waitForEvent("paid") 的工作流
export async function onInvoicePaidWebhook(runId: string, webhookId: string, invoiceId: string) {
  return runs.sendEvent(runId, "paid", { invoiceId }, {
    idempotencyKey: webhookId,
  })
}

// 3. 在你自己的管理后台提交人工审批结果
export async function submitApprovalDecision(runId: string, reviewId: string, approved: boolean) {
  const run = await runs.retrieve(runId)
  if (run.waitingFor?.kind !== "event" || !run.waitingFor.approval) {
    throw new Error("当前运行不在等待审批状态")
  }
  return runs.sendEvent(runId, "publish", approved, {
    idempotencyKey: reviewId,
    waitKey: run.waitingFor.key,
  })
}
```

## 4. 写工作流只需记住 3 条黄金法则

工作流暂停几小时后再次唤醒时，是在一个全新的容器进程里从 `run(input, ctx)` 第 1 行重新往下走的——遇到之前已经完成过的 `ctx.step` 和等待语句时，SDK 会**瞬间返回已保存的历史结果**，直到走到下一步新代码。因此请遵守三条简单规则：

1. **所有发邮件、扣款、写数据库，以及 `Date.now()` / `Math.random()` 都包进 `ctx.step("唯一名字", ...)` 里**：这样唤醒重放时直接读历史存档，绝不会重复发两次邮件，也不会因为时间变化走错 `if` 分支。
2. **按顺序逐个 `await` 工作流操作**：不要把 `ctx.sleep` / `ctx.waitForEvent` 嵌套写进 `ctx.step` 里面，也不要用 `Promise.all` 同时并发多个休眠等待（否则会报 `WORKFLOW_REPLAY_ERROR`）。
3. **每个步骤名保持唯一**：如果在 `for` 循环里调 `ctx.step`，把业务 ID 拼进名字里即可，例如 `await ctx.step("send:" + user.id, () => sendMail(user))`。

## 5. 在普通 `task()` 里调用子任务（`triggerAndWait`）

如果你写的不是 `workflow()`，而是在一个普通的 `task()` 里想派发子任务：
- **只派发不等待（最推荐）**：直接 `await tasks.trigger("report.summary", input)`，提交成功立即往下走，不占双倍容器。
- **同步等子任务结果（`triggerAndWait`）**：普通任务内部（注意：工作流内部请用 `ctx.run`）可以调用 `await summary.triggerAndWait(input, { maxWaitMs: 90_000, signal: ctx.signal })`：

```ts
import { AbortTaskRunError, task } from "@flaretask/sdk"
import { summary } from "./report"

export const exportReport = task({
  id: "report.export",
  async run(input: { rows: number[] }, ctx) {
    const child = await summary.triggerAndWait(input, {
      idempotencyKey: `${ctx.runId}:summary`,
      maxWaitMs: 90_000,
      signal: ctx.signal,
    })
    if (!child.ok) {
      if (!child.error.retryable) throw new AbortTaskRunError(child.error.message)
      throw new Error(child.error.message)
    }
    return { mean: child.output.mean, childRunId: child.runId }
  },
})
```

> [!WARNING] 使用 `triggerAndWait` 时切勿父子共用单并发队列
> 与工作流的 `ctx.run` 不同，普通任务的 `triggerAndWait` 在等待子任务期间**不会释放父任务占用的槽位**。虽然一键引导部署默认提供 4 个并行容器（`--cap 4`），足够跑两层调用，但千万不要让父任务和子任务共用同一个 `concurrencyLimit: 1` 的队列，否则父任务占着唯一名额等子任务，子任务又在等父任务让出名额，就会互相卡住！
