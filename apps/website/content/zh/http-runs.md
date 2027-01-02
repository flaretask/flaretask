# 运行、日志与文件 HTTP 接口

通过 HTTP 提交后台任务、查询或长轮询最终结果、向暂停中的工作流投递事件，以及拉取实时日志与任务生成的文件。

## 1. 提交任务（`POST /v1/runs`）

携带[项目 API 密钥](./http)发送 JSON 请求体：

```bash
api="$TASK_PLATFORM_API_URL/v1"
auth="Authorization: Bearer $TASK_PLATFORM_API_KEY"

result=$(curl -fsS "$api/runs" -H "$auth" -H "Content-Type: application/json" -d '{
  "taskId": "report.summary",
  "input": { "rows": [10, 20] },
  "idempotencyKey": "monthly:2027-01",
  "idempotencyKeyTtlSec": 3600,
  "delay": "5m",
  "tags": ["monthly"]
}')
run_id=$(jq -er '.runId' <<<"$result")
```

```json
{
  "runId": "run_s0_0abcd1234efgh5678ij",
  "status": "scheduled",
  "releaseId": "rel_example",
  "deduplicated": false
}
```

无论是新建任务还是命中已有幂等键，均返回 `202 Accepted`。

| 请求字段 | 规则与默认值 |
| --- | --- |
| `taskId` | **必填。** 已发布的任务 ID（`1–128` 字符） |
| `input` | 传给任务 `run()` 的 JSON 数据（无参数传 `null`）。超过 `128 KiB` 的数据会自动转存 R2 |
| `idempotencyKey` | 可选防重键（`1–256` 字符）。有效期内相同键 + 相同参数直接返回原 `runId`（`deduplicated: true`）；参数不同则返回 `409 IDEMPOTENCY_CONFLICT` |
| `idempotencyKeyTtlSec` | 幂等键保留秒数（`1–31,536,000`，默认 `604,800` 即 7 天） |
| `delay` / `runAt` / `delaySec` | 延迟时长（如 `"30s"`、`"1h30m"`）、UTC ISO 时间点或整数秒 |
| `tags` | 最多 `16` 个字符串标签（每个 `1–64` 字符） |
| `concurrencyKey` | 单客户并发隔离键（`1–256` 字符，使用 HTTP 直接调用时需由客户端计算并传入，如 `"account:42"`） |
| `queueOverride`、`poolOverride` | 可选覆盖队列名或目标执行池（`"cloudflare"` / `"self-hosted:..."`） |
| `preferredReleaseId`、`releaseMode` | 默认使用当前环境激活版本并采用 `strict-with-grace`（最多等 120 秒）；也可传 `strict` 或 `latest` |
| `issuePublicReadToken` | 传 `{}` 或 `{"ttlSec":600}` 可同时签发单条运行只读令牌 `publicAccessToken` |

## 2. 查询详情或长轮询等待（`GET /v1/runs/{runId}` 与 `/wait`）

这两个接口都既支持项目密钥，也支持单次运行只读令牌 `publicAccessToken`，返回结构完全一致。其中 `/wait` 在调度器 Durable Object 内通过单次事件驱动长连接等待最多 `timeoutSec` 秒（`1–25` 秒，默认 `20` 秒），任务一结束立即唤醒返回（无高频轮询）：

```bash
curl -fsS -H "$auth" "$api/runs/$run_id"
curl -fsS -H "$auth" "$api/runs/$run_id/wait?timeoutSec=20"
```

| 响应字段 | 含义说明 |
| --- | --- |
| `runId`、`taskId`、`releaseId`、`projectId`、`environment` | 运行标识与绑定的发布版本 |
| `status`、`attemptCount`、`maxAttempts` | 当前状态（进行中状态或终态 `succeeded` / `failed` / `cancelled`）及已尝试次数 |
| `workflow`、`waitingFor`、`waitDeadlineMs` | [工作流](./workflows)处于 `waiting` 暂停期间的等待类型（`sleep`、`event`、`child`）与截止时间 |
| `output` | 执行中为 `null`；普通结果为 `{"kind":"inline","json":...}`；超过 `128 KiB` 的大结果为带临时下载链接 `presignedGetUrl` 的 `{"kind":"r2",...}` |
| `error` | `null` 或错误详情对象 `{"code","message","retryable","stack"?,"exitCode"?}` |

*（运行记录在调度器热存储中保留 7 天；第 8–30 天查询 `GET /v1/runs/{runId}` 会自动回退读取 D1 归档记录，完整保留内联或实时重签 R2 下载链接的 `output`、`concurrencyKey` 与 `parentRunId`。）*

## 3. 读取未脱敏原始入参（`GET /v1/runs/{runId}/input`）

要求项目密钥包含 `runs:input:read` 或 `*` 权限（单次运行只读令牌不可访问），返回 `{"runId":"...","input":...}`。

## 4. 向工作流发送事件或审批（`POST /v1/runs/{runId}/events`）

使用包含 `runs:write` 权限的项目密钥：

```bash
curl -fsS "$api/runs/$run_id/events" -H "$auth" -H "Content-Type: application/json" -d '{
  "name": "publish",
  "data": true,
  "idempotencyKey": "review-782",
  "waitKey": "1:event"
}'
```

- `name`（事件名）、`data`（JSON 数据，上限 `128 KiB`；人工审批必须传布尔值 `true` / `false`）和 `idempotencyKey` 均为必填。
- 传入 `waitKey`（取自运行详情的 `waitingFor.key`）可精确匹配当前这一次审批请求；省略 `waitKey` 时允许提前到达的 Webhook 事件按顺序缓存等待消费。

## 5. 筛选列表、取消、重跑及读取日志与文件

### 按条件检索列表（`GET /v1/runs`）

```bash
curl -fsSG -H "$auth" "$api/runs" \
  --data-urlencode "status=failed" \
  --data-urlencode "taskId=report.summary" \
  --data-urlencode "limit=20"
```

支持按 `taskId`、`tag`、逗号分隔的 `status`、`limit`（`1–200`，默认 `50`）以及翻页游标 `cursor`（传上一页返回的 `nextCursor`）查询。

### 取消、失败死信列表与重跑

| 接口路径 | 行为说明 |
| --- | --- |
| `POST /v1/runs/{runId}/cancel` | 请求取消运行，返回 `{runId, status}` |
| `POST /v1/runs/{runId}/replay` | 创建新运行重跑（返回 `202`）。可选传入 `{"releaseMode":"latest","input":{...}}` 切换到最新代码版本或替换输入数据 |
| `GET /v1/dlq` | 查看当前环境最近 100 条彻底失败的死信记录（`{entries}`）及其重跑关联 ID |

### 读取实时日志与生成的文件

- **`GET /v1/runs/{runId}/logs`** —— 返回 `{runId, chunks, fetchedChunks, truncated, nextCursor, entries}`，并发分页读取最多 **2,500 个 R2 日志分块**并按时间戳 `ts` 升序排列（若 `runId` 不存在则返回 `404`）。后续轮询可携带 `?cursor=<nextCursor>` 仅拉取新增分块的增量日志！
- **`GET /v1/runs/{runId}/artifacts`** —— 返回 `{runId, artifacts}`（最多 100 个上传文件），每项自带有效期 900 秒的签名下载链接 `downloadUrl`：

```bash
curl -fsS -H "$auth" "$api/runs/$run_id/logs" | jq '.entries'
curl -fsS -H "$auth" "$api/runs/$run_id/artifacts" | jq '.artifacts'
```
