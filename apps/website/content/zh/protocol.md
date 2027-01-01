# Runner 协议与执行回调

本页面向自定义执行器和平台运维人员。一般业务代码使用 `@flaretask/sdk` 或[运行 API](./http-runs)，由执行器处理租约、心跳与结果确认。

## 建立 WebSocket 连接

自托管和开发 Runner 主动连接 `wss://api.example.com/v1/pools/{poolId}/connect?runnerId=…&token=…`。分别编码池 ID 和查询值。使用 TLS，禁止记录含令牌的完整 URL。每个连接对应一个 Runner，`runnerId` 长度为 1–128 个字符。

- 自托管连接使用登记的 Runner 令牌。控制面校验令牌摘要、活跃状态、池、租户和授权项目，在派发时再次检查权限。
- 开发机连接 `dev:` 池。`flaretask dev` 从 `TASK_PLATFORM_WS_URL` 读取完整连接路径，从 `TASK_PLATFORM_DEV_TOKEN` 读取非生产项目密钥。密钥需具有 `*` 或 `runners:connect` 权限。`TASK_PLATFORM_PROJECT_ID` 和 `TASK_PLATFORM_ENV` 必须与密钥匹配。禁止使用 `prod`、`production`。
- 握手成功返回 `101`。缺少参数返回 `401`，凭据或范围无效返回 `403`，同一 Runner 已连接返回 `409 RUNNER_ALREADY_CONNECTED`。

## 注册与容量

每条消息发送一个 JSON 对象，用 `type` 标识类型。连接后首先发送 `register`，等待 `registered`。下面是请求与对应的响应。

```json
{
  "type": "register",
  "runnerId": "agent-a",
  "runnerKind": "self-hosted",
  "sessionId": "session-001",
  "protocolVersion": 2,
  "arch": "linux/amd64",
  "totalSlots": 2,
  "capabilities": []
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

`protocolVersion` 固定为 `2`。`arch` 可为 `linux/amd64` 或 `linux/arm64`。`totalSlots` 接受 1–1,024 的整数，`capabilities` 为字符串数组。开发机使用 `runnerKind: "dev"` 并携带 `devScope: {projectId,environment}`。连接和注册时的身份必须一致。新连接使用新的 `sessionId`。

`registered` 指定心跳间隔和需要终止的孤立尝试。`killOrphans` 项含 `runId`、`attemptId`、`leaseId`。注册后和容量变化时发送 `reportCapacity`，带 `runnerId`、`sessionId`、`freeSlots` 和 `activeAttempts`，其中每项含 `runId`、`attemptId`、`leaseId`、`slotId`。

## 从派发到完成

`execute` 消息的 `payload` 描述一次执行。一个运行可以有多次尝试，必须始终使用当前分配的 ID。

| 字段 | 用途 |
| --- | --- |
| `runId`、`projectId`、`environment`、`taskId`、`releaseId` | 标识运行和发布版本 |
| `attemptId`、`attemptNumber`、`maxAttempts`、`leaseId`、`slotId` | 本次尝试、从 1 开始的次数、尝试上限、租约和槽位 |
| `leaseDurationSec`、`timeoutSec`、`runtimeProfile`、`idempotencyKey` | 续租周期依据、执行时限、运行时和业务幂等键 |
| `input`、`completedSteps` | 输入引用及按 `stepKey` 索引的已提交输出引用，重试或唤醒时按键重放 |
| `workflowResumes` | [工作流](./workflows)专用，初始为 `{}`。已完成的等待键对应 `{wait, outcome, data?}`，其中 `outcome` 为 `ready` 或 `timeout` |
| `bundles` | 可选 `{codeUrl,codeSha256,depsUrl?,depsSha256?}`。开发机直接加载本地源码。下载后先校验摘要再解包 |
| `attemptToken`、`secrets` | 本次尝试的回调凭据及可选的按池筛选环境变量。不得写入日志或构建产物 |

引用可以是 `{kind:"inline",json,sizeBytes}`，也可以是 `{kind:"r2",r2Key,sha256,sizeBytes,presignedGetUrl?}`。用签名 URL 取得原始字节并校验摘要。包和输入链接常见有效期为 600 秒。

| 方向与消息 | 正文和处理 |
| --- | --- |
| Runner → `ack` | 回传 `runId`、`attemptId`、`leaseId`、`slotId`。拉取模式应在分配后 20 秒内确认，托管模式为 45 秒 |
| Runner → `heartbeatBatch` | 含 `runnerId`、`sessionId` 和最多 500 项的 `leases`。每项传 `runId`、`attemptId`、`leaseId`，可带 `progressPct`（0–100）和 `progressMessage`（最长 256 字符） |
| 控制面 → `heartbeatResult` | `results` 每项回传上述三个 ID、`valid`、`shouldCancel` 和可选 `leaseUntilMs`。无效或要求取消时立即停止对应尝试 |
| Runner → `stepCommit` | 三个 ID 加 `stepKey` 和引用格式的 `output`。重复提交相同值会去重，同名步骤提交不同值会冲突。需要响应确认时用 HTTP 回调 |
| Runner → `complete` | 三个 ID 加 `slotId` 和 `ok`。成功传 `output` 引用，失败传 `error` 对象，工作流暂停时传 `suspend` 对象 |
| 控制面 → `completeAck` | 检查 `runId`、`attemptId`、`accepted` 和可选 `reason`。`accepted` 表示调度器接收了结果，任务本身仍可能失败或等待重试 |
| 控制面 → `cancel` | 三个 ID 和 `reason`。停止与租约匹配的进程，避免误杀新尝试 |
| Runner → `cancelAck` | 三个 ID 加 `slotId` 和 `terminated`，实际停止后才确认 `true` |
| 控制面 → `kick` | 带 `reason`。停止接单。凭据已撤销时应先更换凭据 |

```json
{
  "type": "complete",
  "runId": "run_s0_0abcd1234efgh5678ij",
  "attemptId": "att_example",
  "leaseId": "lse_example",
  "slotId": "slot_example",
  "ok": true,
  "output": {"kind":"inline","json":{"rows":3},"sizeBytes":10}
}
```

失败时 `error` 需要 `code`、`message` 和 `retryable`，可附 `stack`、`exitCode`。确认超时或租约加断线宽限期到期后可能重派。旧租约不能覆盖新结果。`4001` 表示连接被撤销，`4002` 表示消息格式错误，`4003` 表示身份或环境不匹配。

## 暂停和恢复工作流

将 `workflowResumes` 与当前尝试的凭据一起传给 SDK 执行上下文。要区分空历史记录和字段缺失。序列化工作流返回值前，在同一进程中读取 `result?.[Symbol.for("@flaretask/workflow/suspend")]`。若存在，先用 `WorkflowWaitSchema` 校验等待信息，跳过成功和失败钩子，再发送下面的完成请求。用 WebSocket 时需要额外加上 `type: "complete"` 和四个分配标识。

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

等待键 `key` 长度为 1–128 个字符，须保留 SDK 生成的原值。`sleep` 带 Unix 毫秒时间戳 `untilMs`。`event` 带 `name`，可带正数 `timeoutMs` 和 `approval: true`。`child` 带子任务的 `runId`。调度器要求它是相同分片和版本上的直接子任务。暂停请求中省略 `output` 和 `error`。

暂停前先提交步骤并确认 `accepted: true`。调度器释放当前租约，并保存一个待完成的等待。若事件已缓存或子任务已经结束，响应可能直接显示 `queued`。唤醒会分配新的 `attemptId`、`leaseId` 和令牌，同时保留原 `runId` 和 `attemptNumber`。不可再为旧租约发送最终成功结果。

## 执行尝试的 HTTP 回调

请求头使用 `Authorization: Bearer <attemptToken>`。调度器从令牌确定运行、尝试及租约。下例假设执行器已将本次令牌临时放入 `ATTEMPT_TOKEN`。当前尝试令牌有效期按任务时限另加 300 秒计算，调度租约仍须独立续期。

```bash
curl -fsS "$TASK_PLATFORM_API_URL/v1/attempts/heartbeat" \
  -H "Authorization: Bearer $ATTEMPT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"progressPct":50,"progressMessage":"Rendering"}'
