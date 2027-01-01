# 执行池与执行器

部署到云端后，FlareTask 通过 Cloudflare 调度任务，默认使用 Cloudflare Containers 执行。也可以连接自己的机器。首次体验时，请使用[入门项目](./quickstart)在本机运行所有组件。

## 选择执行池

| 类型 | 池 ID 示例 | 运行内容 | 连接凭证 |
| --- | --- | --- | --- |
| 托管 | `cloudflare` | 已发布归档 | 由平台启动 |
| 自托管 | `self-hosted:render` | 已发布归档 | 独立的 Runner ID 和令牌 |
| 开发机 | `dev:workbench` | 当前工作目录的源码 | 非生产项目环境的 API Key，需有 `runners:connect` 或 `*` 权限 |

## 在 Cloudflare Containers 中运行

[完成托管执行配置](./deployment)后，定义普通任务或定时任务时省略 `pool`，即可使用默认的 `cloudflare` 执行池。FlareTask 会启动或复用容器，加载已发布的任务包，无需自备服务器或登记 Agent。也可以在触发[汇总报表任务](./quickstart)时传入 `poolOverride`，只为本次运行指定 Cloudflare。

```ts
import { tasks } from "@flaretask/sdk"

const run = await tasks.trigger(
  "report.summary",
  { rows: [2, 3] },
  { poolOverride: "cloudflare" }
)
```

