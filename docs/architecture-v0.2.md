# 后台任务平台架构设计（重构版）

**架构规格 v0.2 · 2026-12-31 · 供产品与工程评审**

开发者在 Next.js 仓库里编写后台任务，复用已有业务库，推送代码后由平台完成增量构建与安全发布。网站只提交任务、获取 `runId`（及可选前端只读令牌）、查询状态与产物。Cloudflare 负责控制面调度与状态一致性，任务在硬件隔离的托管微虚拟机容器或用户自有服务器上执行。

> **相对 v0.1 的核心重构结论**：保留 v0.1 扎实的单分片 SQLite 状态机、租约 Fencing Token 与 Transactional Outbox 底座；彻底解决 Cloudflare 50 GB 镜像墙、多版本 Worker 重部署中断、调度分片与 Runner 池拓扑冲突、Workers Builds 并发与分权限制、Vercel 部署先后竞态、托管容器保活误杀、单进程并发污染及多租户凭据越权等 P0/P1 级瓶颈。

---

## 0. v0.1 → v0.2 关键架构变更对照

| 维度 | v0.1 原方案 | v0.2 重构方案 | 解决的核心隐患 |
| --- | --- | --- | --- |
| **产物与镜像模型** | 每项目每版本构建完整 Docker 镜像，写入 Cloudflare Registry 并动态绑定项目执行 Worker | **双层不可变产物**：平台维护极少数固定底座镜像（`node22-slim/media/browser`）+ 项目代码与依赖打成内容寻址 `.tar.zst` 存入 R2 | 彻底绕开 50 GB 镜像上限、500 Worker 脚本上限、每次发版重启实例 DO 隔离体，增量构建缩至 5~15 秒 |
| **控制面 DO 拓扑** | 单一 `调度分片 DO` 同时扛任务状态、队列调度、槽位归属和 Agent WSS | **控制面职责拆解**：`RunShardDO`（权威状态分片）+ `PoolCoordinatorDO`（资源池网关/槽位/并发键）+ `ScheduleDO`（动态 Cron） | 消除 `M×N` WSS 爆炸、跨分片槽位碎片化、租户并发额度割裂与单 DO 吞吐瓶颈 |
| **构建流水线** | 依赖 Cloudflare Workers Builds | **独立隔离构建集群**（BuildKit + 持久层缓存，支持 `amd64`/`arm64`），与发布控制器严格分权 | 突破 6 并发 / 20 分钟限制，杜绝第三方 `postinstall` 接触平台部署令牌 |
| **Vercel 发布协同** | 网站按 Git Commit 强绑 `releaseId`，未就绪直接报错 | 按**任务内容哈希**定版（改前端零重建），默认采用 `strict-with-grace` 短时等待就绪策略 | 解决 Vercel（45s）先于任务构建上线导致的全站 409 故障，杜绝 PR Preview 爆炸 |
| **托管容器执行与保活** | 项目执行 Worker 无状态选槽；单 Node 进程复用跑多任务；保活链路模糊 | `PoolCoordinatorDO` 统一追踪温实例；`InstanceDO` 区域亲和 + 主动续活防 `sleepAfter` 误杀；容器内 Supervisor 为每次尝试拉起**独立子进程** | 解决长任务 10 分钟被误杀、无法硬取消、OOM 连坐与跨洋 DB 延迟灾难 |
| **自有 Runner 分发** | 自有机直接按摘要拉取 Cloudflare Registry | 自有机运行官方多架构底座镜像，按租约换取**短时单对象 R2 Presigned URL** 拉取对应架构的 `deps`/`code` 包并验签（保留自定义镜像逃生舱） | 堵住账号级 Registry 凭据跨租户泄露漏洞，原生兼容 ARM64 与 x86_64 |
| **可观测、日志与存储上限** | 日志与列表查询未细化；DO SQLite 无归档淘汰机制 | 独立 `Log Ingest` 日志流（绝不进 DO SQLite）；`Outbox → Queues → Read Index`；终态定期归档压缩 | 防止 DO SQLite 写爆 10 GB，提供实时日志流、控制台多维检索与 DLQ |
| **交付语义与密钥** | 仅强调“至少一次”；缺环境变量管理与防 IDOR 前端查询 | 支持 `at-least-once` / `at-most-once` 与断线宽限；内置加密密钥库（支持 Vercel 同步）+ `runId` 级前端只读 Token | 防止 AI/GPU 昂贵任务因短暂断网双倍重跑，闭环 Next.js 真实开发体验 |

---

## 1. 项目边界与关键设计决定