```

| 请求 | 请求与响应 |
| --- | --- |
| `POST /v1/attempts/ack` | 发送 `{}`，返回 `{accepted,leaseUntilMs}`。重复确认可以返回 `deduplicated:true` |
| `POST /v1/attempts/heartbeat` | 发送 `{}` 或进度字段，返回 `{results}`，检查每项 `valid` 和 `shouldCancel` |
| `POST /v1/attempts/step` | 发送 `{stepKey,output}`，输出为引用。返回 `{accepted:true}`，同名步骤的结果改变时返回 `409 step_conflict` |
| `POST /v1/attempts/complete` | 发送 `{ok:true,output}`、`{ok:true,suspend}` 或 `{ok:false,error}`。返回 `{accepted,status}`，等待重试时另含 `nextRetryMs` |
| `POST /v1/attempts/trigger-child` | 采用[触发请求](./http-runs)，当前租约必须有效。平台将 `parentRunId` 设为本次运行 ID，返回 `202` 和触发结果 |
| `GET /v1/attempts/child/{runId}/wait` | 使用触发返回的子运行 ID。`timeoutSec` 范围 1–25 秒，默认 20。返回运行详情，可能仍在执行。当前按尝试令牌的项目和环境查询 |

缺少令牌返回 `401`，令牌类型不符或已过期返回 `403`。租约失效时提交可能返回 `409` 和 `reason` 或 `error`，此时应停止执行。`triggerAndWait` 等待期间会占用父任务槽位。请为子任务预留空闲容量，避免父子共用并发上限为 1 的队列。

## 日志与产物上传

- `POST /v1/logs/ingest` 接受 `{runId,attemptId,entries}`，两个 ID 需与令牌匹配。每批 1–500 条。每条含整数毫秒 `ts`、`stream`（`stdout`、`stderr`、`sdk`）、`message` 和可选 `level`（`debug`、`info`、`warn`、`error`，默认 `info`）、`meta` 对象。成功返回 `202` 和 `{ingested,key}`。
- `POST /v1/artifacts/upload?name=report.csv` 需要有效租约。直接发送文件字节和 Content-Type，默认 `application/octet-stream`。文件名默认 `artifact.bin`，除英文字母、数字、点、下划线和连字符外的字符会被替换为下划线。同一次尝试中同名文件会覆盖。成功返回 `201` 和 `{id,name,r2Key,sha256,sizeBytes,contentType,downloadUrl}`，链接有效 3,600 秒。

## 受限内部接口

托管 Supervisor 的 `GET /healthz`、`POST /execute` 和 `POST /cancel` 仅供实例控制器调用。执行请求包含 `executePayload`、回调地址及可选密钥，返回 `202` 确认接收。取消带 `attemptId` 与 `leaseId`，返回 `{terminated,reason?}`。调度器的租约分配、池派发和计划同步通过内部绑定完成，请勿将这些接口暴露到公网。

仅隔离开发部署提供 `POST /v1/dev/run-alarm` 与 `POST /v1/dev/empty-r2`。两者都需要可写的项目密钥。前者用于调度测试，后者会清空整个绑定存储桶，影响桶内所有项目。生产部署应关闭这些测试接口。
