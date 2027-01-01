# FlareTask 开发文档

FlareTask 可以运行 TypeScript 任务、重试失败的工作，并在定时器到期、审批完成或子任务结束后恢复工作流。使用 Node.js 和 npm 就能[在本机运行入门项目](./quickstart)。之后可以[部署到 Cloudflare](./deployment)，或[接入自己的服务器](./runners)执行任务。

## 从一份报告开始

请准备 npm 和 Node.js 24（最低 22.19.0），在选择模板时使用默认的 `tour`。

```sh
npm create flaretask@latest my-jobs
cd my-jobs
npm run dev
```

打开终端给出的控制台链接，按[快速开始](./quickstart)修改 `report.summary` 的输入并查看新的结果。也可以[在浏览器中运行真实任务](https://flaretask.dev/zh#playground)。在线体验使用共享环境，请仅输入示例数据。

## 在已有应用中触发任务

在服务端项目中安装 [SDK](https://www.npmjs.com/package/@flaretask/sdk)。

```sh
npm install @flaretask/sdk
```

[发布任务](./deployment)后，用控制面地址和项目密钥[配置 SDK](./trigger)。如果由入门项目发布，请将 `TASK_PLATFORM_RELEASE_ID` 设为 `.flaretask/release.json` 中的远端版本编号。

```ts
import { tasks } from "@flaretask/sdk"

const run = await tasks.trigger("report.summary", { rows: [2, 3] })
console.log(run.runId, run.releaseId)
```

FlareTask 接收请求后，调用就会返回。打开[控制台](./dashboard)查看运行记录，或在应用里[读取状态和结果](./runs)。对这两行数据，任务执行成功后会返回数量 2 和平均值 `"2.50"`。

## 按目标选择文档

| 目标 | 推荐阅读 |
| --- | --- |
| 了解一次运行如何交给执行器，以及出错后会怎样 | [核心概念](./concepts)和[重试与生命周期钩子](./runtime) |
| 将耗时操作移出 Next.js 请求 | [Next.js Server Actions](./nextjs)和[任务触发选项](./trigger) |
| 迁移现有任务并在切换前核对行为 | [从 Trigger.dev 迁移](./trigger-dev) |
| 控制执行时间和并发数量 | [队列与幂等](./queues)和[定时计划](./schedules) |
| 等待人工审批、定时器、Webhook 或子任务 | [可暂停和恢复的工作流与步骤](./workflows) |
| 接入使用其他语言编写的服务 | [HTTP API](./http)和[运行接口](./http-runs) |
| 定位失败任务或核对发布结果 | [控制台](./dashboard)和[排障指南](./troubleshooting) |

## 发布与运维

通过[命令行参考](./cli)和[项目配置](./config)了解任务扫描与构建产物。在更改共享环境的默认版本前，先阅读[发布与回滚](./deployment)。

要访问内网资源，可以接入[自托管执行器](./runners)，并将[运行时密钥](./secrets)限定在对应的执行池。自行开发执行器时，从[执行器协议](./protocol)开始。
