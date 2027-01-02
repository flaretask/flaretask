# 底层工作原理

日常写任务和部署完全不需要懂这些底层细节——`npm run dev` 和 `npm run deploy` 已经把所有脏活累活包揽了。如果你好奇「为什么本地不用装 Docker 就能跑」「Cloudflare 上那几个服务是怎么配合的」，这一篇用大白话给你讲透。

## 1. 三个最核心的名词：任务（Task）、运行（Run）、尝试（Attempt）

- **任务（Task）** —— 你写在 `workers/` 里的函数定义（比如菜谱「怎么做汇总报表」）。
- **运行（Run）** —— 你的网站每调用一次 `tasks.trigger`，就生成一张带唯一 `runId` 的任务工单。
- **尝试（Attempt）** —— 平台实际去执行这张工单的每一次努力。如果第 1 次尝试碰到网络抖动报错，平台等 2 秒启动第 2 次尝试——两次尝试共用**同一个 `runId`**。

## 2. 为什么本地 `npm run dev` 不需要装 Docker？

在入门项目里运行 `npm run dev` 时，FlareTask 利用 Cloudflare 官方的 **Miniflare** 引擎，直接在你电脑的 Node.js 里原地模拟了完整的 Worker、Durable Objects、D1 数据库、R2 存储和队列，并拉起独立的 Node.js 子进程来跑你的任务代码：

```text
trigger.ts ──▶ 本地网关 Worker ──▶ 调度器 DO ──▶ 本地 Supervisor ──▶ 你的任务子进程
                                       ▲                                   │
                                       └──────── 实时日志与返回结果 ────────┘
```

正因为本地和云端用的是同一套调度内核，所以并发排队、失败自动重试、定时唤醒和工作流断点恢复在本机和云端的表现完全一致。

## 3. 上云之后，6 个 Cloudflare 服务各司其职

默认情况下，FlareTask **100% 运行在你自己的 Cloudflare 账号上**，不需要任何外部服务器：

