# 命令行工具

FlareTask CLI 可以扫描、构建、发布任务，连接本地开发机，以及批量同步运行时密钥。`flaretask` 和 `task-cli` 指向同一个程序。

## 选择命令行工具

[入门项目](./quickstart)包含精简版 CLI，提供 `scan`、`build`、`deploy` 和本地 `dev`。直接使用项目自带的 npm 脚本即可。`npm run dev` 会启动独立调度器、执行器和控制台，`npm run deploy` 保留远端默认版本。

## 从 npm 安装完整版 CLI

推荐使用 Node.js 24，最低版本为 22.19.0。如果在已有应用中定义任务，请把 [SDK](./trigger) 加入运行时依赖，把[完整版 CLI](https://www.npmjs.com/package/@flaretask/cli) 加入开发依赖。

```sh
npm install @flaretask/sdk
npm install --save-dev @flaretask/cli
npm exec -- flaretask help
```

在 npm 脚本中可以直接使用下文的 `flaretask` 命令。在终端里请加上 `npm exec --`，例如 `npm exec -- flaretask doctor`。如果只想临时试用完整版，可在入门项目之外运行 `npm exec --package=@flaretask/cli@latest -- flaretask help`。

## 从源码运行

开发 FlareTask 本身或创建 Cloudflare 资源时，请在[源码仓库](https://github.com/flaretask/flaretask)根目录运行以下命令。

```sh
npm ci
npm run build
node packages/cli/dist/index.js help
npm exec --offline -- flaretask scan --cwd examples/nextjs-invoice
```

npm 发布的 CLI 可以向已有控制面部署任务。`npm run cloud` 使用的基础设施脚本在源码仓库中。

## 命令速查

| 命令 | 作用 | 需要连接控制面 |
| --- | --- | --- |
| `flaretask help` | 打印用法，省略命令也会显示帮助 | 否 |
| `flaretask init [dir]` | 在指定目录创建项目 | 否 |
| `flaretask doctor` | 检查本地开发配置 | 否 |
| `flaretask trigger TASK --input JSON [--release ID]` | 提交任务，可指定已发布的版本 | HTTP |
| `flaretask runs list [--limit N]` | 列出最近的运行 | HTTP |
| `flaretask runs inspect ID` | 读取当前状态与结果 | HTTP |
| `flaretask runs cancel ID` | 请求取消运行 | HTTP |
| `flaretask runs retry ID --yes [--input JSON] [--latest]` | 重放为新运行，可替换整份输入或选择当前默认版本 | HTTP |
| `flaretask logs ID [--follow]` | 读取运行日志，可持续跟踪 | HTTP |
| `flaretask agent start` | 启动已配置的自托管执行器 | WebSocket |
| `flaretask agent status` | 检查配置和服务健康状态，无法据此确认执行器已连接 | HTTP |
| `flaretask secrets list` | 列出密钥元数据 | HTTP |
| `flaretask secrets set NAME --from-env VARIABLE` | 使用指定进程变量设置密钥 | HTTP |
| `flaretask scan [--cwd DIR]` | 查找任务、依赖、重复 ID 和受限导入，输出 JSON | 否 |
| `flaretask build [--cwd DIR] [--out DIR]` | 构建代码包和依赖包，在子进程中加载任务并生成清单 | 否 |
| `flaretask deploy [--cwd DIR]` | 重新构建，复用已有版本或上传并发布新默认版本 | HTTP |
| `flaretask dev [--cwd DIR] [--pull]` | 在入门项目中启动本地环境。在其他项目中或指定 `--pull` 时，连接开发池，每次执行从源码加载任务 | 本地或 WebSocket |
| `flaretask secrets sync [--cwd DIR] [--env-file FILE] [--pools LIST] [--dry-run]` | 从文件逐项写入环境变量 | 预览时无需连接 |

`--cwd` 默认使用 npm 提供的 `INIT_CWD`，否则使用当前工作目录。相对的 `--cwd` 和 `--out` 都从该起点解析。`--env-file` 相对于选定的项目根目录，默认是 `.env`。`--pools` 接受逗号分隔的完整池 ID。参数值用空格分隔，避免 `--cwd=DIR` 形式。

## 检查并发布

在应用目录中检查[任务扫描](./config)和构建结果。运行最后一条命令前，先设置[目标环境和项目凭据](./deployment)。

```sh
npm exec -- flaretask scan
npm exec -- flaretask build --out ./build-preview
npm exec -- flaretask deploy
```

检查 `scan` 的 `allTaskIds`、`trackedSourceFiles` 和 `diagnostics`。重复任务 ID 或受限导入会让命令以非零状态退出。`build` 还会检查是否实际导出了任务。省略 `--out` 时，构建目录位于系统临时目录。`deploy` 不读取上一步的输出目录。

扫描器可同时识别 [`workflow()`](./workflows) 和普通任务。确认每个工作流的清单条目带有 `workflow: true`，并且同一版本包含 `ctx.run` 引用的子任务。开发模式下，每次唤醒都会加载当前源码。运行结束前请保持等待顺序稳定。

发布结果包含 `releaseId`、`reusedExisting`、`taskContentHash` 和 `manifest`。已有版本命中时不会切换默认版本。详见[发布与回滚](./deployment)。

## 提交并跟踪一次运行

先设置目标环境的控制面凭据。下面的示例假设默认版本包含 `report.summary`。如果通过[入门项目](./quickstart)发布，请加上 `--release ID`，其中版本 ID 取自 `.flaretask/release.json`。

```sh
flaretask trigger report.summary --input '{"rows":[2,3]}'
flaretask runs list --limit 5
```

将返回的运行 ID 保存为终端变量 `RUN_ID`。

```sh
flaretask runs inspect "$RUN_ID"
flaretask logs "$RUN_ID" --follow
```

先核对记录再使用 `runs retry`。它会沿用已保存的输入和版本创建新运行，`--yes` 表示确认操作。外部写入可能重复，详见[重放说明](./runs)。

## 从源码管理云环境

在源码工作区使用 `flaretask plan --name NAME` 或 `flaretask doctor --name NAME` 检查指定部署。对应操作包括 `setup`、`upgrade` 和 `destroy`。底层脚本、状态文件和确认参数详见[部署指南](./deployment)。

## 环境变量

| 名称 | 读取方 | 设置方式 |
| --- | --- | --- |
| `TASK_PLATFORM_API_URL` | 远端 CLI 命令与服务端 SDK | 控制面根地址，不含 `/v1` |
| `TASK_PLATFORM_API_KEY` | 远端 CLI 命令与服务端 SDK | 目标项目及环境的服务端凭据 |
| `TASK_PLATFORM_PROJECT_ID` | `build`、`deploy`、`dev` | 远端发布时明确指定与凭据匹配的项目 ID |
| `TASK_PLATFORM_ENV` | `build`、`deploy`、`dev` | 远端发布时明确指定环境，开发模式使用非生产环境 |
| `TASK_PLATFORM_WS_URL` | `dev` | 完整连接地址，默认 `ws://127.0.0.1:8787/v1/pools/dev:local/connect` |
| `TASK_PLATFORM_DEV_TOKEN` | `dev` | 远程开发池需要有连接权限的非生产项目凭证。本地默认值仅供本地启动器使用 |
| `TASK_PLATFORM_RELEASE_ID` | 服务端 SDK | 指定优先使用的版本 ID |
| `TASK_PLATFORM_CONTENT_HASH` | 服务端 SDK | 按任务内容选择版本 |

CLI 不会自动加载应用的 `.env`。`secrets sync` 读取的文件是待上传的内容，授权仍取自进程环境。远程操作前核对 API 地址、Key 所属项目和环境，仅修改 `TASK_PLATFORM_ENV` 无法切换密钥所属环境。

## 本地调试与密钥预览

```sh
npm exec -- flaretask dev --pull
```

加上 `--pull` 时，完整版 CLI 会连接已有的开发池。需要单独启动控制面并发布版本。按 Ctrl+C 停止开发机，正在本机执行的任务也会终止。参阅[执行器接入](./runners)。

```sh
flaretask secrets sync --env-file .env.tasks --pools cloudflare --dry-run
```

`--dry-run` 仅检查解析出的名称。核对清单后再按[密钥管理](./secrets)中的步骤上传。
