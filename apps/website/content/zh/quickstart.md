# 运行第一个任务

在本机运行 TypeScript 任务，并在控制台查看结果。入门项目包含 SDK、本地调度器和 Node.js 执行器，无需 Cloudflare 账号、项目密钥或 Docker。

## 启动本地项目

请准备 npm 和 **Node.js 24**（最低 22.19.0）。在准备存放新项目的目录中运行以下命令。按提示允许 npm 安装 [create-flaretask](https://www.npmjs.com/package/create-flaretask)，选择模板时按回车使用默认的 `tour`。

```sh
npm create flaretask@latest my-jobs
cd my-jobs
npm run dev
```

脚手架会创建 `my-jobs` 并安装依赖。如果目录已存在，请把前两行里的 `my-jobs` 换成新的目录名。首次运行会通过 Miniflare 在本机启动 Worker，构建并提交任务，再用 Node.js 进程执行。请保持终端开启。若不希望自动打开浏览器，可用 `npm run dev -- --no-open` 启动。

## 查看运行结果

打开终端打印的专用控制台链接。链接包含本地会话凭据，请勿出现在共享截图和日志中。根据运行 ID 找到 `report.summary`，查看输出。输入 `{ "rows": [2, 3] }` 时会得到以下结果。

```json
{ "count": 2, "mean": "2.50" }
```

把 `trigger.ts` 中的 `rows: [2, 3]` 改成 `rows: [4, 8]` 并保存。下一次运行的平均值应为 `"6.00"`。启动器监听 `workers/`、`trigger.ts` 和 `task.config.ts` 的改动。每次保存都可能再次提交任务，请使用测试数据，避免向真实系统写入。完成后还原示例输入，按 Ctrl+C 停止。

## 体验更多功能

在入门目录中依次尝试下列命令。启动另一个会话前，先退出当前会话。

| 命令 | 用途 |
| --- | --- |
| `npm run tour` | 运行 `workers/tour.ts` 中的示例并保持控制台开启 |
| `npm run dev -- --no-watch` | 执行一次任务并保留控制台，不监听文件变化 |
| `npm run demo` | 运行报表并打印结果后退出，适合快速自检 |
| `npm run tour -- --once` | 完成引导示例后退出 |
| `npm run reset` | 停止启动器后归档本地运行历史，保留远端版本选择 |

引导默认提交八个缩略图计算任务，并演示一次失败重试、手动调用日报任务和取消执行中的任务。`tour.review` 暂停时，可在控制台批准或拒绝草稿，也可以在终端回答审批问题。一次性模式会自动发送一个示例批准决定。可以运行 `npm run tour -- --jobs 20` 观察更大的批次。详见[控制台指南](./dashboard)。

[在线体验](https://flaretask.dev/zh#playground)在共享的 Cloudflare 环境中执行三个固定示例，请仅输入示例数字。用 `npm run dev` 启动的任务在本机运行。

## 阅读任务

打开 `workers/report.ts`。校验规则要求至少有一个数字，默认保留两位小数。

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

## 其他启动方式

如果只需要报表任务，可使用 `npm create flaretask@latest my-report -- --template basic`。精简模板不包含 `workers/tour.ts` 和 `tour` 命令。

### 下载 ZIP

[下载 TypeScript 入门项目](/flaretask-starter.zip)并解压。压缩包包含 FlareTask 工作区，安装第三方依赖仍需联网。在解压目录的上一级运行以下命令。

```sh
cd flaretask-starter
npm install
npm run dev
```

### 从源码生成项目

已有完整的 FlareTask 源码时，也可以在新的同级目录生成相同的入门项目。在仓库根目录运行以下命令。生成器会构建本地包，创建目录并安装依赖。

```sh
npm ci
npm run create -- ../my-flaretask --template tour
cd ../my-flaretask
npm run dev
```

## 检查构建产物

```sh
npm run typecheck
npm run scan
npm run build
```

扫描结果中会列出 `report.summary` 和项目包含的引导任务。构建命令检查任务导出，并把版本清单、代码包和依赖包写入 `.flaretask/build/`。阅读[工作原理](./concepts)，了解一次任务从提交到执行的过程。

## 连接远程环境

准备好[控制面和执行环境](./deployment)后再继续。发布前检查 `workers/` 目录。如果无需发布引导任务和示例定时计划，请把 `workers/tour.ts` 移出任务目录。

设置 `TASK_PLATFORM_API_URL` 为控制面的 HTTPS 根地址，`TASK_PLATFORM_PROJECT_ID` 和 `TASK_PLATFORM_ENV` 为目标项目及环境，`TASK_PLATFORM_API_KEY` 为对应的服务端凭据。入门项目读取进程环境变量，不会自动加载 `.env`。不要把密钥写入源码或浏览器代码。

```sh
npm run deploy
npm run trigger
```

入门项目保留远程环境的默认版本，把版本编号写入 `.flaretask/release.json`，并指定该版本提交任务。本地启动器单独使用 `.flaretask/local-release.json`。在远端控制面的 `/console` 中凭 `runId` 查看结果。修改任务或目标环境后，重新发布再触发。

接下来可以[从服务端调用任务](./trigger)、[迁移 Trigger.dev 任务](./trigger-dev)或[排查运行失败](./troubleshooting)。
