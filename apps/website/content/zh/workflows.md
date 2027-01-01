# 构建可暂停和恢复的工作流

任务需要等待定时器、外部事件、人工审批或子任务时，使用 `workflow()`。FlareTask 将等待状态保存在 [Durable Object](./concepts) 中，并释放执行槽和队列名额。托管、自托管和开发执行器都支持这个流程，无需绑定 Cloudflare Workflows。

## 审批通过后发布报告

在[汇总任务](./tasks)所在的 `workers/report.ts` 旁边新建 `workers/publish.ts`，把两个文件一起[发布](./deployment)。工作流先计算汇总结果，再给审核人 24 小时做决定，只有审批通过才保存文件。

```ts
import { workflow, WorkflowEventTimeoutError } from "@flaretask/sdk"
import { summary } from "./report"

export const publishReport = workflow({
  id: "report.publish",
  async run(input: { rows: number[] }, ctx) {
    const report = await ctx.run(summary, input)
    try {
      const approved = await ctx.waitForApproval("publish", { timeout: "24h" })
      if (!approved) return { published: false, reason: "rejected" }
    } catch (error) {
      if (error instanceof WorkflowEventTimeoutError) {
        return { published: false, reason: "expired" }
      }
      throw error
    }

    const fileId = await ctx.step("save-report", async () => {
      const file = await ctx.artifacts.upload(
        "report.json", JSON.stringify(report), { contentType: "application/json" },
      )
      return file.id
    })
    return { published: true, fileId }
  },
})
```

`ctx.run` 直接返回带类型的子任务输出。子任务沿用父工作流的发布版本和调度分片，使用自己的重试策略。子任务失败或取消时抛出 `WorkflowChildError`，包含 `runId` 和 `error`。事件或审批超时会抛出 `WorkflowEventTimeoutError`，包含 `eventName`。这两类错误如果没有被捕获，工作流会失败且不自动重试。上例处理了拒绝和超时，因此这两种情况都会成功结束并返回 `published: false`。

## 启动工作流并提交决定

配置[服务端 SDK](./trigger)，把返回的运行 ID 与报告一起保存。运行进入 `waiting` 后，可在[控制台](./dashboard)的运行详情中选择**批准**或**拒绝**。要在自己的应用中实现同样的流程，可使用下面的服务端函数。

```ts
import { runs, tasks } from "@flaretask/sdk"
import type { publishReport } from "./workers/publish"

export async function requestPublication(rows: number[]) {
  const run = await tasks.trigger<typeof publishReport>("report.publish", { rows })
  return run.runId
}

export async function pendingReview(runId: string) {
  const run = await runs.retrieve(runId)
  const wait = run.waitingFor
  if (wait?.kind !== "event" || !wait.approval || wait.name !== "publish") return null
  return { runId, waitKey: wait.key, deadline: run.waitDeadlineMs }
}

export function submitReview(
  runId: string, waitKey: string, reviewId: string, approved: boolean,
) {
  return runs.sendEvent(runId, "publish", approved, {
    idempotencyKey: reviewId,
    waitKey,
  })
}
```

展示请求或接受决定前，先检查审核人是否有权审批这份报告。项目密钥留在服务端。读取需要 `runs:read`，发送事件需要 `runs:write`。展示审批请求时保存当时的 `waitKey`，提交决定时原样传回。提交时重新获取最新的键可能导致旧决定被用到新请求上。

检查[事件响应](./http-runs)中的 `accepted`。若为 `false`，刷新运行详情。网络重试时重复使用原有审批 ID、决定和等待键。已接受的事件再次送达时，响应中 `accepted: true` 且 `deduplicated: true`。调度器接收事件后，可从[运行详情](./runs)查看最终结果。

## 选择工作流操作

| 操作 | 行为 |
| --- | --- |
| `await ctx.step("price", loadPrice)` | 读取并保存 JSON 结果，重放时复用已提交的值。`ctx.step.run` 是同一方法的别名 |
| `await ctx.sleep("30m")` | 等待一段时间。数字单位为秒，传 0 立即返回 |
| `await ctx.sleepUntil(new Date(input.startAt))` | 最早在指定时刻恢复。传入过去的时间会立即返回 |
| `await ctx.waitForEvent("paid", { timeout: "2d" })` | 接收来自 Webhook 处理程序或其他服务的 JSON。省略 `timeout` 表示无限期等待 |
| `await ctx.waitForApproval("publish")` | 批准返回 `true`，拒绝返回 `false`。同样可设置超时 |
| `await ctx.run(summary, input)` | 提交一次子任务，等待时释放名额，完成后返回子任务输出 |

事件名长度为 1–128 个字符，只能包含英文字母、数字或 `._:-`。超时时长必须为正数。避免为无关事件复用审批名称。

例如，Webhook 处理程序验证请求后，可以调用 `runs.sendEvent(runId, "paid", { invoiceId }, { idempotencyKey: webhookId })`。省略 `waitKey` 时，提前到达的事件会被缓存，同名事件按到达顺序依次使用。每次投递使用稳定的幂等键。若不能让迟到的信号唤醒后续等待，请指定 `waitKey`。`ctx.waitForEvent<T>` 的泛型只提供 TypeScript 类型。使用外部数据前请校验实际内容。

## 编写可重放的代码

每次唤醒都会在同一次逻辑尝试里启动新的执行，从 `run` 开头重放。SDK 会复用已完成的步骤和等待结果。暂停时，局部变量、连接和内存中的定时器都会丢失。唤醒不消耗重试次数，[运行 ID](./runs) 保持不变。

