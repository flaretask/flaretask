# 触发任务

当你的网站需要把耗时工作交给后台处理时，在服务端调用一行 `tasks.trigger(...)` 即可。平台接收请求后会立即在几毫秒内返回 `runId`（运行编号），让你的接口迅速响应前端，无需等待任务跑完。

## 1. 安装与配置环境变量

在你现有的任何 Node.js 20+ 或 TypeScript 后端（Next.js、Hono、Express、Nuxt、Astro、Cloudflare Workers）中安装客户端 SDK：

```sh
npm install @flaretask/sdk
```

在服务端配置这两个环境变量（在你的任务目录里运行 `npm run env` 就能一键打印出来）：

```dotenv
TASK_PLATFORM_API_URL=https://api.example.com
TASK_PLATFORM_API_KEY=your_project_key
```

SDK 导出的 `tasks` 和 `runs` 会自动读取这两个环境变量，开箱即用，无需手动初始化客户端！

## 2. 从服务端发起任务

### 按任务 ID 字符串触发 *（任务在独立文件夹时也能直接调）*

```ts
import { tasks } from "@flaretask/sdk"

export async function queueWelcomeEmail(userId: string, email: string, name: string) {
  const handle = await tasks.trigger(
    "email.welcome",
    { to: email, name },
    {
      idempotencyKey: `welcome:${userId}`,
      tags: ["onboarding", `user:${userId}`],
    },
  )

  return { runId: handle.runId, reusedExisting: handle.deduplicated }
}
```

### 带完整 TypeScript 类型提示触发 *（单仓库推荐）*

如果网站代码和 `workers/` 在同一个代码仓库里：
- 推荐用 `import type { sendWelcomeEmail } from "./workers/email"` 配合 `tasks.trigger<typeof sendWelcomeEmail>("email.welcome", input)`——既有完美的参数类型检查，又不会把后台依赖打进网站接口。
- 如果在另一个后台任务内部已经直接导入了任务对象，也可以直接写 `await sendWelcomeEmail.trigger(input)`（还会自动帮你计算该任务配置的 `concurrency.key(input)` 并发键）。

## 3. 常用触发选项（第三个参数）

所有选项均可选，按需组合：

```ts
await tasks.trigger("report.summary", { rows: [10, 20] }, {
  delay: "15m",                         // 延迟 15 分钟后再开始执行
  idempotencyKey: "report:order-42",    // 防止用户连点或网络重试造成重复执行
  idempotencyKeyTTL: "24h",             // 该防重键在 24 小时内有效
  tags: ["monthly", "customer:acme"],   // 打上标签，方便在控制台筛选
})
```

| 选项 | 适用场景与格式说明 |
| --- | --- |
| `delay` | 延迟一段时间后执行：支持 `"30s"`、`"15m"`、`"24h"`、`"7d"`、秒数或未来的 `Date` |
| `runAt` | 指定具体的未来时刻启动（`Date` 或以 `Z` 结尾的 UTC ISO 时间；与 `delay` 二选一） |
| `idempotencyKey` | 防重幂等键（`1–256` 字符）。有效期内用相同的键和相同参数重复触发时，不会新建任务，而是直接返回原 `runId`（`deduplicated: true`） |
| `idempotencyKeyTTL` | 幂等键记忆时长，默认 `"7d"`（7 天），最长可设 `"365d"` |
| `tags` | 给本次运行打上最多 `16` 个字符串标签（每个 `1–64` 字符），便于在控制台或 `runs.list` 按业务筛选 |
| `concurrencyKey` | 按单个客户/工作区隔离并发上限（如 `"workspace:42"`），详见[并发、延迟与防重](./queues) |
| `queue` | 临时覆盖该任务默认使用的队列名称 |
| `poolOverride` | 指定本次运行发往 `"cloudflare"` 或某个[自有服务器池](./runners) |
| `issuePublicReadToken` | 传 `{}`（或 `{ ttlSec: 900 }`）会额外签发一个 `handle.publicAccessToken`——仅限查看**这一条**运行进度的短期只读令牌 |

## 4. 处理提交阶段的报错

`tasks.trigger` 只负责把任务提交进队列；如果提交请求本身不合法（如密钥填错或任务名拼错），SDK 会抛出 `TaskApiError`（可读取 `.status`、`.code` 和 `.body`）：

| HTTP 状态码 | 常见原因与排查方向 |
| --- | --- |
| `400` | 触发选项格式有误（例如 `delay` 字符串写错或标签超过 64 字符） |
| `401` / `403` | `TASK_PLATFORM_API_KEY` 未配置、填错，或无权访问目标执行池 |
| `404` | `TASK_NOT_IN_RELEASE`——新增或改名任务后忘了运行 `npm run deploy` 发布到云端 |
| `409` | `IDEMPOTENCY_CONFLICT`——复用了同一个 `idempotencyKey`，但传入的 JSON 参数或任务 ID 跟上次不一样 |

*（注：任务进入后台后在 `run()` 内部发生的业务报错，请通过[查询状态与结果](./runs)或[控制台](./dashboard)查看。）*

> [!DETAILS] 进阶用法：在 Cloudflare Workers 中使用 `createTasksClient` 或锁定特定版本
> 如果你的调用方本身跑在没有全局 `process.env` 的环境（如使用 `env` 绑定的 Cloudflare Worker），或者同一个后端进程需要同时连接多个不同的 FlareTask 项目，可以用 `createTasksClient` 创建隔离的客户端实例：
>
> ```ts
> import { createTasksClient } from "@flaretask/sdk"
>
> export function triggerFromWorker(env: { API_URL: string; API_KEY: string }) {
>   const client = createTasksClient({
>     apiUrl: env.API_URL,
>     apiKey: env.API_KEY,
>   })
>   return client.trigger("report.summary", { rows: [2, 3] })
> }
> ```
>
> 默认情况下，新触发的任务会自动使用云端当前生效的默认版本；如果你在灰度发布期间需要锁定某个特定版本，可配置 `preferredReleaseId`（或环境变量 `TASK_PLATFORM_RELEASE_ID`）——详见[多环境发布与回滚](./deployment)。
