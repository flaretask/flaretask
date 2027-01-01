# 触发任务

从服务端调用 `trigger`，拿到运行 ID 后就能结束当前请求。将这个 ID 与业务记录一起保存，稍后用它[查询结果](./runs)。

## 在已有应用使用 SDK

[入门项目](./quickstart)已包含 SDK。在已有的 Node.js 应用中，请进入服务端目录，将 [@flaretask/sdk](https://www.npmjs.com/package/@flaretask/sdk) 安装为运行时依赖。

```sh
npm install @flaretask/sdk
```

SDK 会自动安装所需的协议包。如果只需提交任务，安装 SDK 即可。要在同一项目中构建和发布任务，请把[完整版 CLI](./cli) 加入开发依赖。下文示例从 `workers/report.ts` 导入任务类型。如果任务在另一个项目中，请共享类型并调整导入路径。

## 从服务端提交

在服务端设置 `TASK_PLATFORM_API_URL` 和 `TASK_PLATFORM_API_KEY`。地址指向控制面的根地址，SDK 会自动拼接 `/v1` 路径。以下示例调用[定义任务](./tasks)中的 `report.summary`。

```ts
import { tasks } from "@flaretask/sdk"
import type { summary } from "./workers/report"

export async function requestReport(reportId: string, rows: number[]) {
  const handle = await tasks.trigger<typeof summary>(
    "report.summary",
    { rows },
    {
      idempotencyKey: "report.summary:" + reportId,
      idempotencyKeyTTL: "24h",
      tags: ["report"],
    },
  )
  return { runId: handle.id, reused: handle.deduplicated }
}
```

只向有权查看该报告的用户返回运行信息。项目 API Key 应保留在服务端。已导入任务实现的服务端代码也可以直接调用 `summary.trigger({ rows })`。

如果你使用[入门项目](./quickstart)发布，示例会保留环境原来的默认版本。在其他服务中调用刚发布的任务时，请将 `.flaretask/release.json` 中的 `releaseId` 设为 `TASK_PLATFORM_RELEASE_ID`。

## 配置默认客户端

SDK 自动读取环境变量。其他运行环境可以在服务启动时调用 `configure`，显式设置的值优先。多次调用会合并配置。`resetConfiguration()` 清空显式设置，环境变量仍然生效。

```ts
import { configure } from "@flaretask/sdk"

export function initialize(apiUrl: string, apiKey: string) {
  configure({ apiUrl, apiKey, defaultReleaseMode: "strict-with-grace" })
}
```

同一进程需要访问多个项目时，为每组地址和密钥创建独立客户端，避免并发请求改写全局配置。

```ts
import { createTasksClient } from "@flaretask/sdk"

export function submit(apiUrl: string, apiKey: string, rows: number[]) {
  const client = createTasksClient({ apiUrl, apiKey })
  return client.trigger<{ rows: number[] }>("report.summary", { rows })
}
```

| 配置项 | 含义 | 全局配置读取的环境变量 |
| --- | --- | --- |
| `apiUrl` | 控制面根地址 | `TASK_PLATFORM_API_URL` |
| `apiKey` | 项目和环境对应的服务端密钥 | `TASK_PLATFORM_API_KEY` |
| `preferredReleaseId` | 指定发布版本 ID | `TASK_PLATFORM_RELEASE_ID` |
| `taskContentHash` | 任务内容哈希，64 位小写十六进制字符串 | `TASK_PLATFORM_CONTENT_HASH` |
| `defaultReleaseMode` | 默认版本选择策略 | 默认 `strict-with-grace` |
| `fetchImpl` | 自定义 `fetch` 实现，可用于测试或监控 | 默认 `globalThis.fetch` |

`createTasksClient` 要求显式提供 `apiUrl` 和 `apiKey`。在父任务内，优先使用 `tasks.trigger` 或任务句柄的 `.trigger`，由执行器传递当前尝试的凭据和父运行 ID。[工作流](./workflows)沿用相同的服务端触发接口。在工作流内用 `await ctx.run(child, input)` 等待子任务，等待期间释放父任务的执行槽。

## 触发选项

以下字段都可以省略。`tasks.trigger(id, input, options)` 和 `client.trigger(id, input, options)` 接收相同的第三个参数，任务句柄则使用 `.trigger(input, options)`。

| 字段 | 类型与约束 |
| --- | --- |
| `idempotencyKey` | 1 到 256 个字符。省略时每次请求生成新键 |
| `idempotencyKeyTTL` | 时长字符串或秒数，默认 7 天，向上取整到秒 |
| `idempotencyKeyTtlSec` | 1 到 31536000 的整数秒数，优先于 `idempotencyKeyTTL` |
| `delay` | 非负秒数、时长字符串、ISO 时间字符串或 `Date` |
| `runAt` | 指定绝对时间，使用 `Date` 或以 `Z` 结尾的 ISO 时间字符串 |
| `delaySec` | 旧版延迟字段，0 到 31536000 的整数秒数 |
| `concurrencyKey` | 1 到 256 个字符，配合任务定义中的并发上限 |
| `queue` | 队列名或含 `name` 的对象。只发送名称，长度为 1 到 128 个字符 |
| `tags` | 最多 16 个标签，每个 1 到 64 个字符 |
| `parentRunId` | 关联已有运行。任务内部使用当前尝试对应的父运行 ID |
| `releaseMode` | `strict-with-grace`、`strict` 或 `latest` |
| `releaseWaitTimeoutSec` | 等待版本就绪的上限，5 到 600 秒，默认 120 秒 |
| `poolOverride` | 本次运行使用的资源池，例如 `cloudflare` 或已授权的自有池 |
| `issuePublicReadToken` | 传 `{}` 签发单次运行的只读令牌。`ttlSec` 可设 30 到 86400 秒，默认 900 秒 |

时间字段只选一个。`triggerAndWait` 还接受 `pollTimeoutSec`、`maxWaitMs` 和 `signal`，见[等待结果](./runs)。

## 选择执行版本

`latest` 使用当前环境的默认版本。其他模式先查 `preferredReleaseId`，指定的 ID 不存在时返回 404。未指定 ID 时会查 `taskContentHash`，哈希没有匹配项时使用环境默认版本。需要强制指定某一版本时，请使用版本 ID。

若选中的版本仍在构建或验证，`strict` 立即返回 409，`strict-with-grace` 接受请求并返回 `waiting_release`。超过等待时间后运行会失败。运行一旦创建，后续重试继续使用该运行绑定的版本。

## 识别响应与错误

`TriggerHandle` 中的 `id` 与 `runId` 相同，`releaseId` 指向执行版本，`status` 是提交时的状态快照。`deduplicated: true` 表示命中了已有运行。请求了只读令牌时，响应还包含 `publicAccessToken`，可读取该运行的详情、日志和产物。请将它当作短期凭据保管。

对于非 2xx 响应，SDK 抛出 `TaskApiError`，可读取 `status`、`body` 和可选的 `code`。错误消息也包含响应正文，写入日志前请脱敏。请求成功后发生的执行错误要通过 `runs.wait` 或 `runs.retrieve` 检查。

| HTTP 状态 | 处理建议 |
| --- | --- |
| 400 | 检查字段类型、延迟格式和长度限制 |
| 401 / 403 | 检查凭据、目标环境和资源池授权 |
| 404 | 检查 `RELEASE_NOT_FOUND` 或 `TASK_NOT_IN_RELEASE`，核对目标版本的任务清单 |
| 409 | `IDEMPOTENCY_CONFLICT` 表示相同键对应不同任务或输入。`RELEASE_NOT_READY` 表示版本仍未就绪 |
| 410 / 422 | 当前版本已停用或构建失败，请选择可用版本 |

连接中断时，请求可能已经被接受。使用相同的[幂等键和输入](./queues)重试提交，避免重复创建运行。
