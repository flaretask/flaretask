# 接入自有服务器（Self-hosted）

> [!TIP] 95% 的项目都不需要看这一篇！
> 默认情况下，你的所有任务都直接运行在 **Cloudflare Containers**（`pool: "cloudflare"`）里，不需要买任何服务器。**只有当你的某个特殊任务必须调用本地物理显卡（GPU）、系统级音视频工具（如 FFmpeg），或者必须直连公司内网私有数据库时**，才需要把该任务指派给你自己的 Linux 服务器。

即使接入了你自己的服务器，**排队、定时触发、失败自动重试、实时日志和网页控制台依然全部由 Cloudflare 托管**——你的服务器只需要主动向外发起一条加密 `wss://` 连接拉取任务（无需开放任何公网入站端口！）。

## 1. 三种执行池（Pool）对比

| 执行池类型 | `pool` ID 示例 | 运行什么代码 | 适用场景 |
| --- | --- | --- | --- |
| **Cloudflare 托管池** *（默认）* | `"cloudflare"` | 已发布到 R2 的任务包 | 绝大多数 Node.js / 报表 / 后台任务，零运维 |
| **Cloudflare I/O 快车道** | `"worker"` *（或 `machine: "io"`）* | 已发布到 R2 的任务包 | 高并发轻量 I/O 任务（大模型 API、发邮件、Webhook），单容器复用高达 16 路并发 |
| **自有服务器池** | `"self-hosted:gpu"` | 已发布到 R2 的任务包 | 需要显卡 GPU、内网数据库访问或特殊本地二进制依赖的任务 |
| **远程开发调试池** | `"dev:workbench"` | 本机实时最新源码 | 团队联调非生产测试环境时，把任务拉回自己电脑断点执行 |

想把某个任务发往你自己的服务器池，只需在定义任务时加上 `pool`（还可以通过 `requiredCaps` 要求机器必须具备特定硬件标签）：

```ts
import { task } from "@flaretask/sdk"

export const transcribeVideo = task({
  id: "media.transcribe",
  pool: "self-hosted:gpu",
  requiredCaps: ["gpu", "ffmpeg"],
  maxDuration: "30m",
  async run(input: { videoUrl: string }) {
    return { transcript: "..." }
  },
})
```

## 2. 在 D1 数据库登记自托管池与机器凭证

先为你自己的服务器生成一个高强度随机密钥 `TASK_RUNNER_TOKEN`，计算它的 SHA-256 十六进制摘要（数据库只存哈希摘要，不存明文密钥）：

```sh
node -e 'const c=require("node:crypto"),v=process.env.TASK_RUNNER_TOKEN;if(!v)throw Error("请先设置 TASK_RUNNER_TOKEN");console.log(c.createHash("sha256").update(v).digest("hex"))'
```

在你的 Cloudflare D1 控制面数据库中登记资源池与机器记录（将示例中的租户、项目 ID 和 `RUNNER_SHA256_HEX` 替换为实际值）：

```sql
INSERT INTO resource_pools
  (pool_id, tenant_id, kind, name, allowed_projects_json, created_at_ms)
VALUES
  ('self-hosted:gpu', 'tenant_example', 'self-hosted', 'GPU Pool',
   '["proj_example"]', unixepoch() * 1000);

INSERT INTO runners
  (runner_id, pool_id, tenant_id, runner_kind, token_hash,
   arch, capabilities_json, status, created_at_ms)
VALUES
  ('gpu-node-01', 'self-hosted:gpu', 'tenant_example', 'self-hosted',
   'RUNNER_SHA256_HEX', 'linux/amd64', '["gpu","ffmpeg"]', 'active', unixepoch() * 1000);
```

## 3. 在自有服务器上启动 `@flaretask/agent`