在[部署架构图](/zh#how-it-works)中切换「Cloudflare」和「自托管」，对比三个模拟容器槽位和可按需扩缩容的自有服务器池。切换只影响演示。实际容量取决于部署情况与并发设置。

## 连接自有机器

自托管执行器和开发机主动向外建立连接，无需开放入站端口。连接地址为 `wss://<host>/v1/pools/<poolId>/connect`。客户端自动附带 `runnerId` 和 `token` 查询参数。代理、错误追踪和访问日志应隐藏查询串。控制面在建立连接和分配任务时检查 D1 授权。

## 在 D1 登记

以下示例供控制面维护者使用。先在目标 D1 核对项目、租户及 `dev` 环境已经存在。把示例中的 `tenant_example`、`proj_example` 和执行池 ID 换成实际值，使用全新的 Runner ID。

分别为 Agent 和开发机生成高熵凭证，保存在密钥管理器中。下面的命令只打印已注入环境变量的 SHA-256 摘要，格式为小写十六进制。

```sh
node -e 'const c=require("node:crypto");for(const k of ["TASK_RUNNER_TOKEN","TASK_PLATFORM_DEV_TOKEN"]){const v=process.env[k];if(!v)throw Error(k);console.log(k,c.createHash("sha256").update(v).digest("hex"))}'
```

在以下 SQL 中用对应的摘要替换 `RUNNER_SHA256_HEX` 和 `DEV_SHA256_HEX`。只接入一种执行器时，仅执行对应池和凭证的插入语句。已登记的池可直接复用，先确认项目在 `allowed_projects_json` 中。

```sql
INSERT INTO resource_pools
  (pool_id, tenant_id, kind, name, allowed_projects_json, created_at_ms)
VALUES
  ('self-hosted:render', 'tenant_example', 'self-hosted', 'Render',
   '["proj_example"]', unixepoch() * 1000),
  ('dev:workbench', 'tenant_example', 'dev', 'Workbench',
   '["proj_example"]', unixepoch() * 1000);

INSERT INTO runners
  (runner_id, pool_id, tenant_id, runner_kind, token_hash,
   arch, capabilities_json, status, created_at_ms)
VALUES
  ('render-01', 'self-hosted:render', 'tenant_example', 'self-hosted',
   'RUNNER_SHA256_HEX', 'linux/amd64', '[]', 'active', unixepoch() * 1000);

INSERT INTO api_keys
  (key_id, tenant_id, project_id, environment, key_hash,
   scopes_json, status, created_at_ms)
VALUES
  ('workbench-dev', 'tenant_example', 'proj_example', 'dev',
   'DEV_SHA256_HEX', '["runners:connect"]', 'active', unixepoch() * 1000);
```

自托管令牌绑定 Runner、租户和池。开发机动态生成 Runner ID，身份由 `api_keys` 中的项目与环境确定，无需静态的 `runners` 记录。只有 `runners:connect` 权限的密钥不能通过项目 API 列出、触发或取消运行。请妥善保管开发凭证。

## 启动自托管 Agent

在执行器主机上准备一个独立的 Node.js 项目，安装 [@flaretask/agent](https://www.npmjs.com/package/@flaretask/agent)。启动 Agent 时通过密钥管理器注入原始 `TASK_RUNNER_TOKEN`。生产环境应把启动命令交给进程管理器，连接断开后检查状态并重启。

```sh
npm install @flaretask/agent
```

```sh
export TASK_POOL_WS_URL=wss://tasks.example.com/v1/pools/self-hosted:render/connect
export TASK_RUNNER_ID=render-01
export TASK_RUNNER_SLOTS=2
export TASK_RUNNER_MODE=process
npm exec -- flaretask-agent start
```

- `TASK_POOL_WS_URL`、`TASK_RUNNER_ID`、`TASK_RUNNER_TOKEN` 缺一项时入口不会自动启动。
- `TASK_CONTROL_PLANE_URL` 可指定 HTTP 回调根地址。默认使用 WebSocket 同一来源，将 `wss` 换成 `https`。
- `TASK_RUNNER_SLOTS` 默认 4，可设为 1 至 1024 的整数。根据主机内存和单次运行开销选择。
- `TASK_RUNNER_CAPS` 是逗号分隔的能力标签。当前任务分发没有完整传递能力要求，硬件隔离请使用独立执行池。
- `TASK_RUNNER_MODE` 默认 `process`。当前执行路径使用 Node.js 子进程。`docker` 分支包含容器清理逻辑，无法保证任务在 Docker 沙箱内运行。只运行可信代码。

## 增减服务器

应用只需指定执行池，例如 `self-hosted:render`。FlareTask 在 Cloudflare 上协调任务，应用无需保存每台机器的地址。可以先试试[服务器增减演示](/zh#how-it-works)。

- **扩容。** 给新机器分配独立的 ID 和令牌，在同一执行池登记并启动 Agent。它上报空闲槽位后，执行池就能分配排队中的任务。Agent 会下载对应的任务包，无需重新[发布版本](./deployment)。
- **缩容。** 停止 Agent 前，确认它已空闲。如果任务持续到达，先暂停提交。忙碌时断开连接可能中断在途任务，允许重试的任务可能再次执行。永久下线时记得撤销该执行器的凭据。
- **缩容至零。** 队列中的任务等待该池内符合条件的执行器重新连接，不会自动转移到其他执行池。

演示假设每台服务器有一个槽位，并模拟等待当前任务完成后再下线。实际使用时，主机和 Agent 仍由你维护，队列、定时和重试由控制面负责。如果任务不依赖自有服务器，也可以选用托管的 `cloudflare` 执行池。

## 启动开发机

在任务项目中安装[完整版 CLI](./cli)，通过密钥管理器注入 `TASK_PLATFORM_DEV_TOKEN`。以下配置要与 D1 中的项目及环境一致，`prod` 和 `production` 均被拒绝。

```sh
export TASK_PLATFORM_WS_URL=wss://tasks.example.com/v1/pools/dev:workbench/connect
export TASK_PLATFORM_PROJECT_ID=proj_example
export TASK_PLATFORM_ENV=dev
npm exec -- flaretask dev --pull
```

在同一环境先发布包含目标任务 ID 的版本。用该环境的服务端 SDK 触发一次，指定完整池 ID。

```ts
import { tasks } from "@flaretask/sdk"

await tasks.trigger("receipt.render", { orderId: "order-42" }, {
  poolOverride: "dev:workbench",
})
```

每次尝试通过 `tsx` 启动新进程并读取源码。开发进程会继承本机环境变量，请使用专门的开发环境。控制面不会向 `dev:*` 池下发托管密钥。`npm run start:local` 的本地测试配置会跳过 Runner 认证，远程 Worker 不应设置 `LOCAL_RUNNER_AUTH_BYPASS`。

## 撤销访问

使用同一租户内、获准访问该池的项目 API Key，并确保其具备 `runners:revoke` 或 `*` 权限。

```sh
curl -fsS -X POST -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  "$TASK_PLATFORM_API_URL/v1/pools/self-hosted:render/runners/render-01/revoke"
```

接口把 D1 中的 Runner 状态更新为 `revoked` 并尝试关闭在线连接，`kickedSockets` 表示匹配到的连接数。离线时可能为 0。撤销开发机访问时停掉本地进程，并在 D1 中禁用对应的项目 Key。下一次授权检查会拒绝该凭证。

```sql
UPDATE api_keys SET status = 'revoked'
WHERE key_id = 'workbench-dev' AND tenant_id = 'tenant_example'
  AND project_id = 'proj_example' AND environment = 'dev';
```