| Cloudflare 服务 | 在 FlareTask 里负责什么 |
| --- | --- |
| **[Workers](https://developers.cloudflare.com/workers/)** | 接收网站发来的 API 请求、验证密钥、托管网页控制台（`/console`）、接收回调，**并直接在 V8 Isolate 内运行 `runtime: "worker"` / 自动分流的纯 I/O 任务（等待网络 I/O 零计费）** |
| **[Durable Objects](https://developers.cloudflare.com/durable-objects/)** | 内置强一致 SQLite 的**核心调度大脑**：负责防重校验、并发排队、重试计时、Cron 闹钟、失败熔断器与工作流休眠状态 |
| **[Containers](https://developers.cloudflare.com/containers/)** | 执行重计算、带原生二进制依赖（如 `sharp`、`ffmpeg`）、使用 `child_process` 或超时 `>15m` 的 Node.js 24 任务，默认支持最多 4 台容器并行并具备**自适应速睡**能力 |
| **[R2](https://developers.cloudflare.com/r2/)** | 存放代码包、Worker 轻执行包、原生依赖包、每 2.5 秒流式上报的日志分块、任务生成的文件，以及超过 `128 KiB` 的大体积输入/输出 |
| **[Queues](https://developers.cloudflare.com/queues/)** | 将运行状态变更异步投递到检索索引，保证高并发下调度器不被列表查询拖慢 |
| **[D1](https://developers.cloudflare.com/d1/)** | 存储 AES-256-GCM 加密后的运行时密钥、版本记录、机器权限、死信队列以及保留 30 天的历史运行检索表 |

## 3.5 双引擎自动分流：Workers + Containers 强强联合

并不是每个后台任务都需要拉起一整台 Linux 容器。发邮件、调 AI 接口、推 Webhook、跑 1 秒定时巡检，99% 的时间都在等网络响应；而用 `sharp` 裁图、调 `child_process` 或跑半小时重计算，才真正需要完整 Node.js 容器。

在 [`task.config.ts`](./config) 里开启 **`runtime: "auto"`**（或在单个任务上声明 `runtime: "worker"`）后，FlareTask 会在打包阶段按任务文件粒度分析传递依赖图，自动为每个任务选择最快、最省钱的 Cloudflare 执行引擎：

| 执行引擎 | 自动分流场景 | 速度与成本优势 |
| --- | --- | --- |
| **Cloudflare Workers（V8 Isolate）** | 纯 I/O 任务（AI API、邮件、Webhook、数据库查询、轻量 Cron），不依赖原生二进制或容器专属内置模块 | **~2ms 极速启动 · 等网络 I/O 零计费**（通过私有 Service Binding 直调，不唤醒容器） |
| **Cloudflare Containers（`node24-slim`）** | 依赖 `build.external` / `.node` 插件（如 `sharp`）、`child_process`、`worker_threads`、`maxDuration > 15m` 或 `standard-*` 高配规格 | 完整 Node.js 24 + 原生二进制，支持 **`lite`（256 MiB）** 轻档位与**自适应速睡**（无后续任务时 10 秒休眠） |

灰度发布或回滚期间，若仍有旧版本固定（pinned）任务在排空且与当前伴生 Worker 哈希不一致，调度器会自动用 R2 里不可变的旧版代码包回退到容器执行，绝不报版本错配错误。

*（如果你的某个特殊任务必须连公司内网数据库或用本地显卡跑模型，也可以单独把那个任务指派给[自有服务器](./runners)，依然由 Cloudflare 统一排队和监控——可以在首页[动态架构图](/zh#how-it-works)点击切换「Cloudflare / 自托管」直观查看区别。）*

## 4. 一次云端任务的完整生命周期

1. **打包发布（`npm run deploy`）**：CLI 在本机打包 TypeScript 代码与外部依赖，校验导出项后将带 SHA-256 摘要的归档上传至 R2，激活为新默认版本。
2. **极速接单（`tasks.trigger`）**：网关 Worker 校验项目密钥，自动把超过 `128 KiB` 的大参数转存 R2，按并发键路由到对应调度器并立即返回 `runId`。
3. **排队与双引擎调度**：Scheduler Durable Object 检查防重键和队列并发名额。对于 **`runtime: "worker"`** 任务，直接通过私有 Cloudflare Service Binding 零跳派发到伴生 Worker 执行器（`{worker}-exec`），全程不唤醒容器；对于容器任务，通过 `ManagedCapacityDO` 按档位（`lite` / `basic` / `standard-*`）分配容器，并在任务结束后根据队列与近期定时计划下发**自适应休眠提示**（无待跑任务时 10 秒速睡，有突发流量时保持 60 秒热复用）。
4. **隔离执行与实时回传**：容器内的 Supervisor 按 `machine` 规格设置 V8 内存上限与进程树回收机制并启动独立子进程执行任务，每 2.5 秒增量推送日志、定时续租心跳，跑完后上报结果并瞬时唤醒 `/wait` 长连接（无高频轮询）。
5. **归档、告警与索引清理**：运行详情在调度器热存储中保留 **7 天**，第 8–30 天仍可在 D1 归档索引中查询并完整还原内联或 R2 签名 `output`；彻底失败进入死信队列时可自动推送 HMAC-SHA256 签名告警 Webhook，到期后通过带索引的节流 GC 自动清理过期 D1 记录与 R2 日志产物。

## 5. 工作流（Workflow）为什么能免费「睡」24 小时？

当 [`workflow()`](./workflows) 执行到 `await ctx.sleep("24h")` 或 `await ctx.waitForApproval("publish")` 时，调度器会把唤醒条件写进 Durable Object 的 SQLite 里，然后**立刻结束当前容器租约、释放容器名额**。在等待的 24 小时里没有任何容器在空转计费！等到闹钟到期或有人点了「批准」，调度器重新把同一个 `runId` 放回队列，新进程瞬间跳过前面已完成并存档的 `ctx.step(...)`，直接接着往下跑。

## 6. 「至少执行一次」与外部写操作防重

和所有分布式任务队列一样，假设某台机器在**刚刚调用完扣款接口、但还没来得及向调度器汇报成功的那一毫秒**突然断电，租约超时后调度器会启动第 2 次尝试。想要在极端故障下也做到滴水不漏，记住三招配合：
- 触发时传 **`idempotencyKey`**，挡住前端连点或上游重复提交；
- 多步操作包进 **`ctx.step(...)`**，后面步骤失败重试时自动跳过前面已成功的步骤；
- 调 Stripe 扣款或写核心订单表时，顺手把 **`ctx.idempotencyKey`** 或订单唯一号传给对方做唯一约束。