| 问题 | v0.2 设计决定 | 直接影响 |
| --- | --- | --- |
| 谁负责构建与发布 | CLI 识别任务依赖图并计算内容哈希，独立隔离构建集群产出架构匹配的不可变产物，由独立发布控制器验收转正 | 零本机 Docker 依赖，构建与部署凭据物理隔离，纯前端改动不触发任务重建 |
| 发布单位是什么 | **不可变 Release Manifest** = 固定 `runtimeProfile` + `depsBundle(arch, sha256)` + `codeBundle(sha256)` + 任务契约清单 | R2 无限版本保留，热构建 5~15 秒，支持秒级回滚与多架构原生运行 |
| 控制面如何分工 | `Entrance Worker` 鉴权路由、`RunShardDO` 管权威状态机、`PoolCoordinatorDO` 管在线 Runner 与全池槽位、`ScheduleDO` 管动态定时 | 单条任务保持严格 ACID 一致性，同时支持水平分片与无碎片全池调度 |
| 托管与自有如何统一 | 两端运行相同的**容器 Supervisor + 子进程隔离模型**与统一 Runner 协议；均通过短时 R2 预签名拉取产物与上传结果 | 同一套任务代码与版本在云端和自有机器行为完全一致，且无跨租户凭据风险 |
| 如何保证可靠性 | 默认至少一次（支持显式配置至多一次 `maxAttempts: 1`），每次尝试独立租约 Fencing Token，批量心跳，Outbox 异步补发 | 既防止旧结果覆盖，又避免昂贵 GPU/非幂等任务因短暂网络抖动被误重跑 |
| 多租户隔离边界 | **永不跨租户/项目/环境共享运行中的 MicroVM 或容器进程**；共享的仅是只读的平台基础 OS 底座镜像 | 在满足强隔离的前提下，规避 Per-Project Worker 膨胀与 50 GB 镜像限制 |

**首版交付范围**：聚焦可信项目中的 Node.js / TypeScript（含 Next.js Monorepo 与原生模块）后台任务；内置托管容器与自有 Runner 双执行路径、动态 Cron、实时日志、密钥管理与本地 `dev` 热重载。公开执行陌生未审核代码、自定义 CUDA/Python 任意 Dockerfile 托管、跨机器恢复进程内存与自动跨云容灾接管，作为四期扩展能力。

---

## 2. 总体架构

沿着一次发票生成请求（`invoice.generate`）观察系统流转：开发者推送代码后，隔离构建集群仅在任务或其依赖变化时生成不可变 `codeBundle` / `depsBundle` 存入 R2，发布控制器验收后写入 D1。网站服务端提交订单号，入口 Worker 解析并锁定版本（或在大输入时自动卸载到 R2），交由 `RunShardDO` 持久化任务并向 `PoolCoordinatorDO` 申请执行槽位。`PoolCoordinatorDO` 按策略选择托管 `InstanceDO` 或自有 Runner 派发执行；容器内 Supervisor 启动独立子进程加载指定版本包、生成 PDF，经动态签发的 R2 预签名地址上传产物，校验租约后向 `RunShardDO` 提交终态，同时日志直写独立日志通道，事件通过 Outbox 异步同步至控制台读索引与通知下游。

```mermaid
flowchart TB
  subgraph BUILD["01 · 构建、验收与双层产物发布"]
    REPO["Next.js 仓库 & CLI<br/>workers/ + lib/ 内容哈希"] --> FARM["隔离构建集群<br/>BuildKit 沙箱（无部署权限）"]
    FARM -->|"暂存产物"| STAGE[("R2 暂存桶")]
    STAGE --> REL["发布控制器<br/>验签 · 无副作用验收 · 两阶段 GC"]
    REL --> ART[("R2 不可变产物库<br/>deps/code .tar.zst (SHA-256)")]
    REL --> DIR[("D1 发布目录与配置<br/>项目 · 版本 · 池 · 加密密钥元数据")]
    BASE["平台固定底座镜像 (3~5个)<br/>node22-slim / media / browser"] -.->|"仅平台发版更新"| CFREG["Cloudflare Registry (<5GB)"]
  end

  subgraph CONTROL["02 · Cloudflare 控制面与调度层"]
    CLIENT["网站 SDK / Webhook / 浏览器只读令牌"] --> API["入口 Worker<br/>鉴权 · 宽限版本解析 · 大输入卸载"]
    CRON["ScheduleDO<br/>动态用户 Cron + 时区"] -->|"幂等定时触发"| API
    API <-->|"锁定版本 / 幂等入队 / 查状态"| SHARD["RunShardDO（水平分片）<br/>SQLite + 分批 Alarm<br/>Run / Attempt / Lease / Outbox"]
    SHARD <-->|"子任务与事件"| WF["Workflows（可选）"]
    SHARD <-->|"派发票据 / 签发租约 / 批量续租"| POOL["PoolCoordinatorDO（按资源池）<br/>WebSocket Hibernation<br/>1 Agent 1 WSS · 全池槽位 · 并发键"]
    SHARD -.->|"Outbox 异步事件"| Q["Cloudflare Queues"]
    Q --> IDX[("控制台读模型 & DLQ<br/>列表检索 · 指标 · 通知补发")]
    UI["控制台 UI"] -->|"列表检索 / 重放"| IDX
    UI -->|"单任务权威状态 / 取消"| API
    LOGS["Log Ingest Worker<br/>独立实时日志流"] --> LOGSTORE[("R2 / 日志存储 + 按需 LiveTailDO")]
  end

  DIR -->|"边缘缓存 + 主动失效"| API
  DIR -.->|"吊销即断连 RPC"| POOL

  subgraph EXEC["03 · 混合执行面与授权数据面"]
    MEW["平台执行 Worker（固定绑定底座）"] <--> INST["InstanceDO（区域亲和）<br/>按租户/项目/环境隔离 · 主动续活"]
    INST <--> CF["Cloudflare MicroVM 容器<br/>Supervisor → 每尝试独立子进程"]
    AG["自有 Runner Agent（仅出站）<br/>1 WSS · 孤儿对账 · 本地缓存"] <--> BOX["隔离任务容器 (amd64 / arm64)<br/>--read-only / --cap-drop=ALL"]
    CF <-->|"短时 Presigned URL"| R2DATA[("R2 授权数据面<br/>产物包 · 大输入 · 结果 · 检查点")]
    BOX <-->|"短时 Presigned URL"| R2DATA
  end

  CFREG -.->|"底座启动"| MEW
  ART === R2DATA
  POOL <-->|"托管异步派发 / 续活回报"| MEW
  POOL <-->|"1 Agent 1 WSS 派发 / 批量心跳"| AG
  CF -.->|"校验租约直交终态"| SHARD
  BOX -.->|"校验租约直交终态"| SHARD
  CF -.->|"独立日志流"| LOGS
  BOX -.->|"独立日志流"| LOGS
```

