# 从网站调用你的任务

任务部署到 Cloudflare 后，你的网站后端（无论是 Next.js、Hono、Express、Nuxt 还是 Astro）只需要**两个环境变量 + 三行代码**，就能随时把耗时任务交给云端去跑。

## 1. 先用一个 4 行小脚本验证云端调用

[完成 Cloudflare 部署](./deploy)后，我们先在 `my-jobs` 文件夹里新建一个极简脚本 `send-report.mjs`，亲眼看看外部程序是怎么调用云端任务的：

```js
import { tasks } from "@flaretask/sdk"

const run = await tasks.trigger("report.summary", { rows: [10, 20] })
console.log(run.runId)
```

接着在 `my-jobs` 里运行下面两行命令。第一行会把你的云端连接地址 `TASK_PLATFORM_API_URL` 和项目密钥 `TASK_PLATFORM_API_KEY` 自动导出到 `.env.local`；第二行带上这份配置发送请求：

```sh
npm run env -- --write .env.local
node --env-file=.env.local send-report.mjs
```

你会发现终端几乎在一瞬间就打印出了一个 `runId`（形如 `run_s0_...`）并结束了——调用方完全不用傻等容器跑完！打开 `npm run dashboard` 搜索这个编号，就能看到云端算出来的结果 **15.00**。

## 2. 搬进你自己的网站项目

1. 打开**你自己的网站项目**终端，安装轻量的客户端 SDK（支持 Node.js 20、22 和 24）：

```sh
npm install @flaretask/sdk
```

2. 把刚才 `my-jobs/.env.local` 里的 `TASK_PLATFORM_API_URL` 和 `TASK_PLATFORM_API_KEY`（也可以随时在 `my-jobs` 里运行 `npm run env` 查看），复制到你网站项目的 `.env.local` 以及部署平台（如 Vercel、Cloudflare、Railway）的环境变量设置里。
3. 在你网站的服务端接口或 Server Action 里写上 `await tasks.trigger("report.summary", { rows: [10, 20] })` 就大功告成了！

> [!WARNING] 密钥只能放在服务端
> 任何拿到 `TASK_PLATFORM_API_KEY` 的人都可以向你的云端提交任务。请只在服务端读取它，**千万不要**加 `NEXT_PUBLIC_` 或 `VITE_` 前缀暴露给前端浏览器，也不要把 `.env.local` 提交到 Git。

## 下一步：前端实时显示进度 & 单仓库合并

现在你的后端已经能触发任务并拿到 `runId` 了。接下来最常见的两个需求，点下一篇就能直接抄代码：
- **在网页上点击按钮、显示「正在后台生成…」并自动刷出结果**，或者想把 `workers/` 直接放进你的 Next.js 仓库里共享 TypeScript 类型 → **[接入 Next.js（前后端完整示例）](./nextjs)**
- **在任务里调用 OpenAI、Resend 发邮件并配置第三方 API Key** → **[调用外部 API 与密钥](./secrets)**
