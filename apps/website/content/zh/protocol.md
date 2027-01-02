# 执行器通信协议与回调规范

> [!NOTE] 谁需要阅读本页？
> 普通业务开发者完全不需要接触底层通信协议——`@flaretask/sdk`、Cloudflare 托管容器和 `@flaretask/agent` 已经全部封装完毕。本页仅供**自研第三方语言执行器**或**进行平台安全审计**的工程师查阅。

## 1. WebSocket 出站握手

自托管 Agent 与远程开发机通过 TLS 主动连接：

```text
wss://api.example.com/v1/pools/{poolId}/connect?runnerId={runnerId}
Sec-WebSocket-Protocol: flaretask.v2, flaretask-auth.<base64url(token)>
```

- **凭据传递方式**：通过 RFC 6455 子协议头 `Sec-WebSocket-Protocol`（`flaretask-auth.<base64url(token)>`）或 `Authorization: Bearer <token>` 传递令牌，避免密钥落入代理和访问日志（旧版 `?token=` 查询参数仅保留向后兼容）。
- **自托管 Agent**：携带预先在 D1 登记的 Runner 令牌（在握手建立连接及每次派发任务时双重校验哈希摘要、启用状态、租户及项目白名单）。
- **远程开发机（`dev:*`）**：携带含 `runners:connect` 或 `*` 权限的非生产项目密钥（平台严格拦截 `prod` 与 `production` 环境）。
- 握手成功返回 `101`；鉴权失败返回 `401` / `403`；同名 `runnerId` 已在线时返回 `409 RUNNER_ALREADY_CONNECTED`。

## 2. 注册握手与空闲容量上报

所有 WebSocket 帧均为带 `type` 字段的单个 JSON 对象（`protocolVersion: 2`）。连接建立后首先发送 `register` 并等待 `registered`：

```json
{
  "type": "register",
  "runnerId": "gpu-node-01",
  "runnerKind": "self-hosted",
  "sessionId": "session-001",
  "protocolVersion": 2,
  "arch": "linux/amd64",
  "totalSlots": 4,
  "capabilities": ["gpu", "ffmpeg"]
}
```

```json
{
  "type": "registered",
  "sessionId": "session-001",
  "heartbeatIntervalSec": 15,
  "killOrphans": []
}
```

收到 `registered` 后，立即清理 `killOrphans` 中列出的失效孤立进程，并通过 `reportCapacity` 上报 `freeSlots`（空闲槽位）与 `activeAttempts`（当前在跑的尝试列表）。此后每当槽位占用变化时均更新一次容量。

## 3. 任务派发与执行生命周期

池协调器派发任务时下发 `execute` 消息，核心字段如下：

| 字段 | 内容说明 |
| --- | --- |
| `runId`、`attemptId`、`attemptNumber`、`maxAttempts`、`leaseId`、`slotId` | 本次执行尝试与租约标识（后续所有心跳和完成上报必须原样带回） |
| `projectId`、`environment`、`taskId`、`releaseId`、`idempotencyKey` | 任务归属信息与业务幂等键 |
| `timeoutSec`、`leaseDurationSec`、`runtimeProfile`、`machine` | 超时秒数、租约周期及内存/并发规格预设（`io`、`lite`、`basic`、`standard-1`..`4`） |
| `input`、`completedSteps`、`workflowResumes` | 输入数据引用（内联 JSON 或 R2 签名链接）、已提交步骤检查点及工作流唤醒历史 |
| `bundles` | 代码包与依赖包的 R2 签名下载链接及 SHA-256 摘要（解包前必须校验摘要） |
| `attemptToken`、`secrets` | 本次尝试专用短期 JWT 及按池过滤后的运行时密钥（通过子进程标准输入传递，切勿拼在命令行参数或打入日志） |

### 双向消息帧速查

| 消息类型 | 方向与契约 |
| --- | --- |
| `ack` | Runner → 控制面：拉取模式 `20 秒`内（托管容器 `45 秒`内）确认接收租约 |
| `heartbeatBatch` | Runner → 控制面：按 `heartbeatIntervalSec` 批量续租（单帧最多 500 项，可附带 `progressPct` 进度） |
| `heartbeatResult` | 控制面 → Runner：返回每项租约的 `valid` 与 `shouldCancel`，一旦失效或要求取消须立即终止对应子进程 |
| `stepCommit` | Runner → 控制面：提交 `stepKey` 与步骤结果引用 |
| `complete` | Runner → 控制面：上报成功 `{ok:true, output}`、工作流挂起 `{ok:true, suspend}` 或失败 `{ok:false, error}` |
| `completeAck` | 控制面 → Runner：确认调度器已落盘记录结果（`{accepted: true}`） |
| `cancel` / `cancelAck` | 控制面下发按 `leaseId` 精确取消指令；Runner 在子进程实际退出后回传 `{terminated: true}` |
| `kick` | 控制面 → Runner：凭证被吊销时主动踢下线（WebSocket 关闭码 `4001`；协议错误 `4002`；身份不符 `4003`） |

## 4. 工作流挂起（Suspend）报文

当 [`workflow()`](./workflows) 遇到未完成的等待原语（返回值携带 `Symbol.for("@flaretask/workflow/suspend")`）时，跳过成功/失败钩子，先刷完日志再上报 `suspend`：

```json
{
  "ok": true,
  "suspend": {
    "kind": "event",
    "key": "1:event",
    "name": "publish",
    "approval": true,
    "timeoutMs": 86400000
  }
}
```

调度器将等待条件写入 SQLite 后立即释放当前租约与机器槽位；唤醒时沿用原 `runId` 与 `attemptNumber`，并签发全新的 `attemptId`、`leaseId` 与 `attemptToken`。

## 5. HTTP 回调、流式日志与产物上传接口

所有尝试级 HTTP 接口均使用 `Authorization: Bearer <attemptToken>` 鉴权：

| 接口路径 | 用途说明 |
| --- | --- |
| `POST /v1/attempts/ack` | 确认接单并获取首次租约到期时间 `leaseUntilMs` |
| `POST /v1/attempts/heartbeat` | 续期活跃租约并检查是否需要取消（`shouldCancel`） |
| `POST /v1/attempts/step` | 提交检查点（超过 `128 KiB` 的大结果由执行器自动先行上传产物转存 R2） |
| `POST /v1/attempts/complete` | 上报最终输出、挂起状态或错误详情 |
| `POST /v1/attempts/trigger-child` 与 `GET /v1/attempts/child/{runId}/wait` | 在任务内部派发关联 `parentRunId` 的子任务或长轮询子任务结果 |
| `POST /v1/logs/ingest` | 增量上报运行日志（单批 `1–500` 条，体积上限 `2 MiB`；官方执行器每 `2.5 秒`自动流式刷新、最多保留 `5,000` 行，并在超时或取消退出前强制刷入尾批日志） |
| `POST /v1/artifacts/upload?name=...` | 上传任务生成的文件字节流（单次 POST 上限 `64 MiB`；超过时可使用 `POST /v1/artifacts/upload/multipart?action=start|part|complete|abort` 分片上传最高 `512 MiB`），返回元数据与签名下载链接 |