### 核心组件与状态归属

| 组件 | 持有或负责的内容 | 关键硬约束 |
| --- | --- | --- |
| **隔离构建集群** | 在无平台部署权限的 Linux 沙箱中执行依赖安装、多架构原生模块编译与代码打包 | 严禁注入生产密钥与 CF 部署令牌；仅拥有单次构建暂存桶写权限 |
| **发布控制器** | 校验产物摘要、执行无副作用就绪探针、写入 D1 目录、执行两阶段镜像/产物 GC | 唯一有权修改 `ready` 状态与切换默认版本的组件 |
| **入口 Worker** | 鉴权（API Key / Run 只读 JWT / Webhook）、Claim-Check 大输入卸载、宽限版本解析、路由分片 | 完全无状态；不等待长任务；配置读缓存支持吊销事件主动失效 |
| **D1 发布目录** | 项目、环境、区域偏好、Release Manifest、资源池策略、Runner 注册资料、密钥密文元数据 | 低频元信息存储；不承载运行期高频租约、心跳与日志 |
| **`ScheduleDO`** | 按 `(tenant, project, env)` 管理用户动态定义的 Cron 规则与时区计算 | 以 `cron:{scheduleId}:{epoch}` 作为幂等键触发，杜绝漏触发或重复触发 |
| **`RunShardDO`** | SQLite 存储活跃 `Run`、`Attempt`、`Idempotency`、`Outbox` 与 `Checkpoint` | **单条任务的唯一权威状态写入方**；不维持 Agent WSS；终态数据定期归档压缩，永不逼近 10 GB 上限 |
| **`PoolCoordinatorDO`** | 按 `(tenant, project, env, poolId)` 管理全池槽位、Concurrency Key 并发限流、托管温实例表与自有 Agent WSS | 启用 WebSocket Hibernation（空闲零计费）；**每台 Agent 仅建 1 条 WSS**；不存储大任务载荷或历史记录 |
| **平台执行 Worker + `InstanceDO`** | 绑定平台极少数固定底座镜像；按 `(tenant, project, env, region, profile, slot)` 创建带 `locationHint` 的硬件隔离 MicroVM | 用户发版**零重部署**；`InstanceDO` 主动续活防止 `sleepAfter` 误杀长任务；空闲后精准缩容至零 |
| **Container Supervisor（托管 & 自有共用）** | 拉取并校验 `deps`/`code` SHA-256、本地缓存、为每次尝试拉起独立隔离子进程、捕获流式日志、`SIGTERM → SIGKILL` 硬回收 | 不在 Supervisor 自身进程内执行用户代码；杜绝 OOM 连坐与取消失灵 |
| **Log Ingest + Read Index** | 独立消费 `stdout/stderr` 与结构化步骤日志；通过 Queues 异步构建控制台列表检索、指标与 DLQ | 原始日志绝不进入 DO SQLite；控制台明确标注列表检索的异步延迟与单任务实时状态 |

---

## 3. 开发者体验、构建与发布流程

### 3.1 任务定义与触发 SDK（支持并发键、交付语义与前端安全订阅）

```ts
// workers/invoice.ts
import { renderInvoice } from "@/lib/invoice"
import { task, schedules } from "@platform/sdk"

export const generateInvoice = task({
  id: "invoice.generate",
  runtime: "node22-slim", // 可选 node22-media / node22-browser
  pool: "cloudflare",     // 或 "self-hosted:gpu-pool"
  concurrency: {
    key: (input: { customerId: string }) => `customer:${input.customerId}`,
    limit: 1, // 同一客户同时仅跑 1 个发票任务
  },
  retry: {
    maxAttempts: 3, // 对昂贵非幂等 GPU/AI 任务可显式设为 1（at-most-once）
    backoff: "exponential",
  },
  timeoutSec: 300,
  async run(input: { orderId: string; customerId: string }, ctx) {
    ctx.logger.info("Rendering invoice", { orderId: input.orderId })
    const pdf = await renderInvoice(input.orderId, { signal: ctx.signal })
    const artifact = await ctx.artifacts.upload("invoice.pdf", pdf)
    return { pdfArtifactId: artifact.id }
  },
})

// 网站服务端（已校验当前用户对订单的权限）
const { runId, publicAccessToken } = await tasks.trigger(
  "invoice.generate",
  { orderId, customerId },
  {
    idempotencyKey: `invoice:${orderId}:${revision}`,
    issuePublicReadToken: { ttlSec: 900 }, // 仅绑定本 runId 的只读令牌，可安全传给浏览器轮询/订阅进度
  }
)
```

### 3.2 本地开发体验（零 Docker 热重载）

