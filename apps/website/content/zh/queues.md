# 并发、延迟与防重

在实际业务里，光能把任务丢到后台还不够，你很快会遇到三个现实问题——FlareTask 分别用三个简单的选项帮你解决：
1. **共享队列限流（`queue`）** —— 第三方 AI 接口或数据库扛不住同时 100 个请求？限制该队列最多同时跑几个任务。
2. **按客户隔离并发（`concurrency`）** —— 某个大客户一口气传了 200 个文件，不能让他把其他普通用户的任务全堵死！限制每个客户同一时刻只能跑 1 个。
3. **一次性延迟（`delay`）与防重提交（`idempotencyKey`）** —— 用户注册 24 小时后再发回访邮件，以及防止用户手快连点两次按钮扣两次费。

## 1. 限制总并发与单客户并发

假设你的文档索引任务调用的外部 AI 接口总共只允许 4 个并发，同时你希望同一个工作区（`workspaceId`）内部的任务严格按顺序一个个跑：

```ts
import { queue, task } from "@flaretask/sdk"

type IndexInput = { workspaceId: string; documentIds: string[] }

// 多个不同的任务如果共用同一个外部接口，可以导入并复用同一个 queue 对象
export const aiQueue = queue({ name: "ai-indexing", concurrencyLimit: 4 })

export const indexBatch = task({
  id: "index.batch",
  queue: aiQueue,
  concurrency: {
    key: (input: IndexInput) => `workspace:${input.workspaceId}`,
    limit: 1,
  },
  async run(input: IndexInput) {
    return { indexedCount: new Set(input.documentIds).size }
  },
})
```

### 触发任务时如何传递单客户并发键

- **直接调任务对象 `indexBatch.trigger(input)`**：SDK 会自动运行你定义的 `concurrency.key(input)` 函数，无需手动传键！
- **按字符串 ID 调 `tasks.trigger("index.batch", input, ...)`**（例如在独立的 Next.js 仓库里调用）：在第三个参数里显式传一下 `concurrencyKey` 即可：

```ts
import { tasks } from "@flaretask/sdk"

await tasks.trigger(
  "index.batch",
  { workspaceId: "ws_42", documentIds: ["doc_1", "doc_2"] },
  {
    concurrencyKey: "workspace:ws_42",
    idempotencyKey: "index:ws_42:batch_99",
  },
)
```

> [!TIP] 排队和休眠不会浪费资源
> 超出并发上限的任务会在 `queued` 状态安心排队，不消耗重试次数。更贴心的是，处于失败等待重试（`retry_wait`）或[工作流休眠等待](./workflows)（`waiting`）的任务会自动**让出并发名额**，让其他任务先跑！

## 2. 一次性延迟执行（`delay` 或 `runAt`）

想在用户注册 24 小时后发一封新手引导邮件，或者在下单 30 分钟未付款时自动关闭订单？触发任何普通任务时加上 `delay` 或 `runAt` 即可：

```ts
import { tasks } from "@flaretask/sdk"

// 从现在起推迟 24 小时执行
await tasks.trigger("email.followup", { userId: "u_123" }, {
  delay: "24h",
  tags: ["onboarding"],
})

// 或者指定一个准确的未来时间点执行
const launchDate = new Date("2027-02-01T09:00:00Z")
await tasks.trigger("campaign.announce", { campaignId: "feb-launch" }, {
  runAt: launchDate,
})
```

- `delay` 支持 `"500ms"`、`"30s"`、`"15m"`、`"24h"`、`"7d"`、组合时长 `"1h30m"` 或秒数。
- 如果在到期前用户已经付款、不需要再跑这个延迟任务了，只需用保存下来的 `runId` 调用 [`await runs.cancel(runId)`](./runs) 就能随时取消！
- 如果是「每天早上 9 点」这种周期性重复任务，请看[定时任务（Cron）](./schedules)。

## 3. 防止连点与重复提交（`idempotencyKey`）

用户手快连点两次按钮、手机弱网自动重发请求，或者 Stripe / 微信支付重复推送了同一条 Webhook，都很容易触发两次任务。只要传入一个跟业务单号绑定的 `idempotencyKey`（防重幂等键），FlareTask 就能保证同一件事只创建一条运行：

```ts
const handle = await tasks.trigger(
  "invoice.generate",
  { orderId: "ord_881" },
  {
    idempotencyKey: "invoice:ord_881",
    idempotencyKeyTTL: "7d",
  },
)

if (handle.deduplicated) {
  console.log("之前已经提交过了，直接复用原运行编号:", handle.runId)
}
```

| 传入 `idempotencyKey` 时的各种情况 | 平台如何处理 |
| --- | --- |
| 不传 `idempotencyKey` | 每次调用都创建一条全新的运行 |
| 有效期内**键相同 + 任务与参数完全一致** | 不重复执行，直接返回原来的 `runId`（`deduplicated: true`） |
| 有效期内**键相同，但任务名或 JSON 参数变了** | 返回 `409 IDEMPOTENCY_CONFLICT` 报错，防止代码写串了键名导致悄悄拿到旧数据 |
| 超过有效期（默认记 `7d`，最长 `365d`） | 允许创建新运行 |

> [!DETAILS] 进阶说明：多分片调度与下游业务幂等
> - **单分片默认配置与高吞吐多分片**：一键引导部署默认使用单调度分片，队列与客户并发上限在整个环境内精确计数。如果大型自建环境开启了多调度分片，平台会自动把相同 `concurrencyKey` 或同名队列路由到同一分片；请勿单纯把队列并发上限当作跨业务的分布式全局互斥锁。
> - **数据库与扣款接口自身的防重**：`idempotencyKey` 负责拦截**重复提交**；而如果任务跑到一半容器断网自动重试，`run()` 会重新执行。因此涉及真实扣款或写库时，建议把 `ctx.idempotencyKey` 或订单唯一号一并传给支付接口或数据库唯一索引，做到双重保险。
