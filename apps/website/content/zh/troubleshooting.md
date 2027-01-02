# 常见问题排查

从本地安装、第一次部署到接入网站的过程中遇到报错了？不用去翻底层源码，直接对照下面最常见的 7 个现象逐条解决。

## 1. 提示「Node.js 版本过低」或启动时报 `undici` 错误

在当前终端窗口检查一下你的 Node.js 版本：

```sh
node -v
```

- **运行本地开发环境与 CLI（`npm run dev`、`npm run deploy`）**：推荐使用 **Node.js 24**（最低 `22.19.0`），因为本地模拟 Cloudflare 环境需要新版 Node 内置能力。
- **你自己的网站后端（仅安装 `@flaretask/sdk` 发请求）**：**Node.js 20、22、24 全部支持**！如果你的 Next.js 老项目跑在 Node 20 上，完全不用为了调用任务而升级网站的 Node 版本。

如果你装了 `nvm`（或 `fnm`），不用删掉重建项目，直接在任务目录切换版本即可：

```sh
nvm install 24
nvm use 24
npm run dev
```

*（没装 `nvm`？也可以在 `my-jobs` 里直接运行 `npx node@24 packages/local/dist/index.mjs dev` 临时用 Node 24 启动，不影响电脑上的其他项目。）*

## 2. `npm run deploy` 部署到一半停住了怎么办？

关于 Cloudflare 账号准备、每一步终端提示和全部部署报错的详细对照，请看专门的 **[《部署全流程与避坑指南》](./deploy-guide)**。遇到中断时**千万不要删掉项目里的 `.flaretask/` 目录**，先按这三点快速排查：