开发者在 Next.js 仓库运行 `npx task-cli dev` 即可同时启动本地轻量 Runner 与文件监听（基于 `esbuild`/`tsx`）：
- 无需安装 Docker、无需推送 Git，修改 `workers/` 或 `lib/` 亚秒级热重载；
- 支持直接挂载 VS Code / Node Inspector 断点调试；
- 本地触发默认连接本地模拟控制面（或经安全隧道连接测试环境），环境变量自动读取本地 `.env.local`。

### 3.3 双层内容寻址构建与 Vercel 协同发布

```mermaid
flowchart LR
  PUSH["git push"] --> HASH["1. 任务依赖图扫描<br/>计算 depsHash & codeHash"]
  HASH -->|"双哈希命中"| NOOP["0 秒复用现有 releaseId<br/>（前端 UI 改动零重建）"]
  HASH -->|"仅 codeHash 变化"| FAST["5~15 秒增量打包<br/>仅构建 codeBundle.tar.zst"]
  HASH -->|"depsHash 变化"| FULL["30~90 秒依赖构建<br/>按目标架构构建 depsBundle<br/>(amd64 / arm64)"]
  FAST --> VERIFY["发布控制器验签<br/>无副作用加载探针"]
  FULL --> VERIFY
  VERIFY -->|"失败"| KEEP["保持旧默认版本不变<br/>暴露精确失败阶段"]
  VERIFY -->|"通过"| READY["写入 D1 为 ready<br/>更新环境默认版本"]
```

1. **任务发现与静态诊断**：扫描 `workers/`，提取任务清单、资源规格、动态 Cron 规则与依赖图。构建期 AST 静态检测 `next/headers`、`cookies()`、`next/cache` 等仅限 Next.js 请求上下文的模块并输出完整引用链；自动处理 `tsconfig.json` 路径别名、pnpm/yarn/bun Monorepo `workspace:*` 与 `server-only` 条件导出；提供 `task.config.ts` 中的 `includeFiles` 显式声明模板/字体等动态路径资产。
2. **双层缓存构建（彻底解决构建慢与 Preview 爆炸）**：
   - `depsBundle` 仅依赖 `lockfile + nodeVersion + runtimeProfile + targetArch`，采用固定 Debian-slim 底座规避 Alpine musl 对 `sharp`/Prisma/onnxruntime 的兼容陷阱，默认仅在锁文件变化时重建；若项目接入了 ARM64 自有机，自动并发产出 `linux/arm64` 依赖包。
   - `codeBundle` 仅包含编译后的任务代码与静态资产（通常 1~20 MB），**5~15 秒完成**。
   - **PR Preview 环境**：默认复用主分支 `depsBundle`，仅打几 MB 的 `codeBundle` 存入 R2 并附带 7 天自动 TTL，绝不触发重型镜像构建。
3. **破解 Vercel 部署先后竞态（`releaseMode`）**：
   - 网站构建时由 SDK 插件自动注入 **`taskContentHash`**（而非裸 Git Commit SHA）作为期望版本。由于增量 `codeBundle` 仅需 5~15 秒，绝大多数情况下在 Vercel（45~90 秒）上线前早已就绪。
   - 对锁文件变动等偶发构建慢于 Vercel 的窗口期，默认采用 **`strict-with-grace`** 模式：若目标 `releaseId` 正处于 `building`/`verifying` 状态，入口与 `RunShardDO` 正常接收请求返回 `runId`，并将任务置入 **`waiting_release`** 队列最多等待 `releaseWaitTimeout`（默认 120s），版本就绪后自动放行，**绝不把线上网站打成 409 错误**；若构建最终失败或超时，则按策略明确转失败并告警。追求零延迟强卡口的团队仍可选用 `strict` 模式配合官方 GitHub Action。
4. **回滚与两阶段墓碑 GC（消除 TOCTOU 竞态）**：
   - 版本状态机：`building → verifying → ready → draining → tombstoned → purged`。
   - 清理旧产物前，先在 D1 将其标记为 `draining`（入口拒绝新指定该版本的请求，并等待超过 D1/边缘缓存 TTL + 5 分钟宽限期），再汇总核对所有 `RunShardDO`、`ScheduleDO` 与活跃 `Workflows` 确认引用计数为 0，随后置为 `tombstoned` 并异步清理 R2 对象。

---

## 4. 任务调度、生命周期与状态机

### 4.1 端到端调度时序（解耦 `RunShardDO` 与 `PoolCoordinatorDO`）

