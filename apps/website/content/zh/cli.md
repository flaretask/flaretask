# 命令行工具

FlareTask CLI 负责扫描 `workers/` 任务文件、启动本地模拟环境与控制台、免 Docker 一键部署到 Cloudflare、在终端直接查看云端运行日志，以及同步第三方运行时密钥。

> [!TIP] 一眼分清：什么时候敲 `npm run ...`，什么时候敲 `npx flaretask ...`？
> - **在 `npm create flaretask@latest` 创建的入门项目里**：`package.json` 已经配好了最常用的快捷脚本（`npm run dev`、`npm run deploy`、`npm run dashboard`、`npm run env`）；想用其他进阶子命令时，前面加上 **`npx flaretask ...`** 即可。
> - **在你已有的 Next.js / Node.js 项目里**：安装 `@flaretask/cli` 开发依赖后，统一使用 **`npx flaretask ...`**（或者把常用命令写进你自己的 `package.json` `scripts` 里）。

## 1. 入门项目内置快捷命令（`npm run`）

在 `my-jobs` 目录里输入 `npm run` 可以看到全部快捷脚本：

| 命令 | 作用说明 |
| --- | --- |
| `npm run dev` | 启动本地执行器与网页控制台，保存代码自动重跑（加 `-- --no-open` 不自动弹窗；加 `-- --no-watch` 关闭自动重跑） |
| `npm run demo` | 在本地跑一次示例任务，打印结果后立即退出 |
| `npm run tour` | 交互式体验并行任务、失败自动重试、任务取消与人工审批（加 `-- --once` 跑完自动退出；加 `-- --jobs 20` 体验更多并发） |
| `npm run reset` | 归档清空 `.flaretask/local/` 下的本地测试历史，不影响云端部署记录 |
| `npm run deploy -- --dry-run` | 在不登录 Cloudflare 的情况下，本机预览即将发布的任务、定时计划与云资源清单 |
| `npm run deploy` | [一键部署到 Cloudflare](./deploy)，自动自检容器并切换为线上默认版本（默认最大并行 4 个容器，可用 `-- --cap 8` 扩容） |
| `npm run trigger` | 在云端触发一次 `trigger.ts` 并打印结果 |
| `npm run dashboard` | 在浏览器打开云端可视化控制台，并可一键复制登录密钥 |
| `npm run env` | 打印供你网站后端使用的 `TASK_PLATFORM_API_URL` 和 `TASK_PLATFORM_API_KEY`（加 `-- --write .env.local` 直接写入文件） |
| `npm run remove` | 手动输入 `delete production` 确认后，彻底删除本次引导部署创建的云端资源（本地代码完好保留） |
| `npm run typecheck`、`npm run scan`、`npm run build` | 依次用于检查 TypeScript 类型、查看扫描出的任务 JSON、或在 `.flaretask/build/` 生成本地打包产物 |
| `npm run cloud -- doctor --name production --remote` | 连线检查 Cloudflare 账号中引导部署各项资源的健康状态 |

*（如果你创建新项目时不想要 `workers/tour.ts` 演示文件，可以用 `npm create flaretask@latest my-report -- --template basic` 创建最简纯净模板；脚手架默认直接从 npm 安装 `@flaretask/*` 依赖，仅在需要离线自包含 `packages/` 目录时才加 `--vendored`。）*

## 2. 在已有项目中安装完整版 CLI

本地开发和运行 CLI 推荐使用 **Node.js 24**（最低 `22.19.0`）。*（仅安装 `@flaretask/sdk` 调用任务的业务网站服务器则兼容 Node.js 20、22、24。）*

```sh
npm install @flaretask/sdk zod
npm install --save-dev @flaretask/cli
npx flaretask help
```

## 3. `flaretask` 全量命令速查

只要当前项目目录里正在运行 `npx flaretask dev`、存在 `.env.local` / `.env`、或者完成过一次引导部署（`.flaretask/`），下面所有命令都会**自动读取连接地址和 API 密钥**，无需手动在终端 `export` 环境变量！脚本解析时可加 `--json` 输出纯 JSON。