在你的 Linux 服务器上（安装 Node.js 24，最低 `22.19.0`）安装 [`@flaretask/agent`](https://www.npmjs.com/package/@flaretask/agent)，并用 `systemd` 或 PM2 守护运行：

```sh
npm install @flaretask/agent
```

```sh
export TASK_POOL_WS_URL="wss://api.example.com/v1/pools/self-hosted:gpu/connect"
export TASK_RUNNER_ID="gpu-node-01"
export TASK_RUNNER_SLOTS=4
export TASK_RUNNER_CAPS="gpu,ffmpeg"
npx flaretask-agent start
```

### 可选：开启加固 Docker 沙箱模式

默认情况下，`@flaretask/agent` 以隔离 Node.js 子进程执行每次尝试，自带进程树强杀与 Bundle 缓存 LRU 淘汰。如果你希望在 Linux 宿主机上获得更严格的内核与文件系统隔离，可指定按 `@sha256` 摘要锁定的基础镜像开启 **加固 Docker 模式**：

```sh
export TASK_RUNNER_EXECUTION_MODE="docker"
export TASK_RUNNER_DOCKER_IMAGE="ghcr.io/flaretask/node24-slim@sha256:<64位摘要>"
npx flaretask-agent start
```

Docker 模式下，每次执行都会强制启用 `--read-only`、`--cap-drop=ALL`、`--security-opt=no-new-privileges:true`、内存/CPU/PID 配额限制、只读 `/cache:ro` 挂载、不挂载宿主机 `docker.sock`，且所有密钥仅通过 `stdin` 注入（绝不出现在命令行参数或 `docker inspect` 中）。

- **安全 WebSocket 握手**：`@flaretask/agent` 通过 RFC 6455 `Sec-WebSocket-Protocol` 传递 `TASK_RUNNER_TOKEN`，不再把密钥拼在 URL 查询参数里，防止反向代理和访问日志泄露凭据。
- **断网自动重连且不中断在途任务**：遇到短暂网络抖动导致 WebSocket 断开时，`@flaretask/agent` 会在后台自动指数退避重连，**正在执行的子任务进程不会被误杀**，重连成功后自动补交已完成的结果！
- **按硬件能力精准匹配**：调度器只会把带有 `requiredCaps: ["gpu", "ffmpeg"]` 的任务派发给同时具备这些能力标签的机器。
- **弹性扩缩容**：往同一个 `self-hosted:gpu` 池子里多加几台机器即可水平扩容；就算你的服务器全部临时关机维护，新任务也会在 Cloudflare 上安全排队等待，机器一上线立即恢复消费（可在首页[动态架构图](/zh#how-it-works)把自托管服务器数量减到 `0` 再加回来直观体验）。

## 4. 团队远程联调开发机（`flaretask dev --pull`）

单人日常开发直接用 `npm run dev` 本地离线跑最省事。如果是多人团队联调一套共享的**非生产测试环境**（`dev` 或 `staging`，平台严格禁止生产环境接入开发机），可以把测试环境的特定请求拉到本机源码执行：

```sh
export TASK_PLATFORM_WS_URL="wss://api.example.com/v1/pools/dev:workbench/connect"
export TASK_PLATFORM_PROJECT_ID="proj_example"
export TASK_PLATFORM_ENV="dev"
npx flaretask dev --pull
```

*（需先在 D1 登记 `dev:*` 池，并通过 `TASK_PLATFORM_DEV_TOKEN` 注入含 `runners:connect` 权限的非生产项目密钥；云端托管的 Secrets 绝不会下发给 `dev:*` 池。）*

## 5. 一键吊销服务器访问权限

当某台自有服务器下线或需要强制轮换凭证时，使用含 `runners:revoke` 或 `*` 权限的项目密钥调用吊销接口：

```sh
curl -fsS -X POST -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  "$TASK_PLATFORM_API_URL/v1/pools/self-hosted:gpu/runners/gpu-node-01/revoke"
```

平台会立即在 D1 中将该机器标记为 `revoked`，并当场踢掉它正在保持的所有在线连接。