```mermaid
sequenceDiagram
  participant C as 网站服务端
  participant A as 入口 Worker
  participant S as RunShardDO
  participant P as PoolCoordinatorDO
  participant R as 托管 InstanceDO / 自有 Agent
  participant O as R2 授权数据面

  C->>A: 提交任务、输入、幂等键与版本策略
  opt 输入 > 128 KB
    A->>O: Claim-Check 自动卸载输入到 R2
  end
  A->>S: 路由至分片（携带租户、任务与解析版本）
  S->>S: ACID 事务：查重、锁版本、写 Run(queued) + 派发防丢闹钟
  S-->>A: 返回新建/已有 runId（及可选只读 Token）
  A-->>C: 202 Accepted（含 runId）

  S->>P: 异步投递轻量 DispatchTicket（含 queue、concurrencyKey、caps）
  P->>P: 全池匹配空闲槽位 + 校验并发键与租户额度
  P->>S: grantLease(runId, runnerId, slotId)
  S->>S: 持久化 Attempt + leaseId，状态转 leased，设 ackDeadline
  S-->>P: 返回 leaseId、版本摘要与短时签发能力凭证
  P->>R: 异步下发 execute（WSS 或托管非阻塞调用）
  R-->>S: ack(runId, attemptId, leaseId)（状态转 running）

  opt 长任务运行中
    R->>P: 按会话发送批量心跳 heartbeatBatch([leases...])
    P->>S: 按分片合并续租（同时更新池内槽位活性）
    R->>S: requestArtifactUrl(runId, attemptId, leaseId)
    S-->>R: 签发 10 分钟单前缀 R2 Presigned URL
    R->>O: 直传产物/检查点（>100 MiB 走分片上传）
  end

  R->>S: complete(runId, attemptId, leaseId, resultRef / error)
  S->>S: 校验 Fencing Token，提交终态 + 写 Outbox（同事务）
  S-->>R: 确认已提交
  S->>P: releaseSlot(slotId, concurrencyKey)（或等待停止确认后释放）
```

### 4.2 关键调度不变量与规模保护

1. **水平分片而不牺牲全池调度**：
   - `RunShardDO` 按 `(tenantId, projectId, env, hash(idempotencyKey || runId) % shardCount)` 水平分片，承载重数据（状态机、输入引用、尝试历史、Outbox）。
   - `PoolCoordinatorDO` 按 `(tenantId, projectId, env, poolId)` 聚合，只保存**纯内存可重建的轻量活跃状态**（在线 Agent、托管温实例表、待派发 Ticket、Concurrency Key 计数）。所有分片的任务共享同一资源池的全部槽位与并发配额，彻底消灭槽位碎片；超大租户可通过配置多个独立 `poolId` 进一步水平扩容。
2. **双保险防丢票据（Watchdog Reconcile）**：
   - `RunShardDO` 将 Run 写入 `queued` 时即记录 `ticketSeq` 并设置重推超时闹钟；若 `PoolCoordinatorDO` 重启或网络抖动丢票，`RunShardDO` 幂等补推 `DispatchTicket`。
   - `PoolCoordinatorDO` 分配槽位但未收到 `ack` 时，`RunShardDO` 的 `ackDeadline` 到期会自动失效租约、通知释放槽位并重新排队。
3. **分批 Alarm 与防惊群**：
   - 单个 DO 仅有一个原生 Alarm。`RunShardDO` 在 SQLite 中为 `next_wakeup_at`（覆盖 `waiting_release`、`scheduled`、`retry_wait`、`ack_deadline`、`lease_until`、`outbox_retry_at`）建立联合索引；每次 `alarm()` 最多处理 **100~200 条**到期记录后立即提交并重新注册下一次 Alarm（`now + 100ms`），彻底避免整点 Cron 突发或大规模断网导致的 CPU/子请求超时。
4. **终态归档与 10 GB 存储防护**：
   - `RunShardDO` 仅保留活跃任务及最近 `T` 天（如 7 天）的终态记录与有效期内幂等键。确认已通过 Outbox 写入外部 Read Index 及冷归档 R2 后，由后台低优先级 Alarm 分批 `DELETE` 并执行 SQLite 空间回收，保证单 DO 体积长期稳定在安全水位（< 2 GB）。

### 4.3 任务状态机

| 状态 | 进入条件 | 关键行为与退出路径 |
| --- | --- | --- |
| `waiting_release` | `strict-with-grace` 下目标版本尚在构建/验收 | 版本就绪后转 `queued`；构建失败或超出 `releaseWaitTimeout` 转 `failed` |
| `scheduled` / `queued` | 延迟运行未到期，或已就绪等待槽位/并发键 | 随时允许直接取消；到期/拿到槽位后进入 `leased` |
| `leased` | `RunShardDO` 已持久化 `Attempt` 与 `leaseId` | 设短 `ackDeadline`（自有机 20s，托管冷启动 45s）；超时未确认自动回收并重排 |
| `running` | 执行器返回 `ack` | 接受批量续租、动态申请 R2 上传地址、进度更新、完成、失败或取消 |
| `retry_wait` | 可重试错误或租约失效，且剩余 `attempts > 0` | 指数退避 + 随机抖动，按原锁定版本重新排队；若 `maxAttempts = 1` 则直接终态 |
| `cancelling` | 运行期接受取消请求 | 拒收后续续租，向执行器发 `cancel(attemptId, leaseId)`；等待硬杀确认或租约过期后转 `cancelled` |
| `succeeded` / `failed` / `cancelled` | 有效租约提交结果、不可重试失败、重试耗尽（入 DLQ）或取消生效 | 终态不可逆；迟到的旧租约回报一律拒绝；手动重跑创建关联新 `runId` |

---

## 5. 统一 Runner 协议与双执行面设计

### 5.1 统一协议原语（v0.2 补齐批量心跳、日志、上传鉴权与对账）