| 命令 | 作用说明 |
| --- | --- |
| `npx flaretask deploy [--dry-run] [--cap N] [--env 环境] [--project 项目ID] [--shared]` | 启动引导部署上云并更新任务，支持 `--env staging` 共享底座多环境隔离、`--shared` 多项目复用控制面，以及 CI 环境变量直发 |
| `npx flaretask link [--env 环境] [--project 项目ID] [--worker 名称] [--shared]` | 在新电脑上直接从 Cloudflare 账号自发现已有部署并签发新项目密钥，恢复 `.flaretask/` 状态且不影响线上旧密钥 |
| `npx flaretask dashboard [--env 环境]` | 打开云端网页控制台 |
| `npx flaretask env [--env 环境] [--write FILE]` | 打印或导出供业务网站使用的环境变量配置 |
| `npx flaretask remove` | 交互确认后永久清理引导部署创建的云资源 |
| `npx flaretask trigger 任务ID --input JSON [--env 环境]` | 直接从终端触发一次云端或本地开发任务（如 `--input '{"rows":[2,3]}'`） |
| `npx flaretask runs list [--limit N] [--env 环境] [--json]` | 在终端列出最近的运行记录与状态（交互终端默认表格展示，加 `--json` 输出原始 JSON） |
| `npx flaretask runs inspect 运行ID [--env 环境]` | 查看单条运行的详细状态、重试次数和返回 JSON |
| `npx flaretask logs 运行ID [--follow] [--env 环境] [--json]` | 查看单条运行的日志，加 `--follow` 基于游标增量实时滚动追踪输出（自动解包结构化日志） |
| `npx flaretask runs cancel 运行ID [--env 环境]` | 请求取消一条排队或运行中的任务 |
| `npx flaretask runs retry 运行ID --yes [--latest] [--input JSON] [--env 环境]` | 重跑任务并生成新 `runId`（加 `--latest` 使用最新部署的代码版本） |
| `npx flaretask secrets list [--env 环境]` | 查看云端已配置的运行时密钥名称列表 |
| `npx flaretask secrets set 名称 --from-env 变量名 [--env 环境]` | 从当前终端变量上传单个运行时密钥 |
| `npx flaretask secrets sync [--env-file 文件] [--pools 池列表] [--dry-run]` | 从文件（如 `.env.tasks`）批量同步任务密钥 |
| `npx flaretask scan [--cwd 目录]` | 扫描任务、定时计划与工作流（支持 `tsconfig extends`/`paths` 与 Monorepo），提前拦截重复 ID 或误引入的 Next.js 专属模块 |
| `npx flaretask build [--cwd 目录] [--out 目录]` | 打包代码与原生外部依赖（支持 pnpm `.pnpm` 存储与 Linux 原生包跨平台缓存），并在隔离子进程中校验导出清单 |
| `npx flaretask dev [--cwd 目录] [--port 端口] [--write-env 文件] [--no-watch] [--no-trigger] [--pull]` | 在任意 Next.js/Node.js 项目或入门项目中启动嵌入式本地控制面与控制台（保存热重载不误触发、持久化本地密钥），加 `--pull` 接入远端 `dev:*` 调试池 |
| `npx flaretask doctor` | 检查本地 Node.js 版本与项目配置健康度 |
| `npx flaretask init [目录]` | 在指定目录生成基础任务配置骨架 |
| `npx flaretask agent start` / `status` | 启动或检查[自有服务器执行器 Agent](./runners)（支持加固 Docker 沙箱模式） |

## 4. 在终端直接触发任务并实时追日志

```sh
npx flaretask trigger report.summary --input '{"rows":[2,3]}'
npx flaretask runs list --limit 5
```

复制某条记录的 `runId`，即可在终端看详情或像 `tail -f` 一样实时盯日志：

```sh
npx flaretask runs inspect run_s0_example
npx flaretask logs run_s0_example --follow
```

## 5. 环境变量参考（用于 GitHub Actions CI 或多环境）

日常在本机开发部署时完全不需要手动设置它们（CLI 会自动维护 `.flaretask/`）。只有在配置 CI 自动发布或同时管理测试/生产多套环境时才需显式传入：

| 变量名 | 读取方 | 含义说明 |
| --- | --- | --- |
| `TASK_PLATFORM_API_URL` | CLI 与 `@flaretask/sdk` | 云端服务根地址（末尾不带 `/v1`），如 `https://api.example.com` |
| `TASK_PLATFORM_API_KEY` | CLI 与 `@flaretask/sdk` | 绑定到对应项目与环境的服务端 API 密钥 |
| `TASK_PLATFORM_PROJECT_ID` | `build`、`deploy`、`dev` | CI 自动发布时显式指定的项目 ID（需与密钥归属一致） |
| `TASK_PLATFORM_ENV` | `build`、`deploy`、`dev` | 目标环境名称（如 `production`、`staging`、`dev`） |
| `TASK_PLATFORM_RELEASE_ID` | `@flaretask/sdk` | 可选，把服务端调用锁定到某一个固定的发布版本 ID |
| `TASK_PLATFORM_WS_URL`、`TASK_PLATFORM_DEV_TOKEN` | `flaretask dev --pull` | 连接远端非生产[开发调试池](./runners)的 WebSocket 地址与开发凭证 |

> [!DETAILS] 参与贡献：如何从 FlareTask 官方源码仓库运行
> 如果你在修改 [FlareTask 开源仓库](https://github.com/flaretask/flaretask) 本身的代码，请在源码根目录先编译全部工作区包：
>
> ```sh
> npm ci
> npm run build
> node packages/cli/dist/index.js help
> ```
>
> 源码仓库中面向运维人员的手动建站脚本 `node scripts/cloud.mjs` 详见[多环境发布与回滚](./deployment)。