- 按顺序逐个 `await` 工作流操作。把等待放在步骤之外。`Promise.all` 并发调用、嵌套操作或遗漏 `await` 都可能触发 `WORKFLOW_REPLAY_ERROR`。
- 保持等待顺序、事件名、子任务 ID、序列化后的子任务输入和分支判断稳定。涉及时间、随机数或外部数据的判断应使用输入或检查点中保存的值。
- 在一次执行内，每个步骤都需要唯一、非空的名称。循环中可加入业务 ID。保存小型 JSON 值，大文件只返回文件 ID。
- 把有副作用的操作放在步骤内。若写入成功后、提交检查点前发生崩溃，写入仍可能重复。给下游服务传入稳定的幂等键，例如 `ctx.runId + ":charge"`。
- 取消工作流后不会再唤醒它，已创建的子任务会继续运行。如有需要，在等待子任务期间从 `waitingFor.runId` 取得子运行 ID，[单独取消](./runs)该任务。

## 在普通任务中等待子任务

普通 `task()` 能为父任务预留执行槽时，可以用 `triggerAndWait`。在工作流内部调用 `triggerAndWait` 会抛出 `WORKFLOW_BLOCKING_WAIT`，请用 `ctx.run`。

把下面的任务放进 `workers/export.ts`，与[报告汇总任务](./tasks)一起发布。父任务等待子任务完成后，才决定是否生成报告文件。

```ts
import { AbortTaskRunError, queue, task } from "@flaretask/sdk"
import { summary } from "./report"

export const exportReport = task({
  id: "report.export",
  queue: queue({ name: "report-exports", concurrencyLimit: 1 }),
  async run(input: { rows: number[] }, ctx) {
    const child = await summary.triggerAndWait(input, {
      idempotencyKey: ctx.runId + ":summary",
      maxWaitMs: 90_000,
      signal: ctx.signal,
    })
    if (!child.ok) {
      if (!child.error.retryable) throw new AbortTaskRunError(child.error.message)
      throw new Error(child.error.message)
    }
    const file = await ctx.artifacts.upload(
      "report.json",
      JSON.stringify(child.output),
      { contentType: "application/json" },
    )
    return { summaryRunId: child.id, fileId: file.id }
  },
})
```

`triggerAndWait` 返回 `{ ok: true, id, runId, output }` 或 `{ ok: false, id, runId, error }`。父任务既可以返回部分结果，也可以抛出错误。提交失败、连接中断和等待超时会直接抛出异常，详见[等待结果](./runs)。

上例的子任务幂等键在父任务重试时保持不变。若子任务已失败，再次命中相同键会返回该失败运行。需要重新执行时，请明确选择新的业务键，并评估重复副作用。

## 只提交，不等待

```ts
import { task, tasks } from "@flaretask/sdk"
import type { summary } from "./report"

export const requestSummary = task({
  id: "report.request",
  async run(input: { rows: number[] }, ctx) {
    const handle = await tasks.trigger<typeof summary>("report.summary", input, {
      idempotencyKey: ctx.runId + ":summary",
    })
    return { summaryRunId: handle.runId }
  },
})
```

父任务会等待提交确认，然后返回子运行 ID。子任务稍后失败时，父任务的成功状态仍然保留。任务内部的 `tasks.trigger`、`tasks.triggerAndWait` 和任务句柄会使用当前尝试的授权，控制面验证父租约并关联 `parentRunId`。在运行详情中可以查看该关联。

## 用检查点复用结果

```ts
import { task } from "@flaretask/sdk"

export const reportBounds = task({
  id: "report.bounds",
  async run({ rows }: { rows: number[] }, ctx) {
    const bounds = await ctx.step.run("bounds-v1", async () => {
      if (rows.length === 0) throw new Error("Missing rows")
      return { min: Math.min(...rows), max: Math.max(...rows) }
    })
    const file = await ctx.artifacts.upload("bounds.json", JSON.stringify(bounds))
    return { fileId: file.id, bounds }
  },
})
```

如果上传文件失败，下一次尝试仍从 `run` 开头执行。执行器遇到同一个步骤键且已有成功提交的内联结果时，直接返回该值。失败的步骤会再次执行。

- 为每个逻辑步骤使用稳定、唯一的键。在循环里把业务 ID 放进键里。相同键只应对应一个结果。
- 步骤结果保持小而可序列化。大文件通过 `ctx.artifacts.upload` 保存，在步骤里只返回引用。
- 在普通任务的同一次尝试中重复调用相同键仍可能执行多次。外部写入成功到检查点提交之间也可能中断。涉及外部写入时，请给下游服务传入稳定的幂等键。

## 为 triggerAndWait 规划并发

使用 `triggerAndWait` 等待子任务期间，父任务继续占用执行槽和队列名额。父子任务共享并发上限为 1 的队列会互相等待。即便队列不同，也要为最深的等待链预留足够的执行槽。例如两层同步调用至少需要两个可用槽。资源不足时，可改用异步提交并由后续任务处理结果。

在普通任务中用 `trigger` 或 `triggerAndWait` 提交子任务时，子任务独立选择执行版本。发布切换期间要保证输入兼容。父任务取消或等待超时不会自动取消已经创建的子任务。需要主动取消时，先用 `trigger` 保存子运行 ID，再由有权限的服务端调用 `runs.cancel`。