| 操作 | 方向 | 关键语义 |
| --- | --- | --- |
| `register` | 执行端 → `PoolCoordinatorDO` | 校验机器/实例凭据、所属池、CPU 架构（`amd64`/`arm64`）、能力标签、容量与 `sessionId` |
| `reportCapacity` | 执行端 → `PoolCoordinatorDO` | 上报空闲槽位与当前本地仍在运行的 `activeAttempts[]`，重连/重启后与控制面双向对账 |
| `execute` / `ack` | `PoolCoordinatorDO` → 执行端 → `RunShardDO` | 携带 `runId`、`attemptId`、`leaseId`、锁定产物摘要与短时 R2 下载地址；执行端按 `attemptId` 幂等去重 |
| `heartbeatBatch` | 执行端 → `PoolCoordinatorDO` → `RunShardDO` | **按会话聚合该 Runner 全部活跃租约批量续期**，大幅削减 DO 写放大；单条租约仍独立校验 |
| `requestArtifactUrl` | 执行端 → `RunShardDO` | 校验活跃租约后，动态签发 10 分钟有效的、仅限 `runs/{runId}/attempts/{attemptId}/` 前缀的 R2 Presigned URL（支持 Multipart） |
| `complete` | 执行端 → `RunShardDO` | 携带 `attemptId`、`leaseId` 与结果/产物引用/结构化错误；幂等重发返回原确认 |
| `cancel` | `PoolCoordinatorDO` → 执行端 | 携带 `attemptId` 与 `leaseId`；执行端先发 `AbortSignal`/`SIGTERM`，宽限期满直接 `SIGKILL` 进程组并回报已释放槽位 |
| `streamLogs` | 执行端 → `Log Ingest Worker` | 持 attempt 级只写日志 JWT，异步批量上报 `stdout`/`stderr` 与结构化日志，**完全旁路控制面 DO** |

### 5.2 托管执行面（Cloudflare Containers）

1. **平台固定底座 + 零重部署**：平台统一维护 3~5 个固定基础镜像（如 `node22-slim`、`node22-media`、`node22-browser`），声明在单个平台级托管执行 Worker 的 `ctx.container.images` 中。Cloudflare Registry 占用恒定 < 5 GB；用户代码发版**永不重部署任何 Cloudflare Worker**。
2. **强隔离 + 区域亲和的 `InstanceDO`**：
   - `InstanceDO` 标识按 `(tenantId, projectId, env, region, runtimeProfile, instanceIdx)` 编排，并显式传入 **`locationHint`**（匹配用户项目的数据库主区域，如 `enam` / `weur` / `apac`），消除跨洋 DB RTT 延迟。
   - **永不跨租户、项目或环境复用 MicroVM**；同一 `(tenant, project, env)` 内的温 MicroVM 可通过本地只读缓存复用运行相邻版本的任务（如 v1 延迟任务与 v2 新任务），大幅降低冷启动与版本碎片成本。
3. **彻底解决 `sleepAfter` 长任务误杀**：
   - 任务运行期间，`InstanceDO` 维护内部保活闹钟（每 60s 触发一次，远小于 `sleepAfter`），检查 Container Supervisor 活性并显式调用 **`ctx.container.renewActivityTimeout()`**；
   - 容器无活跃任务后停止续活，按资源池配置的 `sleepAfter`（默认突发池 **60 秒**以压缩长尾内存计费，高频低延迟池可配 **5~10 分钟**）精准休眠缩容至零。
4. **容器内子进程隔离（消除 OOM 连坐与取消失灵）**：
   - 底座容器内常驻极轻量的 **Platform Container Supervisor**，收到 `execute` 后检查本地 NVMe 缓存 `/cache/deps/{depsHash}` 与 `/cache/code/{codeHash}`，缺失时经 Cloudflare 内部高速链路从 R2 拉取 `.tar.zst`、校验 SHA-256 并解压至只读目录。
   - Supervisor 为每次尝试拉起**独立 Node.js 子进程**，通过受限本地 IPC/stdin 注入本次尝试密钥（绕开 16 KB/640 KB 容器环境变量上限）、独立临时目录与 `max-old-space-size`；收到 `cancel` 或超时时对整个子进程组执行 `SIGTERM → SIGKILL` 硬回收。默认 **1 MicroVM 同时只跑 1 个尝试**（确保严格 OOM 与 CPU 隔离）。

### 5.3 自有执行面（Self-Hosted Runner）

1. **单连接与秒级吊销**：安装脚本校验二进制签名后启动常驻 Agent，交换独立机器凭证，向所属资源池的 `PoolCoordinatorDO` 建立 **1 条出站加密 WSS**（无需开放任何入站端口）。当管理员在控制台撤销机器凭证时，D1 更新的同时主动向 `PoolCoordinatorDO` 发起 `kickRunner(runnerId)`，**毫秒级断开现有 WSS 连接**。
2. **安全沙箱与双架构原生运行**：
   - **默认双层模式**：Agent 拉起官方多架构（`amd64` / `arm64`）底座容器，采用严格安全参数（`--read-only`、`--cap-drop=ALL`、`--security-opt=no-new-privileges`、显式 `--memory`/`--cpus`/`--pids-limit`、禁止挂载宿主机 `/var/run/docker.sock`），用单次租约签发的 R2 Presigned URL 下载匹配本机架构的 `depsBundle` 与 `codeBundle`、校验 SHA-256 后只读挂载进容器运行，本地缓存按 LRU 淘汰。**自有机全程不接触任何 Cloudflare Registry 账号凭据。**
   - **自定义镜像模式（三/四期逃生舱）**：对需要自定义 CUDA / Python / 系统库的自有 GPU 集群，支持从用户自有私有仓库（ECR/GHCR/Harbor）或平台 R2-backed OCI 代理按摘要拉取。
