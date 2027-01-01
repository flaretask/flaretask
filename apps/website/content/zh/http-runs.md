# 运行、日志与产物

一次触发创建一条运行记录。重试和工作流恢复都保留原 `runId`。调用重放接口会创建新的运行。

## POST /v1/runs

使用[项目密钥](./http)提交 JSON。以下示例假设已部署 `report.build`，后文继续使用 `api`、`auth` 和 `run_id` 三个 Shell 变量。

```bash
api="$TASK_PLATFORM_API_URL/v1"
auth="Authorization: Bearer $TASK_PLATFORM_API_KEY"
result=$(curl -fsS "$api/runs" -H "$auth" -H "Content-Type: application/json" -d '{
  "taskId": "report.build",
  "input": {"period":"2026-10"},
  "idempotencyKey": "monthly:2026-10",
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

新建与命中幂等键均返回 `202`。保存响应中的 `runId`。未就绪的版本可能返回 `waiting_release`，未来执行的任务返回 `scheduled`，立即可调度的任务返回 `queued`。重复请求返回已有记录的当前状态。

| 请求字段 | 含义与限制 |
| --- | --- |
| `taskId` | 必填，发布清单中的任务 ID，1–128 个字符 |
| `input` | 任务接收的 JSON 值。无入参时显式传 `null`。序列化后超过 128 KiB 的输入会自动存入对象存储，由执行器取回 |
| `idempotencyKey` | 可选，1–256 个字符。省略时每次生成新键 |
| `idempotencyKeyTtlSec` | 1–31,536,000 的整数，默认 604,800 秒。SDK 对应选项为 `idempotencyKeyTTL` |
| `delay` | 非负秒数、人类可读时长如 `500ms`、`1h30m` 或 ISO 日期时间 |
| `runAt`、`delaySec` | 分别为 UTC ISO 日期时间或 0–31,536,000 的整数秒。优先级为 `delay`、`runAt`、`delaySec`。已过期的时间可立即调度 |
| `tags` | 最多 16 个标签，每个 1–64 个字符 |
| `concurrencyKey` | 1–256 个字符，使用任务清单中的并发上限。HTTP 客户端需显式计算并传入，例如 `account:42` |
| `queueOverride` | 1–128 个字符。已有队列沿用清单中的并发限制，未知名称不带队列上限 |
| `poolOverride` | 目标资源池，默认取任务配置。自托管或开发池必须允许该项目，生产环境禁止路由到开发池 |
| `preferredReleaseId`、`taskContentHash` | 优先选择具体版本或按内容哈希匹配 |
| `releaseMode`、`releaseWaitTimeoutSec` | 默认 `strict-with-grace`，等待时间默认 120 秒，可设 5–600 的整数 |
| `parentRunId` | 可选父运行 ID。任务内编排应走[子任务接口](./protocol) |
| `issuePublicReadToken` | 传 `{}` 或 `{"ttlSec":600}`，响应额外包含 `publicAccessToken` |

同一项目环境内，幂等键从首次创建起计时。有效期内任务 ID 和输入一致时返回旧记录，修改标签、时间或队列不会更新旧运行。输入摘要基于 JSON 序列化结果，注意对象键顺序。任务 ID 或输入不同会返回 `409 IDEMPOTENCY_CONFLICT` 和 `existingRunId`。外部写入仍需自行处理重复执行。

## 版本选择

`latest` 使用环境的默认版本。其他模式先查 `preferredReleaseId`，指定的 ID 不存在会返回 `404`。没有指定 ID 时先查 `taskContentHash` 的最新匹配，再回退到默认版本。版本必须已登记，且清单中包含目标任务。

- `strict` 选中未就绪版本时返回 `409 RELEASE_NOT_READY`。
- `strict-with-grace` 和 `latest` 可等待构建中的版本。等待超时则运行失败。已构建失败的版本返回 `422 RELEASE_BUILD_FAILED`。
- 找不到版本或任务返回 `404 RELEASE_NOT_FOUND` 或 `TASK_NOT_IN_RELEASE`。停止接收任务的版本返回 `410 RELEASE_DEPRECATED`。资源池未授权返回 `403 POOL_NOT_AUTHORIZED`。

## 读取详情与等待结果

`GET /v1/runs/{runId}` 和 `GET /v1/runs/{runId}/wait` 返回相同的运行详情。等待接口最多阻塞 `timeoutSec` 秒，默认 20，范围 1–25。超时仍返回 `200` 和当前状态，仅在未达终态时继续等待。两者均接受该次运行的只读令牌。

```bash
curl -fsS -H "$auth" "$api/runs/$run_id"
curl -fsS -H "$auth" "$api/runs/$run_id/wait?timeoutSec=15"
```

| 字段 | 用途 |
| --- | --- |
| `runId`、`projectId`、`environment`、`taskId`、`releaseId` | 任务来源和执行版本 |
| `status`、`attemptCount`、`maxAttempts` | 当前状态、已开始的逻辑尝试次数与最大尝试次数 |
| `workflow`、`waitingFor`、`waitDeadlineMs` | 工作流带有 `workflow: true`。暂停期间还有[等待类型和等待键](./runs)，以及 Unix 毫秒截止时间或 `null` |
| `pool`、`queueName`、`concurrencyKey`、`tags`、`parentRunId` | 调度及父子关系。未设置的队列、并发键及父 ID 可为 `null` |
| `createdAtMs`、`updatedAtMs`、`scheduledForMs` | Unix 毫秒，未定时时 `scheduledForMs` 可为 `null` |
| `output` | 可为 `null`、`{"kind":"inline","json":{"rows":3},"sizeBytes":10}` 或含 `r2Key`、`sha256`、`sizeBytes` 和可选 `presignedGetUrl` 的 `r2` 引用 |
| `error` | 可为 `null`，或含 `code`、`message`、`retryable` 与可选 `stack`、`exitCode` 的对象 |

等待期间可能看到 `waiting_release`、`scheduled`、`queued`、`leased`、`running`、`waiting`、`retry_wait` 或 `cancelling`。只有 `succeeded`、`failed`、`cancelled` 是终态。

## GET /v1/runs/{runId}/input

返回完整、未脱敏的原始输入。项目密钥需要 `runs:input:read` 或 `*` 权限。单次运行的公开令牌或仅具备 `runs:read` 的密钥会收到 `403`。普通运行详情不包含原始输入。请仅在用户明确操作后请求，避免写入日志、缓存或浏览器存储。

```json
{ "runId": "run_s0_0123456789ab", "input": { "rows": [2, 3] } }
```

响应带有 `Cache-Control: private, no-store`。找不到运行或运行不属于授权环境时返回 `404`。内联和 R2 输入均沿用重跑校验，数据异常返回 `409`，对象缺失返回 `410`，临时读取失败返回 `503`。

## POST /v1/runs/{runId}/events

用具备 `runs:write` 权限的项目密钥给[工作流](./workflows)发送事件。示例中的查询还需要 `runs:read`。运行的公开只读令牌不能发送事件。发送前先验证调用者有权操作这次运行。将 `PUBLISH_RUN_ID` 设为正在等待审批的 `report.publish` 运行 ID，沿用前文的 `api` 和 `auth`。

```bash
run_id="$PUBLISH_RUN_ID"
wait_key=$(curl -fsS -H "$auth" "$api/runs/$run_id" | jq -er '
  .waitingFor | select(.kind == "event" and .name == "publish" and .approval) | .key
') || exit 1
body=$(jq -nc --arg key "$wait_key" '
  {name:"publish", data:true, idempotencyKey:"review-782", waitKey:$key}
')
curl -fsS "$api/runs/$run_id/events" -H "$auth" -H "Content-Type: application/json" -d "$body"
```

```json
{"accepted":true,"deduplicated":false,"status":"queued"}
```

| JSON 字段 | 要求 |
| --- | --- |
| `name` | 必填，1–128 个字符，匹配 `^[a-zA-Z0-9._:-]{1,128}$` |
| `data` | 必填，JSON 值序列化为 UTF-8 后最多 128 KiB。空事件用 `null`，审批需传 JSON 布尔值 |
| `idempotencyKey` | 必填，1–256 个字符的字符串。同一次运行内每个独立事件使用不同的键 |
| `waitKey` | 可选，1–128 个字符的字符串。复制目标等待的 `waitingFor.key`，重试时与审批决定一起原样使用 |

匹配的事件会让工作流重新排队。省略 `waitKey` 时，提前到达的事件会保存起来，按到达顺序逐个交给后续同名等待。响应中的运行状态可能仍为 `waiting`，例如当前正在等其他事件。指定 `waitKey` 后，名称和当前等待键都必须匹配。审批或有时效的信号建议使用此选项。

- `200` 且 `accepted: true` 表示已记录事件。对已接受的事件原样重试，即使工作流已经结束，也会返回 `accepted: true, deduplicated: true`。请保留原请求体用于重试。
- 使用新键向已失效或已超时的等待、取消中的运行或已终止的运行投递时，返回 `200` 和 `accepted: false, deduplicated: false`，请刷新运行详情。已记录的迟到事件再次投递可能返回 `accepted: false, deduplicated: true`。
- `409 IDEMPOTENCY_CONFLICT` 表示已记录的键对应不同名称、数据序列化结果或等待键。请保留 JSON 属性顺序。`409 NOT_A_WORKFLOW` 表示目标是普通任务。
- `400 INVALID_WORKFLOW_EVENT` 表示请求格式有误。`400 APPROVAL_REQUIRES_BOOLEAN` 表示为当前审批提交了非布尔值。数据过大返回 `413 EVENT_TOO_LARGE`。

## GET /v1/runs

项目密钥可查询异步索引。`taskId` 与 `tag` 为精确匹配，`status` 接受逗号分隔的状态。`limit` 默认 50，范围 1–200。下一页保持筛选条件不变，将 `nextCursor` 原样编码为 `cursor`，直到返回 `null`。

```bash
curl -fsSG -H "$auth" "$api/runs" \
  --data-urlencode "status=DELAYED" --data-urlencode "tag=monthly" \
  --data-urlencode "taskId=report.build" --data-urlencode "limit=20"
```

兼容别名 `DELAYED`、`QUEUED`、`WAITING`、`EXECUTING`、`COMPLETED`、`FAILED`、`CANCELED` 和 `CANCELLED`，分别映射至 `scheduled`、`queued`、`waiting`、`running`、`succeeded`、`failed` 和 `cancelled`。仅筛选定时状态时按计划时间升序，其他情况按创建时间降序。

响应含 `runs`、`nextCursor` 与 `consistency: "eventual_read_index"`。每行提供 `run_id`、`tenant_id`、`project_id`、`environment`、`task_id`、`release_id`、`pool`、`queue_name`、`tags`、`tags_json`、`scheduled_for_ms`、`status`、`attempt_count`、`error_code`、`error_message`、`created_at_ms` 和 `updated_at_ms`。列表可能滞后或跳过中间状态，确认执行结果请读取详情。

## 取消、死信与重放

| 请求 | 返回与影响 |
| --- | --- |
| `POST /v1/runs/{runId}/cancel` | 无需正文。返回 `{runId,status}`。待执行任务可直接进入 `cancelled`，已经分配的先进入 `cancelling`。已终止时另有 `alreadyTerminal: true` |
| `GET /v1/dlq` | 返回 `{entries}`，按失败时间倒序取最近 100 条死信。每行含 `run_id`、`project_id`、`environment`、`task_id`、`release_id`、`error_code`、`error_message`、`failed_at_ms`、`replayed_run_id` |
| `POST /v1/runs/{runId}/replay` | 无需正文。成功返回 `202`，包含触发结果和 `replayedFrom`，并在对应死信中记下新 ID。找不到原运行返回 `404 ORIGINAL_RUN_NOT_FOUND` |

```bash
curl -fsS -H "$auth" "$api/dlq" | jq '.entries[] | {run_id, error_code, replayed_run_id}'
```

重放默认使用原始输入和原版本，保留任务、执行池、队列、并发键和标签。响应中的 `replayedFrom` 标明来源运行 ID。每次请求都可能创建新运行。若要替换整份输入并使用当前默认版本，可发送以下 JSON 正文。

```json
{ "releaseMode": "latest", "input": { "rows": [4, 8] } }
```

两个字段均可选。`releaseMode` 支持 `original` 和 `latest`。非法参数返回 `400 INVALID_REPLAY_REQUEST`。复用已保存的输入时，无效引用返回 `409 REPLAY_INPUT_INVALID`，对象存储缺少数据返回 `410 REPLAY_INPUT_UNAVAILABLE`，读取失败返回 `503 REPLAY_INPUT_READ_FAILED`。

## 日志与产物

这两个读取端点也接受该次运行的只读令牌。

- `GET /v1/runs/{runId}/logs` 返回 `{runId,chunks,entries}`。最多读取 50 个日志块，每个块可有多条记录。常见字段为 `ts`、`stream`、`level`、`message`、`meta`。需要时间顺序时按 `ts` 排序。
- `GET /v1/runs/{runId}/artifacts` 返回 `{runId,artifacts}`。最多 100 个对象，可能来自不同尝试。每项含 `name`、`r2Key`、`sizeBytes`、`uploadedAt` 和有效期 900 秒的 `downloadUrl`。同名文件用 `r2Key` 区分。

```bash
curl -fsS -H "$auth" "$api/runs/$run_id/logs" | jq '.entries | sort_by(.ts)'
url=$(curl -fsS -H "$auth" "$api/runs/$run_id/artifacts" |
  jq -er '.artifacts[] | select(.name == "report.csv") | .downloadUrl' | head -n 1)
test -n "$url" && curl -fsS "$url" -o report.csv
```

两个接口都不返回分页游标。空列表仅表示没有找到对象。下载链接过期后重新请求产物列表。
