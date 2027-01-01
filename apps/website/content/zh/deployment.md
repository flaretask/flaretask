# 发布、选版与回滚

每次发布都会登记一份版本清单。新任务可以使用环境默认版本，也可以指定版本，已入队任务在重试时保留原有版本。

## 从源码创建 Cloudflare 环境

已有控制面时可跳过这一步。本地试用只需[入门项目](./quickstart)。创建 Cloudflare 资源需要[源码仓库](https://github.com/flaretask/flaretask)中的 `cloud` 脚本。在仓库根目录执行 `npm ci` 和 `npm run build`，然后使用独立的部署名称预览资源。

```sh
node scripts/cloud.mjs plan --name report-lab --cap 1
node scripts/cloud.mjs doctor --name report-lab
```

以上检查均在本机执行。先阅读源码中的 `docs/cloud-deployment.md`，核对依赖和权限。除非在计划中指定固定摘要的镜像，否则安装时需要 Docker 构建执行镜像。通过环境变量注入 `CLOUDFLARE_ACCOUNT_ID` 和 `CLOUDFLARE_API_TOKEN`。保存一次部署计划，再核对目标账号和资源名称。

```sh
node scripts/cloud.mjs plan --name report-lab --cap 1 --save
node scripts/cloud.mjs doctor --name report-lab --remote
node scripts/cloud.mjs setup --name report-lab
```

最后一条命令预览安装。加上 `--apply --confirm report-lab` 才会创建云资源，可能产生费用。妥善保管 `.local-data/cloud/report-lab/` 中的私有部署记录和凭据。发布任务时请使用生成的项目凭据，应用无需持有 Cloudflare 令牌。

| 操作 | 检查或预览命令 |
| --- | --- |
| 检查已部署的 Worker 和授权读取 | `node scripts/cloud.mjs doctor --name report-lab --remote` |
| 预览升级 | `node scripts/cloud.mjs upgrade --name report-lab` |
| 预览清理 | `node scripts/cloud.mjs destroy --name report-lab` |

升级需要与安装相同的确认参数。销毁操作要求 `--apply --confirm delete:report-lab`，将永久删除记录中的资源。销毁前先备份数据。存储桶中除已登记的 Supervisor 对象外不能留有其他文件。确认清理完成前请保留部署记录。

## 发布前确认目标

在服务端或 CI 设置 `TASK_PLATFORM_API_URL`、`TASK_PLATFORM_API_KEY`、`TASK_PLATFORM_PROJECT_ID` 和 `TASK_PLATFORM_ENV`。控制面通过 API Key 决定项目和环境，清单中的字段应与它一致。只把可信代码交给构建机执行。

如果已有应用安装了[完整版 CLI](./cli)，请在任务项目的根目录运行以下命令。发布新版本可能会切换环境默认版本。

```sh
npm exec -- flaretask scan
npm exec -- flaretask build --out ./build-preview
npm exec -- flaretask deploy
```

[入门项目](./quickstart)的 `npm run deploy` 使用自带的精简版 CLI，会保留原默认版本，不会激活新定时计划。

完整版 CLI 在本地构建后，按 `taskContentHash` 查询已有版本。如果命中 `ready`，命令返回 `reusedExisting: true`，跳过上传和切换默认版本。未命中时，CLI 上传代码包和依赖包，由控制面校验 SHA-256，再登记 `ready` 版本、设为默认并同步定时计划。

```sh
curl -fsS -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  "$TASK_PLATFORM_API_URL/v1/releases"
curl -fsS -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  "$TASK_PLATFORM_API_URL/v1/schedules"
```

比对 `defaultReleaseId` 和发布结果中的 `releaseId`。若刚复用了旧版，可通过下方回滚接口把它重新设为默认。切换后检查定时任务及下次执行时间，再触发一条没有外部副作用的测试任务。

## 选择任务版本

| `releaseMode` | 行为 |
| --- | --- |
| `strict-with-grace` | 默认模式。目标版本存在且正在构建或验证时，运行进入 `waiting_release`，默认等 120 秒。`releaseWaitTimeoutSec` 可设为 5 至 600 秒 |
| `strict` | 选择的版本尚未就绪时立即返回 `409 RELEASE_NOT_READY` |
| `latest` | 忽略版本 ID 和内容哈希，读取当前环境的默认版本 |

前两种模式先检查 `preferredReleaseId`，再考虑 `taskContentHash`。明确指定的 ID 不存在时返回 404。只有哈希且未命中时，控制面会回退到环境默认版本。需要精确锁定时请提供版本 ID。

```ts
import { TasksClient } from "@flaretask/sdk"

const client = new TasksClient({
  apiUrl: process.env.TASK_PLATFORM_API_URL!,
  apiKey: process.env.TASK_PLATFORM_API_KEY!,
  preferredReleaseId: process.env.TASK_PLATFORM_RELEASE_ID!,
  defaultReleaseMode: "strict",
})

const run = await client.trigger("receipt.render", { orderId: "order-42" })
console.log(run.runId, run.releaseId)
```

运行前设置 `TASK_PLATFORM_RELEASE_ID`。版本选择只影响新建任务，仍有效的幂等键可能返回之前的运行。

## 托管执行器

当任务指向 `cloudflare` 时，调度器分配容器槽位。容器冷启动会从 R2 下载 `platform/supervisor/runtime-supervisor.mjs`，启动 Node.js Supervisor 并检查端口 8080 的 `/healthz`。Supervisor 校验并缓存代码包与依赖包，每次尝试启动独立子进程，向控制面发送心跳和结果。

平台维护者需要单独配置 [Workers](https://developers.cloudflare.com/workers/)、[D1](https://developers.cloudflare.com/d1/) 及数据库迁移、[R2](https://developers.cloudflare.com/r2/)、[Queues](https://developers.cloudflare.com/queues/)、[Durable Objects](https://developers.cloudflare.com/durable-objects/) 和 [Containers](https://developers.cloudflare.com/containers/)，并配置容器可访问的 `CONTROL_PLANE_CALLBACK_URL`。`flaretask deploy` 只发布任务。替换 R2 中的 Supervisor 后，已启动的容器仍运行原代码，验证升级时应安排一次冷启动。

## 回滚默认版本

先用 `GET /v1/releases` 找到同一环境中状态为 `ready` 的目标，将其 ID 设置为 `TARGET_RELEASE_ID`。

```sh
curl -fsS -X POST -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  "$TASK_PLATFORM_API_URL/v1/releases/$TARGET_RELEASE_ID/rollback"
```

成功响应包含 `rolledBack` 和 `defaultReleaseId`。控制面同步该版本的定时计划。此前任务造成的数据库修改或已发出的通知需要由业务系统处理。

## 让旧版本停止接收新任务

确认默认版本、定时计划和所有显式锁定版本的客户端都已切换，再将待退出的版本 ID 设为 `OLD_RELEASE_ID`。

```sh
curl -fsS -X POST -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  "$TASK_PLATFORM_API_URL/v1/releases/$OLD_RELEASE_ID/drain"
```

`drain` 将版本标为 `draining`，返回现有活跃引用数 `activeRefCount`。新请求指定该版本会收到 `410 RELEASE_DEPRECATED`，已有任务仍可能使用归档。此接口不会删除 R2 文件，回滚接口也只接受 `ready` 版本。保留回滚窗口内需要的版本，避免过早执行 `drain`。
