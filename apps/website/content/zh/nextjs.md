# Next.js Server Actions

通过 Server Action 提交 `report.summary`，在报告生成期间就向页面返回运行 ID。仅导入任务类型，既能让 TypeScript 检查输入，又能避免在请求处理代码中加载任务实现。

## 准备项目

在 Next.js 项目中安装[服务端 SDK](./trigger) 和 Zod。下文的报表示例会用 Zod 校验输入。

```sh
npm install @flaretask/sdk zod@4
```

按照[定义任务](./tasks)中的示例创建 `workers/report.ts` 并发布到目标环境。在 Next.js 服务端设置 `TASK_PLATFORM_API_URL` 和 `TASK_PLATFORM_API_KEY`。两个变量都保留在服务端，尤其不要为密钥添加 `NEXT_PUBLIC_` 前缀。如果通过入门项目发布，还需要将 `TASK_PLATFORM_RELEASE_ID` 设为 `.flaretask/release.json` 中的远端版本编号。

示例通过应用自己的 `lib/reports.ts` 访问数据。在页面使用这个操作前，先提供两个函数。

| 函数 | 应用需要实现的行为 |
| --- | --- |
| `loadReportForCurrentUser(reportId)` | 验证登录用户与访问权限。无权访问时返回 `null`，否则返回报告，包含全局唯一字符串 `id`、数字修订号 `revision`、`rows: number[]` 和该修订可选的 `runId` |
| `saveReportRun(id, revision, runId)` | 再次检查权限，只为指定修订记录运行 ID。重复保存相同映射应当成功 |

每当输入发生变化就更新修订号。若报告 ID 仅在租户内部唯一，幂等键还应包含从可信来源取得的租户 ID。

## 在 Server Action 中提交任务

把以下代码放入 `app/actions.ts`。客户端只提交报告 ID。服务端从经过授权的记录中取得数据，再决定要触发的任务、标签和幂等键。

```ts
"use server"

import { tasks } from "@flaretask/sdk"
import type { summary } from "../workers/report"
import { loadReportForCurrentUser, saveReportRun } from "../lib/reports"

export async function requestSummary(reportId: string) {
  if (typeof reportId !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(reportId)) {
    throw new Error("Invalid report ID")
  }

  const report = await loadReportForCurrentUser(reportId)
  if (!report) throw new Error("Report unavailable")
  if (!report.rows.length || !report.rows.every(Number.isFinite)) {
    throw new Error("Report requires numeric rows")
  }

  const run = await tasks.trigger<typeof summary>(
    "report.summary",
    { rows: report.rows },
    {
      idempotencyKey: "report.summary:" + report.id + ":" + report.revision,
      idempotencyKeyTTL: "24h",
      tags: ["report"],
    },
  )

  await saveReportRun(report.id, report.revision, run.runId)
  return { runId: run.runId, status: run.status }
}
```

当数据为 `[2, 3]` 且省略 `decimals` 时，任务采用默认值 2，返回 `{ count: 2, mean: "2.50" }`。泛型负责在编译时检查输入类型，字符串 `"report.summary"` 仍需与已发布的任务 ID 一致。

如果提交后网络中断，或保存映射失败，使用相同的报告修订和完全相同的数据重试该操作。24 小时有效期内，幂等键可帮助服务端找回原运行 ID。错误详情保留在服务端日志中，只向浏览器返回适合用户查看的信息。

## 从服务端检查进度

在仅供服务端使用的辅助函数中，每次都通过已授权的报告记录取得运行 ID，避免调用者借助项目 API Key 查询任意运行。

```ts
import { runs } from "@flaretask/sdk"
import { loadReportForCurrentUser } from "../lib/reports"

export async function getSummaryStatus(reportId: string) {
  const report = await loadReportForCurrentUser(reportId)
  if (!report?.runId) return null

  const run = await runs.retrieve(report.runId)
  if (run.taskId !== "report.summary") return null
  return { status: run.status, attempts: run.attemptCount }
}
```

可以在 Server Component 或受保护的路由中使用返回的状态。运行成功后，检查 `run.output`，仅向查看者返回其有权读取的字段。内联输出和 R2 输出的处理方式见[管理运行](./runs)。

## 在 Next.js 中处理请求上下文

在网站中读取 Cookie 和请求头，仅向后台任务传递所需数据。任务及其共享模块应避免导入 `next/headers`、`next/cookies`、`next/navigation` 或 `next/cache`。

单次运行的[只读令牌](./http)能让授权用户直接查看该运行，包括日志和产物。如果只需展示进度，使用上面的服务端辅助函数即可。项目 API Key、用户会话 Cookie 和包含密钥的任务输入都不应返回给浏览器。