1. **检查 Cloudflare 账号两项前置开关**：打开 [Cloudflare 控制台](https://dash.cloudflare.com/)，确认已开通 **Workers 付费套餐（Workers Paid）**、点开过一次 **Workers & Pages** 激活了 `workers.dev` 子域名，并且开通了 **R2 存储**。
2. **浏览器没弹出授权页**：确保在有图形界面的电脑终端里运行，在浏览器弹出的 Wrangler 授权页点 **Allow（允许）** 后回到终端。
3. **首次创建容器时的临时网络波动**：直接在**同一个文件夹**里再运行一次 `npm run deploy`，它会自动从上次中断的地方接着往下走。

## 3. 为什么任务里读不到 `process.env.OPENAI_API_KEY`（值为空）？

这是新手排名第一的常见坑：**写在 Next.js 网站 `.env.local` 里的变量只存在于你的网站服务器上，不会自动传进 Cloudflare 的任务容器里！**

- **云端环境**：运行 `npm run dashboard` 打开云端控制台，点开 **Secrets** 页面把 `OPENAI_API_KEY` 填进去保存即可（无需重新部署代码，详见[调用外部 API 与密钥](./secrets)）。
- **本地 `npm run dev`**：为了安全，云端密钥不会反向下载到本机。本地调试时请准备测试专用 Key，用 `NODE_OPTIONS="--env-file=.env.dev" npm run dev` 启动。

## 4. 网站调用任务时报错 `404 TASK_NOT_IN_RELEASE`（找不到任务）

说明云端当前生效的版本里还没有这个任务 ID，花 30 秒检查三件事：
1. **改完代码部署了吗？** 在本地新建或改名了任务之后，必须运行一次 `npm run deploy`（或 `npx flaretask deploy`）发布到云端。
2. **任务文件有没有直接导出？** 确认文件放在 `workers/` 目录下，且直接 `export const xxx = task({ id: "固定字符串", ... })`。可以运行 `npm run scan`（或 `npx flaretask scan`）看看扫描结果里有没有你的任务 ID。
3. **网站的环境变量填对了吗？** 在任务目录运行 `npm run env`，核对你网站 `.env.local` 里的 `TASK_PLATFORM_API_URL` 和 `TASK_PLATFORM_API_KEY` 是否一致。

## 5. 终端提示 `flaretask: command not found`（找不到命令）

FlareTask 不需要全局安装，在不同项目里这样敲命令就不会错：
- **在 `npm create flaretask@latest` 创建的入门项目里**：直接用 `npm run dev`、`npm run deploy`、`npm run trigger`、`npm run dashboard`、`npm run env`、`npm run remove`；如果想跑其他子命令，前面加上 `npx`，例如 `npx flaretask runs list`。
- **在你已有的 Next.js / Node.js 项目里**：先执行 `npm install --save-dev @flaretask/cli`，然后统一加上 `npx flaretask ...`（例如 `npx flaretask deploy`、`npx flaretask logs <runId> --follow`）。

## 6. 任务提交后为什么在 `queued`（排队中）停了好几秒才开始跑？

- **闲置后的首次冷启动（Cold Start）**：如果隔了一段时间没跑任务，Cloudflare 需要花几秒钟拉起一个新的安全容器实例；紧接着再发任务就会直接复用热容器，毫秒级开跑。
- **同时发了很多并发任务**：一键引导部署默认最多同时并行跑 **4 个容器实例**（`--cap 4`）。如果是大模型 API 调用、发邮件、推送 Webhook 这类轻量 I/O 任务，在任务上设置 `machine: "io"`（或 `pool: "worker"`）即可让**单容器复用高达 16 路并发**！重型 CPU/内存任务可运行 `npm run deploy -- --cap 8` 扩容容器上限。
- **代码里限制了队列并发**：检查任务是不是配了 `queue({ concurrencyLimit: 1 })` 单线程排队——详见[并发、延迟与防重](./queues)。

## 7. 常见错误码一眼速查

在 `npm run dashboard` 点开失败记录（或运行 `npx flaretask logs <runId>`），对照错误码就能直接定位原因：

| 错误码 / 状态码 | 大白话原因与解决办法 |
| --- | --- |
| `SCHEMA_VALIDATION_ERROR` | 调用 `tasks.trigger(...)` 时传的参数不符合任务定义的 Zod `schema` 格式。修改调用方传入的参数即可（格式错误不会自动重试） |
| `ABORT_TASK_RUN` | 你在任务代码里主动抛出了 `AbortTaskRunError` 要求立即停止并不再重试。看一眼详情页里的错误消息即可 |
| `401` 或 `403` | `TASK_PLATFORM_API_KEY` 没配、复制时多带了引号/空格，或者拿错了其他项目环境的密钥 |
| `409 IDEMPOTENCY_CONFLICT` | 你用了同一个 `idempotencyKey`（防重幂等键），但前后两次传的**参数内容或任务名不一样**。如果参数变了，请在幂等键里拼上版本号或换一个新键 |
| `WORKFLOW_BLOCKING_WAIT` | 在 `workflow()` 工作流里误用了普通任务的 `triggerAndWait`。请改成 `await ctx.run(子任务, 参数)`，等待期间还能释放容器名额 |
| `WORKFLOW_REPLAY_ERROR` | 工作流恢复执行时步骤顺序变了、漏写了 `await` 或用了 `Promise.all` 并发等待——详见[工作流编写规则](./workflows) |
| `ACK_TIMEOUT` / `LEASE_EXPIRED` | 容器或自托管机器在执行中途断网或内存超限退出。只要还有剩余重试次数，平台会自动重新派发；大内存任务可调高 `machine` 规格 |

> [!DETAILS] 常用默认上限速查表
> | 配置项 | 默认值与可调范围 |
> | --- | --- |
> | 单次运行超时 `maxDuration` | 默认 `5m`（5 分钟），最高可设 `7d`（7 天） |
> | 自动重试次数 `retry.maxAttempts` | 默认 `3` 次（首次执行 + 失败自动重试 2 次），可设 `1–20` 次 |
> | 参数、结果与归档包体积 | 超过 `128 KiB` 的参数/结果自动转存 R2（归档结果保留长达 `30 天` 仍可签名下载）；单次 PUT 上限 `64 MiB`，R2 分片上传最高支持 `512 MiB` |
> | 实时流式日志条数 | 运行期间每 `2.5 秒`自动刷新上报，单次尝试最多记录 `5,000` 行（日志接口支持分页读取高达 `2,500` 个分块及 `?cursor=` 增量拉取） |
> | 标签 `tags` 数量 | 每次运行最多 `16` 个标签，每个 `1–64` 字符 |
> | 防重幂等键 `idempotencyKey` | `1–256` 字符，默认记住 `7 天`（最高可设 `365d`） |