3. **崩溃孤儿回收与断线宽限**：
   - 每个本地容器强制打上 `platform.run_id`、`platform.attempt_id`、`platform.lease_id` 标签。Agent 崩溃重启时自动扫描宿主机孤儿容器并与 `PoolCoordinatorDO` 对账，租约已失效的孤儿容器直接强杀回收。
   - 支持按任务配置 `disconnectGraceSec` 与 `maxAttempts: 1`，避免内网短暂抖动导致昂贵 GPU 任务被过早重派到另一台机器。

---

## 6. 故障恢复、外部副作用与多步编排

1. **旧版本任务掉线接管**：与 v0.1 一致，任务入队时已固化 `releaseId` 及 `depsHash`/`codeHash` 摘要。某台自有机掉线后，等待原租约（及可选断线宽限期）过期，`RunShardDO` 将任务以原版本重新投递至 `PoolCoordinatorDO`，由同资源池内另一台合格机器（按其自身 CPU 架构拉取同版本产物包）以新租约 `L2` 执行；原机器恢复后提交的 `L1` 结果被 Fencing Token 严格拒收。跨池云端接管（`fallback: "cloudflare"`）仍属四期能力，且仅在架构、私网要求、密钥授权与预算全部兼容时生效。
2. **外部副作用与业务幂等**：平台通过 Fencing Token 保证平台内结果与产物指针不被旧尝试覆盖，但无法撤回外部副作用（发信、扣款）。SDK 暴露稳定的 `ctx.idempotencyKey`（跨重试不变）供业务传给 Stripe/Resend 等下游；对无法幂等的高成本任务提供 `maxAttempts: 1` 选项。
3. **通知补发与 DLQ**：`RunShardDO` 在同一 SQLite 事务中写入终态与 `Outbox` 事件，经 Cloudflare Queues 投递给 Webhook、控制台读索引与 Workflows，下游按 `eventId` 去重。重试耗尽的失败任务自动归入控制台 **Dead Letter Queue**，支持按错误类型筛选与一键批量重放（创建关联新 `runId`）。
4. **长任务检查点与多步 Workflows**：
   - 长任务通过 `ctx.checkpoint.save(stepKey, payload)` 将阶段结果持久化到 R2 并在 `RunShardDO` 提交指针，故障重跑时从最近已验证检查点恢复。
   - Workflows 仅用于跨小时/天的等待、人工审批与复杂 DAG 编排。为防止 Workflow 代码版本与任务版本漂移，Workflow 调用子任务时**显式绑定稳定任务契约版本或具体 `releaseId`**，等待期间不占用任何容器槽位；事件等待超时先反查 `RunShardDO` 真实状态再决策。

---

## 7. 数据模型、安全隔离与成本治理

### 7.1 数据归属总览

| 数据域 | 核心表 / 对象 | 存储引擎 | 生命周期与一致性策略 |
| --- | --- | --- | --- |
| **目录与配置** | `Project`、`Environment`、`ReleaseManifest`、`ResourcePool`、`Runner`、`EncryptedSecret`、`ApiKey` | D1（+ 边缘短缓存） | 低频写、高频读；安全敏感变更（吊销密钥/机器）走主动失效与 DO 踢连 |
| **任务权威状态** | `Run`、`Attempt`、`Idempotency`、`Outbox`、`CheckpointRef` | `RunShardDO` SQLite | 强一致 ACID；终态确认归档后按窗口（如 7 天）自动清理防 10 GB 上限 |
| **实时池调度态** | `OnlineAgent`、`WarmInstance`、`DispatchTicket`、`ConcurrencySlot` | `PoolCoordinatorDO` SQLite | 极轻量、可重启对账重建；启用 WSS Hibernation |
| **动态定时规则** | `CronSchedule`、`LastFireEpoch` | `ScheduleDO` SQLite | 按项目环境隔离，精确时区 Alarm 驱动 |
| **检索与统计读模型** | `RunIndex`、`DlqEntry`、`UsageRollup` | 异步读库（D1/Postgres/ClickHouse） | 由 `Outbox → Queues` 异步更新，专供控制台列表筛选与计费聚合 |
| **不可变包与产物** | `deps/*.tar.zst`、`code/*.tar.zst`、大输入、产物、检查点 | R2 | 内容寻址 + 两阶段墓碑 GC；租约级短时 Presigned URL 访问 |
| **实时运行日志** | 分片压缩日志块 + 在线尾流 | `Log Ingest → R2/日志库` + 按需 `LiveTailDO` | 独立链路，完全隔离控制面状态存储 |

### 7.2 安全与多租户治理

- **凭据最小权限分层**：
  1. **构建期**：零部署权限、零生产密钥、仅单次暂存桶写权限；
  2. **运行期**：R2 仅下发限定单次尝试前缀的短时 Presigned URL（杜绝跨尝试覆盖与跨租户越权）；任务密钥按环境加密存储（支持 CLI/集成与 Vercel 环境变量单向或双向同步），并支持**按资源池授权可见密钥子集**，防止边缘自有机拿到核心支付密钥；
  3. **前端查询期**：提供绑定单个 `runId` 的只读短时 JWT，彻底避免业务把服务端 API Key 暴露到浏览器引发 IDOR。
- **出站流量与账单熔断**：按租户计量容器活跃 CPU/内存时长、R2 流量、容器出站带宽与构建分钟数，在 `PoolCoordinatorDO` 与 `Entrance Worker` 层面内置软告警与硬限流熔断（防止死循环下载刷爆出站费用）。

### 7.3 单位经济学与成本优化策略

1. **解决长尾空转浪费**：通过固定底座 + R2 快速载包，将突发池默认 `sleepAfter` 从 10 分钟压低至 **60 秒**，长尾低频项目的无效内存计费降低约 **85%~90%**，冷启动总耗时控制在 ~2~3.5 秒（对异步后台任务完全可接受）；对时延敏感的高频项目提供显式付费的温保活档位。
2. **削减控制面 DO 费用**：`PoolCoordinatorDO` 启用 WebSocket Hibernation（空闲零时长费）；心跳改为按会话批量上报；原始日志剥离 DO SQLite。
3. **透明成本核算模型**：在压力测试阶段分别采集**低频多项目长尾**、**单项目突发高并发**、**持续长计算**三类模型下每万次成功任务的拆解成本（构建算力、容器 CPU/RAM 存活费、DO 请求与时长、R2/出站流量、日志与读库）。

---

## 8. 分阶段交付路线与上线前必须跑通的 5 个云端证伪实验

### 8.1 写业务代码前的 5 个云端 PoC 门禁（3~5 天）

在进入全面研发前，必须在**真实 Cloudflare 云端环境**（而非本地 Miniflare）通过以下 5 项实测：

| 门禁 | 验证内容 | 通过标准 |
| --- | --- | --- |
| **PoC-1 · 双层载包冷启动与保活** | 在真实 Cloudflare Container（`node22-slim`）中从 R2 拉取含 `sharp` + Prisma 的 `depsBundle` + `codeBundle` 启动子进程；执行 15 分钟长任务检验 `InstanceDO` 主动 `renewActivityTimeout()` | 冷启动端到端 < 4s，热容器 < 150ms；15 分钟长任务零误杀，结束后 `sleepAfter=60s` 准时缩容至零 |
| **PoC-2 · 硬取消与 OOM 隔离** | 在托管容器内执行死循环与故意内存泄漏任务，触发 `cancel`（`SIGTERM → SIGKILL`）与 OOM | 死循环 5s 内确认强杀并归还槽位；子进程 OOM 不影响 Supervisor 正常上报错误码 `137` |
| **PoC-3 · 控制面解耦压测** | 真实部署 `RunShardDO` + `PoolCoordinatorDO`（开 WSS Hibernation），模拟 50 台 Agent × 2,000 并发长任务 + 批量心跳 + 1,000 个整点 Alarm 突发 | 无 DO `overloaded` 错误，空闲期 DO 时长费归零，分批 Alarm 全部按时排空且不超时 |
| **PoC-4 · 真实 Next.js Monorepo 构建** | 使用真实 pnpm Monorepo（含 Prisma、`sharp`、React Email、动态字体、`server-only`）走隔离构建集群产出 `amd64` + `arm64` 包 | 首次依赖构建 < 90s，改任务代码增量构建 < 15s，纯前端改动 0s 复用；在托管容器与 ARM64 自有机均能生成一致发票 PDF |
| **PoC-5 · 长尾账单与区域延迟实测** | 实测 `locationHint` 区域亲和前后连云端 DB 的 RTT 差异，并依据实测消耗核算 500 个低频项目的月度真实账单 | 同区访问延迟达标，单位任务毛利符合预期，确认无隐性出站/DO 账单炸弹 |

### 8.2 分阶段交付计划

| 阶段 | 交付内容 | 验收场景 |
| --- | --- | --- |
| **阶段 1 · 双层构建与托管执行** | CLI 内容哈希扫描、隔离构建集群、R2 产物库、发布控制器、入口 Worker、`RunShardDO`、`PoolCoordinatorDO`、托管 `InstanceDO` + Supervisor 子进程、独立日志流、本地 `dev` 模式 | 推送真实 Next.js 仓库 15 秒内完成增量发版，成功生成含中文字体与 `sharp` 的发票；纯前端改动零重建；实时日志与前端只读进度条可用 |
| **阶段 2 · 可靠调度与运维闭环** | 幂等入队、`strict-with-grace` Vercel 协同、Concurrency Key、动态 `ScheduleDO`、批量心跳、硬取消、Outbox → Queues 读索引、DLQ 重放、密钥管理与两阶段 GC | 发布 v2 后 v1 延迟任务按原包完成；模拟 Vercel 先上线不报 409；同一 `customerId` 严格串行；旧租约回报被拒；终态数据自动归档 |
| **阶段 3 · 自有 Runner（多架构）** | 一键安全安装 Agent、1-WSS Hibernation、能力匹配、`amd64`/`arm64` 签名拉包、强隔离容器参数、孤儿对账、吊销即断连、`maxAttempts: 1` 与断线宽限 | 同时接入 x86 与 ARM64 两台自有机生成一致发票；拔断一台后按策略在合格机器恢复；撤消凭据秒级断连且无法越权访问其他租户产物 |
| **阶段 4 · 高级扩展** | 混合跨池接管（`fallback: "cloudflare"`）、自定义 Dockerfile/CUDA 私有镜像模式、Workflows 显式版本编排、纯 Edge 轻任务快速通道（可选）、多区域容灾 | 跨环境重试严格遵守网络/密钥/预算约束；Workflow 通知丢失不重复执行已完成步骤；多租户用量熔断生效 |
